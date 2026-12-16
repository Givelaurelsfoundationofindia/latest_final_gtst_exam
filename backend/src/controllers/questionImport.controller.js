const crypto = require("node:crypto");
const ExcelJS = require("exceljs");
const supabase = require("../config/examSupabase");
const { logAdminAction } = require("../utils/auditLog");
const { subjectHasLiveSessions, LIVE_SESSIONS_MESSAGE } = require("./admin.controller");
const { extractQuestionsAndImagesFromWorkbook } = require("../utils/excelImageExtractor");
const { uploadQuestionImageBuffer } = require("../services/questionImageStorage.service");

const TEMPLATE_HEADERS = ["Question", "Option A", "Option B", "Option C", "Option D", "Correct Answer", "Passage / Image URL"];
const VALID_ANSWERS = new Set(["A", "B", "C", "D"]);

// Real .xlsx files are zip archives — sniffed by content the same way
// branding.controller.js sniffs uploaded image bytes, not trusted from
// the filename extension or Content-Type header alone.
function looksLikeXlsx(buffer) {
    if (!buffer || buffer.length < 4) return false;
    return buffer[0] === 0x50 && buffer[1] === 0x4b && buffer[2] === 0x03 && buffer[3] === 0x04;
}

// Cell values from exceljs can be a plain string/number, rich text
// ({richText: [...]}), a formula result ({result: ...}), or a Date —
// normalized to a trimmed plain string regardless of which.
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


// =====================================================
// DOWNLOAD QUESTION TEMPLATE
//
// Subject-agnostic — the six columns never vary by subject, so this
// isn't parameterized by subjectId.
// =====================================================

const downloadQuestionTemplate = async (req, res) => {
    try {
        const workbook = new ExcelJS.Workbook();
        workbook.creator = "GTST Examination Portal";
        const sheet = workbook.addWorksheet("Questions", { views: [{ showGridLines: true }] });
        sheet.addRow(TEMPLATE_HEADERS);

        const headerRow = sheet.getRow(1);
        headerRow.font = { bold: true, color: { argb: "FFFFFFFF" } };
        headerRow.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FF1E293B" } };
        headerRow.height = 26;

        // Row 2: Standard Text question
        const r2 = sheet.addRow(["What is the capital of India?", "Mumbai", "New Delhi", "Kolkata", "Chennai", "B", ""]);
        r2.height = 30;

        // Row 3: Image-based question with sample diagram URL
        const sampleUrl = "https://udyuqjhriadbdzehzvvp.supabase.co/storage/v1/object/public/question-media/class6/maths/q3_image1.png";
        const r3 = sheet.addRow([
            "In the figure shown below, all angles are right angles. Find the total area of the L-shaped plot.",
            "63 cm²",
            "68 cm²",
            "78 cm²",
            "73 cm²",
            "D",
            sampleUrl
        ]);
        r3.height = 60;

        sheet.columns = [
            { width: 55 }, // Question
            { width: 20 }, // Option A
            { width: 20 }, // Option B
            { width: 20 }, // Option C
            { width: 20 }, // Option D
            { width: 16 }, // Correct Answer
            { width: 45 }  // Passage / Image URL
        ];

        // Guide sheet
        const guideSheet = workbook.addWorksheet("Image Upload Guide");
        guideSheet.addRow(["Topic", "Details"]);
        guideSheet.getRow(1).font = { bold: true };
        guideSheet.addRow(["Adding Image Questions", "Paste the image URL into Column G (Passage / Image URL), or insert an image into the cell."]);
        guideSheet.addRow(["Display in Exam", "Images will automatically be rendered in high resolution with click-to-zoom in both Student Web Exam and Student Mobile App."]);
        guideSheet.addRow(["Supported Formats", "PNG, JPG, JPEG, WEBP, GIF."]);
        guideSheet.columns = [{ width: 25 }, { width: 80 }];

        const buffer = await workbook.xlsx.writeBuffer();

        res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
        res.setHeader("Content-Disposition", "attachment; filename=question-upload-template.xlsx");
        return res.send(Buffer.from(buffer));
    } catch (error) {
        console.error("downloadQuestionTemplate error:", error);
        return res.status(500).json({ success: false, message: "Unable to generate the question template" });
    }
};


// =====================================================
// IMPORT QUESTIONS (bulk, via Excel)
//
// Validates every row before inserting any — a partially-bad file never
// silently drops the bad rows, it reports every row's pass/fail in the
// response body so nothing is swallowed. correct_option here follows
// the exact same rules as the manual createQuestion in admin.controller.js
// (must be A/B/C/D); this file never exposes it to anything student-facing.
// =====================================================

