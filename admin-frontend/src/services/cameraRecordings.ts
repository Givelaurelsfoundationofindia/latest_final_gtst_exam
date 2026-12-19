import { apiGet } from './apiClient';

export interface CameraRecordingSummary {
  totalRegisteredStudents: number;
  activeExamStudents: number;
  totalSessions: number;
  activeRecordingSessions: number;
  completedRecordings: number;
  incompleteRecordings: number;
  failedRecordings: number;
  uploadingRecordings: number;
  interruptedRecordings: number;
  recoveryPendingRecordings: number;
  totalUploadedSegments: number;
  totalMissingSegments: number;
  totalStorageBytes: number;
  maxConcurrentLimit: number;
  storageQuotaBytes: number;
  storageHardLimitBytes: number;
  storageWarnPercent: number;
  storagePercentUsed: number;
  storageAlertLevel: 'ok' | 'warning' | 'critical';
  retentionDays: number;
  bucket: string;
}

export interface CameraRecordingItem {
  id: string;
  exam_id: string;
  student_id: string;
  attempt_id: string | null;
  recording_session_id: string;
  status: string;
  consent_acknowledged: boolean;
  consent_acknowledged_at: string | null;
  mime_type: string | null;
  segment_duration_seconds: number;
  recording_started_at: string;
  recording_ended_at: string | null;
  expected_segments: number;
  uploaded_segments: number;
  missing_segments: number[];
  missing_segment_count?: number;
  total_bytes: number;
  last_heartbeat_at: string | null;
  retention_expires_at: string | null;
  last_error: string | null;
  created_at: string;
  updated_at: string;
  studentName: string;
  registrationId: string;
  hallTicketNumber: string;
  studentClass: string;
  examName: string;
  examCode: string;
  attemptStatus?: string | null;
}

export interface CameraRecordingSegment {
  id: string;
  recording_session_id: string;
  student_id: string;
  segment_number: number;
  storage_path: string;
  file_size_bytes: number;
  duration_seconds: number | null;
  mime_type: string;
  checksum: string | null;
  upload_status: 'url_issued' | 'uploading' | 'verified' | 'failed';
  verified_at: string | null;
  created_at: string;
}

export interface CameraRecordingEvent {
  id: string;
  recording_session_id: string;
  student_id: string;
  event_type: string;
  event_timestamp: string;
  event_metadata: Record<string, unknown> | null;
}

export interface SignedSegmentUrlResponse {
  success: boolean;
  segmentId: string;
  segmentNumber: number;
  mimeType: string;
  fileSizeBytes: number;
  signedUrl: string;
  expiresInSeconds: number;
}

function buildQuery(params: Record<string, string | number | undefined>) {
  const qs = new URLSearchParams();
  Object.entries(params).forEach(([k, v]) => {
    if (v !== undefined && v !== null && v !== '') qs.set(k, String(v));
  });
  const str = qs.toString();
  return str ? `?${str}` : '';
}

export async function fetchCameraRecordingSummary(examId?: string): Promise<CameraRecordingSummary> {
  const res = await apiGet(`/api/admin/camera-recordings/summary${buildQuery({ examId })}`);
  return res.summary;
}

export async function fetchCameraRecordings(params: {
  examId?: string;
  status?: string;
  search?: string;
  page?: number;
  pageSize?: number;
} = {}): Promise<{ items: CameraRecordingItem[]; total: number; page: number; pageSize: number }> {
  return apiGet(`/api/admin/camera-recordings${buildQuery(params)}`);
}

export async function fetchCameraRecordingDetail(recordingSessionId: string): Promise<{
  recording: CameraRecordingItem;
  segments: CameraRecordingSegment[];
  missingSegments: number[];
  events: CameraRecordingEvent[];
}> {
  return apiGet(`/api/admin/camera-recordings/${recordingSessionId}`);
}

export async function fetchCameraSegmentSignedUrl(
  recordingSessionId: string,
  segmentId: string,
  download = false
): Promise<SignedSegmentUrlResponse> {
  return apiGet(
    `/api/admin/camera-recordings/${recordingSessionId}/segments/${segmentId}/signed-url${download ? '?download=1' : ''}`
  );
}
