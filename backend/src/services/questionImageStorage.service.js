const path = require("node:path");
const examDbClient = require("../config/examSupabase");
const { getExamSupabaseServiceClient } = require("../config/supabase");

const BUCKET = "question-media";

function getStorage() {
    if (examDbClient.storage && typeof examDbClient.storage.from === "function") {
        return examDbClient.storage;
    }
    return getExamSupabaseServiceClient().storage;
}

function sanitizeFileName(name) {
    const cleaned = (name || "image").replace(/[^a-zA-Z0-9._-]/g, "_");
    return cleaned.slice(-100) || "image";
}

function resolveImageUrl(storagePath) {
    if (!storagePath) return null;
    if (storagePath.startsWith("http://") || storagePath.startsWith("https://")) {
        return storagePath;
    }
    const { data } = getStorage().from(BUCKET).getPublicUrl(storagePath);
    return data?.publicUrl || null;
}

async function uploadQuestionImageBuffer(subjectId, questionId, imageOrder, imageInfo) {
    const sanitizedName = sanitizeFileName(imageInfo.originalFilename || "image.png");
    const ext = imageInfo.extension || path.extname(sanitizedName).replace(".", "") || "png";
    const shortHash = (imageInfo.hash || "img").slice(0, 12);
    
    // Stable storage path
    const storagePath = `questions/${subjectId}/${questionId}/${imageOrder}_${shortHash}.${ext}`;

    const { error: uploadError } = await getStorage()
        .from(BUCKET)
        .upload(storagePath, imageInfo.buffer, {
            contentType: imageInfo.mimeType || "image/png",
            upsert: true
        });

    if (uploadError) {
        console.error("Supabase Storage upload error:", uploadError);
        throw new Error(`Failed to upload question image to storage: ${uploadError.message}`);
    }

    const publicUrl = resolveImageUrl(storagePath);

    return {
        storagePath,
        publicUrl,
        originalFilename: sanitizedName,
        mimeType: imageInfo.mimeType || "image/png",
        fileSize: imageInfo.fileSize || imageInfo.buffer.length,
        width: imageInfo.width || null,
        height: imageInfo.height || null,
        displayOrder: imageOrder
    };
}

async function deleteQuestionImageFile(storagePath) {
    if (!storagePath) return;
    try {
        await getStorage().from(BUCKET).remove([storagePath]);
    } catch (err) {
        console.warn("Storage deletion error (non-fatal):", err.message);
    }
}

module.exports = {
    BUCKET,
    resolveImageUrl,
    uploadQuestionImageBuffer,
    deleteQuestionImageFile
};

