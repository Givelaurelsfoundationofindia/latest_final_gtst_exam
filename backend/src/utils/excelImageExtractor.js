const crypto = require("node:crypto");
const dns = require("node:dns").promises;
const http = require("node:http");
const https = require("node:https");
const { URL } = require("node:url");
const ExcelJS = require("exceljs");
const XLSX = require("exceljs/lib/xlsx/xlsx");
const JSZip = require("jszip");

// Patch ExcelJS drawing reconcile to safely support oneCellAnchor and workbooks with drawings
if (!XLSX.prototype.reconcile.__patched) {
    const origReconcile = XLSX.prototype.reconcile;
    XLSX.prototype.reconcile = function(model, options) {
        if (model && model.drawings) {
            for (const k of Object.keys(model.drawings)) {
                if (!model.drawings[k]) model.drawings[k] = { anchors: [] };
            }
        }
        return origReconcile.call(this, model, options);
    };
    XLSX.prototype.reconcile.__patched = true;
}

const MAX_IMAGE_BYTES = 10 * 1024 * 1024; // 10MB
const ALLOWED_MIME_TYPES = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);

// =====================================================
// IMAGE SNIFFING & DIMENSION EXTRACTION
// =====================================================

function sniffImageFormat(buffer) {
    if (!buffer || buffer.length < 8) return null;

    // PNG: 89 50 4E 47 0D 0A 1A 0A
    if (buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47) {
        return { mime: "image/png", ext: "png" };
    }

    // JPEG: FF D8 FF
    if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
        return { mime: "image/jpeg", ext: "jpg" };
    }

    // WEBP: RIFF .... WEBP
    if (buffer.toString("ascii", 0, 4) === "RIFF" && buffer.toString("ascii", 8, 12) === "WEBP") {
        return { mime: "image/webp", ext: "webp" };
    }

    // GIF: GIF87a or GIF89a
    if (buffer.toString("ascii", 0, 3) === "GIF") {
        return { mime: "image/gif", ext: "gif" };
    }

    return null;
}

function getImageDimensions(buffer, mime) {
    try {
        if (!buffer || buffer.length < 10) return null;

        if (mime === "image/png" && buffer.length >= 24) {
            return {
                width: buffer.readUInt32BE(16),
                height: buffer.readUInt32BE(20)
            };
        }

        if (mime === "image/jpeg") {
            let offset = 2;
            while (offset < buffer.length - 8) {
                if (buffer[offset] !== 0xff) {
                    offset++;
                    continue;
                }
                const marker = buffer[offset + 1];
                // SOF0, SOF1, SOF2 markers contain height and width
                if (marker === 0xc0 || marker === 0xc1 || marker === 0xc2) {
                    return {
                        height: buffer.readUInt16BE(offset + 5),
                        width: buffer.readUInt16BE(offset + 7)
                    };
                }
                // Skip variable length markers
                if (marker !== 0xd8 && marker !== 0xd9 && marker !== 0x00) {
                    const len = buffer.readUInt16BE(offset + 2);
                    offset += 2 + len;
                } else {
                    offset += 2;
                }
            }
        }

        if (mime === "image/webp" && buffer.length >= 30) {
            const chunkType = buffer.toString("ascii", 12, 16);
            if (chunkType === "VP8 " && buffer.length >= 30) {
                return {
                    width: buffer.readUInt16LE(26) & 0x3fff,
                    height: buffer.readUInt16LE(28) & 0x3fff
                };
            }
            if (chunkType === "VP8L" && buffer.length >= 25) {
                const b1 = buffer[21];
                const b2 = buffer[22];
                const b3 = buffer[23];
                const b4 = buffer[24];
                const width = 1 + (((b2 & 0x3f) << 8) | b1);
                const height = 1 + ((((b4 & 0xf) << 10) | (b3 << 2) | ((b2 & 0xc0) >> 6)));
                return { width, height };
            }
            if (chunkType === "VP8X" && buffer.length >= 30) {
                const width = 1 + (buffer[24] | (buffer[25] << 8) | (buffer[26] << 16));
                const height = 1 + (buffer[27] | (buffer[28] << 8) | (buffer[29] << 16));
                return { width, height };
            }
        }

        if (mime === "image/gif" && buffer.length >= 10) {
            return {
                width: buffer.readUInt16LE(6),
                height: buffer.readUInt16LE(8)
            };
        }
    } catch {
        // Fallback if binary dimension parsing fails
    }
    return null;
}

