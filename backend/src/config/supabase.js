const { createClient } = require("@supabase/supabase-js");

let registrationClient = null;
let examStorageClient = null;

function createServiceClient(url, serviceRoleKey, missingMessage) {
    if (!url || !serviceRoleKey) {
        throw new Error(missingMessage);
    }
    return createClient(url, serviceRoleKey, {
        auth: {
            autoRefreshToken: false,
            persistSession: false
        }
    });
}

function getRegistrationSupabaseClient() {
    if (registrationClient) return registrationClient;
    registrationClient = createServiceClient(
        process.env.REGISTRATION_SUPABASE_URL,
        process.env.REGISTRATION_SUPABASE_SERVICE_ROLE_KEY,
        "Registration Supabase environment variables are missing"
    );
    return registrationClient;
}

function getExamSupabaseServiceClient() {
    if (examStorageClient) return examStorageClient;
    const url = process.env.EXAM_SUPABASE_URL || process.env.SUPABASE_URL;
    const key = process.env.EXAM_SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY;
    examStorageClient = createServiceClient(
        url,
        key,
        "Retained Exam Supabase configuration missing: set EXAM_SUPABASE_URL and EXAM_SUPABASE_SERVICE_ROLE_KEY (used for Supabase Storage buckets)"
    );
    return examStorageClient;
}

module.exports = {
    getRegistrationSupabaseClient,
    getExamSupabaseServiceClient
};

