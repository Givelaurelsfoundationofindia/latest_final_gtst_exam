const {
    getRegistrationSupabaseClient,
    getExamSupabaseServiceClient
} = require("../config/supabase");

/**
 * Repository for retained Supabase services in the hybrid AWS architecture:
 * 1. Read-only student registration & payment lookup (registrationSupabase).
 * 2. Retained Supabase Storage buckets:
 *    - exam-branding (public)
 *    - mock-videos (public)
 *    - system-check-screenshots (private)
 */
function createSupabaseServiceRepository(options = {}) {
    const getStorageClient = () => options.storageClient || getExamSupabaseServiceClient();
    const getRegClient = () => options.registrationClient || getRegistrationSupabaseClient();

    return {
        get registrationClient() {
            return getRegClient();
        },
        get storage() {
            return {
                from(bucketName) {
                    return getStorageClient().storage.from(bucketName);
                }
            };
        },
        async checkConfiguration() {
            const hasReg = Boolean(
                process.env.REGISTRATION_SUPABASE_URL && process.env.REGISTRATION_SUPABASE_SERVICE_ROLE_KEY
            );
            const hasStorage = Boolean(
                (process.env.EXAM_SUPABASE_URL || process.env.SUPABASE_URL) &&
                (process.env.EXAM_SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY)
            );
            return { registrationConfigured: hasReg, storageConfigured: hasStorage };
        }
    };
}

module.exports = { createSupabaseServiceRepository };