function validateAndInspectImage(buffer, originalFilename = "image.png") {
    if (!buffer || !Buffer.isBuffer(buffer)) {
        return { valid: false, error: "Image buffer is empty or invalid" };
    }

    if (buffer.length > MAX_IMAGE_BYTES) {
        return { valid: false, error: `Image exceeds maximum allowed size of ${MAX_IMAGE_BYTES / (1024 * 1024)}MB` };
    }

    const format = sniffImageFormat(buffer);
    if (!format || !ALLOWED_MIME_TYPES.has(format.mime)) {
        return { valid: false, error: "Unsupported image format. Allowed formats: PNG, JPG, JPEG, WEBP, GIF" };
    }

    const dimensions = getImageDimensions(buffer, format.mime);
    const hash = crypto.createHash("sha256").update(buffer).digest("hex");

    return {
        valid: true,
        buffer,
        mimeType: format.mime,
        extension: format.ext,
        originalFilename,
        fileSize: buffer.length,
        width: dimensions?.width || null,
        height: dimensions?.height || null,
        hash
    };
}

// =====================================================
// SSRF PROTECTION FOR URL-BASED IMAGES (FORMAT C)
// =====================================================

function isPrivateIp(ip) {
    if (!ip) return true;
    if (ip === "127.0.0.1" || ip === "::1" || ip === "0.0.0.0") return true;

    // IPv4 private ranges
    const parts = ip.split(".").map(Number);
    if (parts.length === 4) {
        if (parts[0] === 10) return true; // 10.0.0.0/8
        if (parts[0] === 127) return true; // 127.0.0.0/8
        if (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) return true; // 172.16.0.0/12
        if (parts[0] === 192 && parts[1] === 168) return true; // 192.168.0.0/16
        if (parts[0] === 169 && parts[1] === 254) return true; // 169.254.0.0/16 (AWS metadata)
        if (parts[0] === 0) return true;
    }

    // IPv6 private/link-local ranges
    const lower = ip.toLowerCase();
    if (lower.startsWith("fe80:") || lower.startsWith("fc00:") || lower.startsWith("fd00:")) return true;

    return false;
}

async function fetchImageUrlSafely(rawUrl) {
    let parsedUrl;
    try {
        parsedUrl = new URL(rawUrl);
    } catch {
        return { valid: false, error: "Invalid image URL" };
    }

    if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
        return { valid: false, error: "Only http and https protocols are supported for image URLs" };
    }

    const hostname = parsedUrl.hostname;
    try {
        const addresses = await dns.lookup(hostname, { all: true });
        for (const addr of addresses) {
            if (isPrivateIp(addr.address)) {
                return { valid: false, error: `Access to private or local network address (${hostname}) is blocked` };
            }
        }
    } catch {
        return { valid: false, error: `Could not resolve hostname "${hostname}"` };
    }

    return new Promise((resolve) => {
        const transport = parsedUrl.protocol === "https:" ? https : http;
        const req = transport.get(rawUrl, { timeout: 8000 }, (res) => {
            if (res.statusCode < 200 || res.statusCode >= 300) {
                return resolve({ valid: false, error: `HTTP ${res.statusCode} when downloading image` });
            }

            const chunks = [];
            let totalBytes = 0;

            res.on("data", (chunk) => {
                totalBytes += chunk.length;
                if (totalBytes > MAX_IMAGE_BYTES) {
                    req.destroy();
                    return resolve({ valid: false, error: "Image exceeds 10MB limit" });
                }
                chunks.push(chunk);
            });

            res.on("end", () => {
                const buffer = Buffer.concat(chunks);
                const filename = parsedUrl.pathname.split("/").pop() || "downloaded_image.png";
                const info = validateAndInspectImage(buffer, filename);
                resolve(info);
            });
        });

        req.on("error", (err) => resolve({ valid: false, error: `Network error: ${err.message}` }));
        req.on("timeout", () => {
            req.destroy();
            resolve({ valid: false, error: "Image download timed out after 8s" });
        });
    });
}

