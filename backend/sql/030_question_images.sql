-- ============================================================================
-- Migration 030: Question Bank Images Support
--
-- Supports image-based questions uploaded via Excel or admin UI.
-- Links images to questions in question_images table with cascade deletion.
-- Sets up question-media storage bucket in Supabase Storage.
-- ============================================================================

CREATE TABLE IF NOT EXISTS public.question_images (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    question_id UUID NOT NULL REFERENCES public.questions(id) ON DELETE CASCADE,
    storage_path TEXT NOT NULL,
    original_filename TEXT NOT NULL,
    mime_type TEXT NOT NULL,
    file_size INTEGER NOT NULL,
    width INTEGER,
    height INTEGER,
    display_order INTEGER NOT NULL DEFAULT 1,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Index for fast lookup by question_id (student delivery and admin lists)
CREATE INDEX IF NOT EXISTS idx_question_images_question_id ON public.question_images(question_id);
CREATE INDEX IF NOT EXISTS idx_question_images_storage_path ON public.question_images(storage_path);

-- Enable Row Level Security
ALTER TABLE public.question_images ENABLE ROW LEVEL SECURITY;

-- Storage Bucket for Question Media (public-read so students can load images efficiently via CDN)
INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
VALUES (
    'question-media',
    'question-media',
    true,
    10485760, -- 10MB per image limit
    ARRAY['image/png', 'image/jpeg', 'image/webp', 'image/gif']
)
ON CONFLICT (id) DO UPDATE SET
    public = true,
    file_size_limit = 10485760;

-- Grant permissions to gtst_app_user if present (RDS environment)
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'gtst_app_user') THEN
        GRANT SELECT, INSERT, UPDATE, DELETE ON public.question_images TO gtst_app_user;
        DROP POLICY IF EXISTS rds_app_user_all ON public.question_images;
        CREATE POLICY rds_app_user_all ON public.question_images FOR ALL TO gtst_app_user USING (true) WITH CHECK (true);
    END IF;
END $$;