const importQuestions = async (req, res) => {
    try {
        const { subjectId } = req.params;

        if (!req.file) {
            return res.status(400).json({ success: false, message: "An Excel (.xlsx) file is required" });
        }

        const originalName = (req.file.originalname || "").toLowerCase();
        if (!originalName.endsWith(".xlsx") || !looksLikeXlsx(req.file.buffer)) {
            return res.status(400).json({ success: false, message: "The uploaded file does not look like a valid .xlsx workbook" });
        }

        const { data: subject, error: subjectError } = await supabase
            .from("subjects")
            .select("id")
            .eq("id", subjectId)
            .maybeSingle();
        if (subjectError) throw subjectError;
        if (!subject) return res.status(404).json({ success: false, message: "Subject not found" });

        // Same live-exam guard as createQuestion: inserting questions under
        // an in-progress session would shift its question pointer.
        if (await subjectHasLiveSessions(subjectId)) {
            return res.status(409).json({ success: false, message: LIVE_SESSIONS_MESSAGE });
        }

        let parsedData;
        try {
            parsedData = await extractQuestionsAndImagesFromWorkbook(req.file.buffer);
        } catch (err) {
            console.error("Excel parse error:", err);
            return res.status(400).json({ success: false, message: err.message || "Unable to parse this file as an Excel workbook" });
        }

        const { questions: dataRows, warnings = [] } = parsedData;
        if (!dataRows || !dataRows.length) {
            return res.status(400).json({ success: false, message: "The uploaded file has no data rows" });
        }

        const { data: existingQuestions, error: existingError } = await supabase
            .from("questions")
            .select("question_number, question_text")
            .eq("subject_id", subjectId);
        if (existingError) throw existingError;

        let nextNumber = (existingQuestions || []).reduce((max, q) => Math.max(max, q.question_number), 0) + 1;
        const existingTextsLower = new Set((existingQuestions || []).map((q) => q.question_text.trim().toLowerCase()));
        const seenInBatchLower = new Set();

        const results = [];
        const toInsert = [];
        const imagesToInsert = [];

        for (const row of dataRows) {
            const { rowNumber, questionText, optionA, optionB, optionC, optionD, correctAnswer, images = [] } = row;

            const errors = [];
            if (!questionText) errors.push("Question is required");
            if (!optionA) errors.push("Option A is required");
            if (!optionB) errors.push("Option B is required");
            if (!optionC) errors.push("Option C is required");
            if (!optionD) errors.push("Option D is required");
            if (!VALID_ANSWERS.has(correctAnswer)) errors.push("Correct Answer must be A, B, C or D");

            const textLower = questionText.toLowerCase();
            if (questionText && existingTextsLower.has(textLower)) {
                errors.push("An identical question already exists in this subject");
            } else if (questionText && seenInBatchLower.has(textLower)) {
                errors.push("Duplicate of another row in this same file");
            }

            if (errors.length) {
                results.push({ row: rowNumber, status: "ERROR", questionText, errors });
                continue;
            }

            seenInBatchLower.add(textLower);
            const questionNumber = nextNumber++;
            const questionId = crypto.randomUUID();

            let passageVal = row.passage || null;

            // Upload any associated images and attach public URL to passage
            if (images && images.length > 0) {
                const uploadedUrls = [];
                for (let idx = 0; idx < images.length; idx++) {
                    const img = images[idx];
                    try {
                        const uploaded = await uploadQuestionImageBuffer(subjectId, questionId, img.displayOrder || (idx + 1), img);
                        uploadedUrls.push(uploaded.publicUrl);
                        imagesToInsert.push({
                            id: crypto.randomUUID(),
                            question_id: questionId,
                            storage_path: uploaded.storagePath,
                            original_filename: uploaded.originalFilename,
                            mime_type: uploaded.mimeType,
                            file_size: uploaded.fileSize,
                            width: uploaded.width,
                            height: uploaded.height,
                            display_order: uploaded.displayOrder
                        });
                    } catch (uploadErr) {
                        console.error(`Failed to upload image for row ${rowNumber}:`, uploadErr);
                        warnings.push({
                            row: rowNumber,
                            type: "IMAGE_UPLOAD_FAILED",
                            message: `Failed to upload image for Row ${rowNumber}: ${uploadErr.message}`
                        });
                    }
                }
                if (uploadedUrls.length > 0) {
                    passageVal = passageVal ? `${passageVal}\n${uploadedUrls.join("\n")}` : uploadedUrls.join("\n");
                }
            }

            toInsert.push({
                id: questionId,
                subject_id: subjectId,
                question_number: questionNumber,
                question_text: questionText,
                passage: passageVal,
                option_a: optionA,
                option_b: optionB,
                option_c: optionC,
                option_d: optionD,
                correct_option: correctAnswer,
                marks: 1
            });
            results.push({ row: rowNumber, status: "OK", questionText, questionNumber, hasImages: images.length > 0 });
        }

        if (toInsert.length) {
            const { error: insertError } = await supabase.from("questions").insert(toInsert);
            if (insertError) {
                console.error("importQuestions batch insert error:", insertError);
                return res.status(500).json({
                    success: false,
                    message: "Unable to import questions — no rows were changed. Please try again."
                });
            }

            // Attempt to insert records into question_images table (non-blocking if table not present in current DB)
            if (imagesToInsert.length > 0) {
                try {
                    await supabase.from("question_images").insert(imagesToInsert);
                } catch (imgDbErr) {
                    console.warn("question_images table insertion note (non-fatal, passage has public URL):", imgDbErr.message);
                }
            }
        }

        const summary = {
            totalRows: dataRows.length,
            imported: toInsert.length,
            failed: dataRows.length - toInsert.length,
            imagesUploaded: imagesToInsert.length
        };

        await logAdminAction(req.admin.id, "IMPORT", "question", subjectId, summary);

        return res.status(200).json({ success: true, summary, results, warnings });
    } catch (error) {
        console.error("importQuestions error:", error);
        return res.status(500).json({ success: false, message: "Unable to import questions" });
    }
};


module.exports = {
    downloadQuestionTemplate,
    importQuestions
};