// =====================================================
// CELL TEXT & OOXML WORKBOOK PARSING
// =====================================================

function cellText(cell) {
    const value = cell ? cell.value : null;
    if (value === null || value === undefined) return "";
    if (typeof value === "object") {
        if (Array.isArray(value.richText)) return value.richText.map((part) => part.text || "").join("");
        if (value.result !== undefined) return String(value.result);
        if (value.text !== undefined) return String(value.text);
        if (value instanceof Date) return value.toISOString();
        return "";
    }
    return String(value);
}

// Inspects a ZIP archive to see if it's a bundled package:
// e.g. contains an .xlsx workbook + image folder
async function inspectAndUnpackZip(buffer) {
    const zip = await JSZip.loadAsync(buffer);
    const files = Object.keys(zip.files);

    // If it's a normal xlsx, it contains "[Content_Types].xml" and "xl/workbook.xml"
    const isDirectXlsx = files.includes("[Content_Types].xml") && files.some((f) => f.startsWith("xl/"));

    if (isDirectXlsx) {
        return {
            isPackage: false,
            xlsxBuffer: buffer,
            bundledImages: new Map(),
            rawZip: zip
        };
    }

    // Check if it's a ZIP bundle containing an .xlsx file + images
    const xlsxEntryName = files.find((f) => f.toLowerCase().endsWith(".xlsx") && !f.startsWith("__MACOSX"));
    if (!xlsxEntryName) {
        throw new Error("No .xlsx file found in the uploaded archive");
    }

    const xlsxBuffer = await zip.files[xlsxEntryName].async("nodebuffer");
    const bundledImages = new Map();

    for (const [name, entry] of Object.entries(zip.files)) {
        if (entry.dir || name.startsWith("__MACOSX")) continue;
        const lowerName = name.toLowerCase();
        const baseName = name.split("/").pop();
        if (/\.(png|jpe?g|webp|gif)$/i.test(lowerName)) {
            const imgBuf = await entry.async("nodebuffer");
            const inspected = validateAndInspectImage(imgBuf, baseName);
            if (inspected.valid) {
                bundledImages.set(baseName.toLowerCase(), inspected);
                bundledImages.set(lowerName, inspected);
            }
        }
    }

    return {
        isPackage: true,
        xlsxBuffer,
        bundledImages,
        rawZip: await JSZip.loadAsync(xlsxBuffer)
    };
}

