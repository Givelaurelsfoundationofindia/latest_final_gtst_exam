import { apiDownload, apiGet, apiGetBlob, apiPost } from './apiClient';

export interface RecordingSessionItem {
  id: string;
  exam_id: string;
  exam_session_id: string | null;
  live_session_id: string | null;
  candidate_id: string;
  examName: string;
  examCode: string;
  studentName: string;
  registrationId: string;
  hallTicketNumber: string;
  studentClass: string;
  status: string;
  camera_status: string;
  screen_status: string;
  mic_captured: boolean;
  total_duration_ms: number;
  total_segments: number;
  archived_segments: number;
  pending_segments: number;
  failed_segments: number;
  gap_count: number;
  total_bytes: number;
  lastSuccessfulUploadAt: string | null;
  storageErrors: string[];
  last_error: string | null;
  started_at: string;
  ended_at: string | null;
  updated_at: string;
}

export interface RecordingSegmentItem {
  id: string;
  recording_id: string;
  track_type: 'camera' | 'screen';
  segment_sequence: number;
  started_at: string;
  ended_at: string | null;
  duration_ms: number;
  file_size_bytes: number;
  sha256_checksum: string | null;
  s3_staging_key: string | null;
  s3_deleted_at: string | null;
  pikpak_remote_path: string | null;
  pikpak_verified_at: string | null;
  upload_status: string;
  retry_count: number;
  last_error: string | null;
}

export interface RecordingUploadJobItem {
  id: string;
  segment_id: string;
  status: string;
  retry_count: number;
  max_retries: number;
  last_error: string | null;
  next_retry_at: string;
}

export interface RecordingTrackItem {
  id: string;
  track_type: 'camera' | 'screen' | 'microphone';
  sfu_track_name: string;
  codec: string | null;
  status: string;
  started_at: string;
  ended_at: string | null;
  replacement_reason: string | null;
}

export interface RecordingHealthSummary {
  status: string;
  queueDepth: Record<string, number>;
  s3Staging: {
    backend: string;
    bucketConfigured: boolean;
    estimatedStagedBytes: number;
    measuredLocalStagingBytes: number;
    stagingGrowthAlert: boolean;
  };
  pikpak: {
    configured: boolean;
    rootPath: string;
    quota: {
      monthlyUploadQuotaBytes: number;
      monthlyUploadedBytes: number;
      safetyReservePercent: number;
      percentUsed: number;
      warningTriggered: boolean;
      exceeded: boolean;
      writeSupported: boolean | null;
    };
  };
  alerts: Array<{ level: string; code: string; message: string }>;
}

export async function fetchRecordings(params: {
  examId?: string;
  search?: string;
  status?: string;
  page?: number;
  pageSize?: number;
} = {}): Promise<{ items: RecordingSessionItem[]; total: number; page: number; pageSize: number }> {
  const sp = new URLSearchParams();
  if (params.examId) sp.set('examId', params.examId);
  if (params.search) sp.set('search', params.search);
  if (params.status) sp.set('status', params.status);
  if (params.page) sp.set('page', String(params.page));
  if (params.pageSize) sp.set('pageSize', String(params.pageSize));
  const qs = sp.toString();
  return apiGet(`/api/admin/recordings${qs ? `?${qs}` : ''}`);
}

export async function fetchRecordingHealth(): Promise<RecordingHealthSummary> {
  return apiGet('/api/admin/recordings/health');
}

export async function fetchRecordingDetail(recordingId: string): Promise<{
  recording: RecordingSessionItem;
  exam: { id: string; exam_name: string; exam_code: string } | null;
  candidate: { id: string; full_name: string; registration_id: string } | null;
  tracks: RecordingTrackItem[];
  segments: RecordingSegmentItem[];
  jobs: RecordingUploadJobItem[];
}> {
  return apiGet(`/api/admin/recordings/${encodeURIComponent(recordingId)}`);
}

export async function fetchSegmentPlayableObjectUrl(segmentId: string): Promise<string> {
  const blob = await apiGetBlob(`/api/admin/recordings/segments/${encodeURIComponent(segmentId)}/stream`);
  return URL.createObjectURL(blob);
}

export async function downloadRecordingSegment(segmentId: string, trackType: string, sequence: number): Promise<void> {
  const seqStr = String(sequence).padStart(6, '0');
  return apiDownload(
    `/api/admin/recordings/segments/${encodeURIComponent(segmentId)}/download`,
    `recording-${trackType}-segment-${seqStr}.webm`
  );
}

export async function retryRecordingUploadJob(jobId: string): Promise<{ success: boolean }> {
  return apiPost(`/api/admin/recordings/jobs/${encodeURIComponent(jobId)}/retry`, {});
}