// Secondary / fallback OOXML extraction directly from drawing XML relationships
async function extractRawOoxmlDrawings(zip) {
    const drawings = [];
    try {
        const drawingFiles = Object.keys(zip.files).filter((f) => /^xl\/drawings\/drawing\d+\.xml$/i.test(f));

        for (const drawPath of drawingFiles) {
            const relsPath = drawPath.replace("xl/drawings/", "xl/drawings/_rels/") + ".rels";
            const relsMap = new Map();

            if (zip.files[relsPath]) {
                const relsXml = await zip.files[relsPath].async("string");
                const relMatches = relsXml.matchAll(/<Relationship\b([^>]+)\/?>/g);
                for (const match of relMatches) {
                    const attrs = match[1];
                    const idM = attrs.match(/Id="([^"]+)"/);
                    const targetM = attrs.match(/Target="([^"]+)"/);
                    if (idM && targetM) {
                        let target = targetM[1];
                        if (target.startsWith("../media/")) {
                            target = "xl/media/" + target.replace("../media/", "");
                        } else if (target.startsWith("/xl/media/")) {
                            target = target.slice(1);
                        } else if (!target.startsWith("xl/media/") && !target.startsWith("http")) {
                            target = "xl/media/" + target.replace(/^\/+/, "");
                        }
                        relsMap.set(idM[1], target);
                    }
                }
            }

            const drawXml = await zip.files[drawPath].async("string");
            // Match anchor blocks (twoCellAnchor or oneCellAnchor)
            const anchorRegex = /<(?:xdr:)?(?:twoCellAnchor|oneCellAnchor)[^>]*>([\s\S]*?)<\/(?:xdr:)?(?:twoCellAnchor|oneCellAnchor)>/g;
            let anchorMatch;
            while ((anchorMatch = anchorRegex.exec(drawXml)) !== null) {
                const anchorBody = anchorMatch[1];
                const fromMatch = anchorBody.match(/<(?:xdr:)?from>([\s\S]*?)<\/(?:xdr:)?from>/);
                const blipMatch = anchorBody.match(/<(?:a:)?blip[^>]+(?:r:embed="([^"]+)"|embed="([^"]+)")/);

                if (fromMatch && blipMatch) {
                    const fromContent = fromMatch[1];
                    const rowM = fromContent.match(/<(?:xdr:)?row>(\d+)<\/(?:xdr:)?row>/);
                    const colM = fromContent.match(/<(?:xdr:)?col>(\d+)<\/(?:xdr:)?col>/);
                    if (rowM && colM) {
                        const rowIdx = parseInt(rowM[1], 10);
                        const colIdx = parseInt(colM[1], 10);
                        const rId = blipMatch[1] || blipMatch[2];
                        const mediaPath = relsMap.get(rId);

                        if (mediaPath && zip.files[mediaPath]) {
                            const imgBuf = await zip.files[mediaPath].async("nodebuffer");
                            const filename = mediaPath.split("/").pop();
                            drawings.push({
                                rowIdx,
                                colIdx,
                                filename,
                                buffer: imgBuf
                            });
                        }
                    }
                }
            }
        }
    } catch {
        // Fallback drawing parsing error ignored; ExcelJS handles primary extraction
    }
    return drawings;
}

// =====================================================
// COMPREHENSIVE EXCEL & IMAGE EXTRACTION ENGINE
// =====================================================

const TEMPLATE_HEADERS = ["Question", "Option A", "Option B", "Option C", "Option D", "Correct Answer"];
const IMAGE_COLUMN_VARIANTS = [
    "image", "question image", "image url", "image filename", "image file", "diagram", "figure"
];

async function extractQuestionsAndImagesFromWorkbook(fileBuffer, options = {}) {
    const { isPackage, xlsxBuffer, bundledImages, rawZip } = await inspectAndUnpackZip(fileBuffer);

    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(xlsxBuffer);

    const sheet = workbook.worksheets[0];
    if (!sheet || sheet.rowCount < 2) {
        throw new Error("The uploaded file has no data rows");
    }

    // 1. Identify columns
    const headerRow = sheet.getRow(1);
    const columnByHeader = {};
    const headerByIndex = {};

    headerRow.eachCell({ includeEmpty: false }, (cell, colNumber) => {
        const text = cellText(cell).trim();
        columnByHeader[text.toLowerCase()] = colNumber;
        headerByIndex[colNumber] = text;
    });

    // Check core required columns
    const missingHeaders = TEMPLATE_HEADERS.filter((h) => !columnByHeader[h.toLowerCase()]);
    if (missingHeaders.length) {
        throw new Error(
            `The uploaded file is missing required column(s): ${missingHeaders.join(", ")}. Required format includes: ${TEMPLATE_HEADERS.join(", ")}`
        );
    }

    // Detect image column if present (Format D)
    let imageColNumber = null;
    let imageColHeader = null;
    for (const variant of IMAGE_COLUMN_VARIANTS) {
        if (columnByHeader[variant]) {
            imageColNumber = columnByHeader[variant];
            imageColHeader = headerByIndex[imageColNumber];
            break;
        }
    }

    // Detect option image columns if present (e.g. "Option A Image")
    const optionImageCols = {};
    for (const letter of ["A", "B", "C", "D"]) {
        const key = `option ${letter.toLowerCase()} image`;
        if (columnByHeader[key]) {
            optionImageCols[letter] = columnByHeader[key];
        }
    }

    // 2. Extract Format A: Embedded Worksheet Drawings via ExcelJS
    const embeddedImagesByRow = new Map(); // Map<rowNumber (1-indexed), Array<ExtractedImage>>
    const allEmbeddedImages = [];

    const sheetImages = sheet.getImages ? sheet.getImages() : [];
    for (const img of sheetImages) {
        const media = workbook.getImage(img.imageId);
        if (!media || !media.buffer) continue;

        // nativeRow is 0-indexed in ExcelJS (0 is Row 1, 1 is Row 2)
        const nativeRow = img.range?.tl?.nativeRow ?? img.range?.tl?.row;
        const nativeCol = img.range?.tl?.nativeCol ?? img.range?.tl?.col;

        const rowNumber = nativeRow !== undefined ? Math.floor(nativeRow) + 1 : null;
        const colNumber = nativeCol !== undefined ? Math.floor(nativeCol) + 1 : 1;

        const originalName = media.name ? `${media.name}.${media.extension || "png"}` : `embedded_${img.imageId}.png`;
        const validated = validateAndInspectImage(media.buffer, originalName);

        if (validated.valid) {
            const entry = {
                ...validated,
                source: "EMBEDDED",
                rowNumber,
                colNumber,
                anchorCol: colNumber
            };
            allEmbeddedImages.push(entry);

            if (rowNumber !== null) {
                if (!embeddedImagesByRow.has(rowNumber)) embeddedImagesByRow.set(rowNumber, []);
                embeddedImagesByRow.get(rowNumber).push(entry);
            }
        }
    }

    // Secondary fallback: If ExcelJS extracted 0 images, check OOXML drawing files directly
    if (allEmbeddedImages.length === 0 && rawZip) {
        const rawDrawings = await extractRawOoxmlDrawings(rawZip);
        for (const draw of rawDrawings) {
            const rowNumber = draw.rowIdx + 1; // 0-indexed rowIdx -> 1-indexed rowNumber
            const colNumber = draw.colIdx + 1;
            const validated = validateAndInspectImage(draw.buffer, draw.filename);
            if (validated.valid) {
                const entry = {
                    ...validated,
                    source: "EMBEDDED_OOXML",
                    rowNumber,
                    colNumber,
                    anchorCol: colNumber
                };
                allEmbeddedImages.push(entry);
                if (!embeddedImagesByRow.has(rowNumber)) embeddedImagesByRow.set(rowNumber, []);
                embeddedImagesByRow.get(rowNumber).push(entry);
            }
        }
    }

    // 3. Process each question row and associate images
    const parsedQuestions = [];
    const usedEmbeddedImages = new Set();
    const warnings = [];

    const getCol = (h) => columnByHeader[h.toLowerCase()];

    for (let rowNumber = 2; rowNumber <= sheet.rowCount; rowNumber++) {
        const row = sheet.getRow(rowNumber);
        const questionText = cellText(row.getCell(getCol("Question"))).trim();
        const optionA = cellText(row.getCell(getCol("Option A"))).trim();
        const optionB = cellText(row.getCell(getCol("Option B"))).trim();
        const optionC = cellText(row.getCell(getCol("Option C"))).trim();
        const optionD = cellText(row.getCell(getCol("Option D"))).trim();
        const correctAnswer = cellText(row.getCell(getCol("Correct Answer"))).trim().toUpperCase();

        const isBlank = !questionText && !optionA && !optionB && !optionC && !optionD && !correctAnswer;
        if (isBlank) continue;

        const rowImages = [];

        // Check Format A: Embedded images anchored to this row
        const embeddedForRow = embeddedImagesByRow.get(rowNumber) || [];
        for (const emb of embeddedForRow) {
            rowImages.push({
                ...emb,
                associationType: "EMBEDDED_ROW_ANCHOR"
            });
            usedEmbeddedImages.add(emb);
        }

        // Check Format D & B & C: Dedicated image column or references in cell
        if (imageColNumber) {
            const rawImageRef = cellText(row.getCell(imageColNumber)).trim();
            if (rawImageRef) {
                if (rawImageRef.startsWith("http://") || rawImageRef.startsWith("https://")) {
                    // Format C: Image URL
                    const fetched = await fetchImageUrlSafely(rawImageRef);
                    if (fetched.valid) {
                        rowImages.push({
                            ...fetched,
                            source: "URL",
                            associationType: "CELL_URL_COLUMN",
                            originalUrl: rawImageRef
                        });
                    } else {
                        warnings.push({
                            row: rowNumber,
                            type: "URL_DOWNLOAD_FAILED",
                            message: `Failed to download image URL for Row ${rowNumber}: ${fetched.error}`
                        });
                    }
                } else {
                    // Format B: Filename reference
                    const cleanRef = rawImageRef.toLowerCase();
                    const matchedImage = bundledImages.get(cleanRef) || bundledImages.get(cleanRef.split("/").pop());

                    if (matchedImage) {
                        rowImages.push({
                            ...matchedImage,
                            source: "BUNDLED_FILE",
                            associationType: "CELL_FILENAME_MATCH",
                            referencedName: rawImageRef
                        });
                    } else {
                        warnings.push({
                            row: rowNumber,
                            type: "MISSING_IMAGE_FILE",
                            message: `Row ${rowNumber} references image "${rawImageRef}" but the file was not found in the uploaded package`
                        });
                    }
                }
            }
        }

        // Check Option Images if configured
        for (const [letter, colIdx] of Object.entries(optionImageCols)) {
            const rawOptRef = cellText(row.getCell(colIdx)).trim();
            if (rawOptRef) {
                if (rawOptRef.startsWith("http://") || rawOptRef.startsWith("https://")) {
                    const fetched = await fetchImageUrlSafely(rawOptRef);
                    if (fetched.valid) {
                        rowImages.push({
                            ...fetched,
                            source: "OPTION_URL",
                            associationType: `OPTION_${letter}_IMAGE`,
                            optionLetter: letter
                        });
                    }
                } else {
                    const matched = bundledImages.get(rawOptRef.toLowerCase());
                    if (matched) {
                        rowImages.push({
                            ...matched,
                            source: "OPTION_BUNDLED",
                            associationType: `OPTION_${letter}_IMAGE`,
                            optionLetter: letter
                        });
                    }
                }
            }
        }

        // Deduplicate and assign display_order
        const uniqueImages = [];
        const seenHashes = new Set();
        let displayOrder = 1;

        for (const img of rowImages) {
            if (!seenHashes.has(img.hash)) {
                seenHashes.add(img.hash);
                uniqueImages.push({
                    ...img,
                    displayOrder: displayOrder++
                });
            }
        }

        parsedQuestions.push({
            rowNumber,
            questionText,
            optionA,
            optionB,
            optionC,
            optionD,
            correctAnswer,
            images: uniqueImages
        });
    }

    // 4. Check for Unlinked Embedded Images (images in rows without valid questions)
    const unlinkedImages = allEmbeddedImages.filter((img) => !usedEmbeddedImages.has(img));
    for (const unlinked of unlinkedImages) {
        warnings.push({
            row: unlinked.rowNumber,
            type: "UNLINKED_IMAGE",
            message: `Embedded image "${unlinked.originalFilename}" at row ${unlinked.rowNumber || "unknown"} could not be linked to any valid question row.`
        });
    }

    return {
        totalRows: parsedQuestions.length,
        totalEmbeddedImagesDetected: allEmbeddedImages.length,
        totalBundledFilesDetected: bundledImages.size,
        questions: parsedQuestions,
        unlinkedImages,
        warnings
    };
}

module.exports = {
    validateAndInspectImage,
    getImageDimensions,
    sniffImageFormat,
    fetchImageUrlSafely,
    extractQuestionsAndImagesFromWorkbook
};

