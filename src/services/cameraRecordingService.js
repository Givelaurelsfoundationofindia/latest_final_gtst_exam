import { apiGet, apiPost } from '../components/utils/api.js';
import { getBaseMimeType } from '../utils/recordingMedia';

export function startCameraRecordingSession(token, payload) {
  return apiPost('/api/invigilation/sessions/start', payload, token);
}

export function requestSegmentUploadUrl(token, recordingSessionId, payload) {
  return apiPost(`/api/invigilation/sessions/${recordingSessionId}/upload-url`, payload, token);
}

export function confirmSegmentUploaded(token, recordingSessionId, payload) {
  return apiPost(`/api/invigilation/sessions/${recordingSessionId}/confirm-segment`, payload, token);
}

export function sendRecordingHeartbeat(token, recordingSessionId, payload) {
  return apiPost(`/api/invigilation/sessions/${recordingSessionId}/heartbeat`, payload, token);
}

export function finalizeCameraRecording(token, recordingSessionId, payload) {
  return apiPost(`/api/invigilation/sessions/${recordingSessionId}/finalize`, payload, token);
}

export function fetchCameraRecordingStatus(token, recordingSessionId) {
  return apiGet(`/api/invigilation/sessions/${recordingSessionId}/status`, token);
}

export function sendRecordingEvent(token, recordingSessionId, payload) {
  return apiPost(`/api/invigilation/sessions/${recordingSessionId}/events`, payload, token);
}

// Uploads a finalized video segment DIRECTLY from the browser to Supabase Storage
// using a short-lived signed upload URL. Railway never receives or proxies video bytes.
export function uploadSegmentDirectToSupabase({
  uploadUrl,
  blob,
  mimeType,
  onProgress,
  timeoutMs = 90_000,
}) {
  return new Promise((resolve, reject) => {
    if (!uploadUrl || !blob) {
      reject(new Error('Missing signed upload URL or video segment blob'));
      return;
    }

    const xhr = new XMLHttpRequest();
    xhr.open('PUT', uploadUrl, true);
    xhr.timeout = timeoutMs;
    xhr.setRequestHeader('Content-Type', getBaseMimeType(mimeType || blob.type));
    xhr.setRequestHeader('x-upsert', 'true');

    xhr.upload.onprogress = (evt) => {
      if (evt.lengthComputable && typeof onProgress === 'function') {
        const pct = Math.min(100, Math.max(0, Math.round((evt.loaded / evt.total) * 100)));
        onProgress(pct);
      }
    };

    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) {
        if (typeof onProgress === 'function') onProgress(100);
        resolve({ ok: true, status: xhr.status });
      } else {
        const err = new Error(`Direct storage upload failed with HTTP ${xhr.status}`);
        err.status = xhr.status;
        reject(err);
      }
    };

    xhr.onerror = () => {
      const err = new Error('Network error during direct storage upload');
      err.status = 0;
      reject(err);
    };

    xhr.ontimeout = () => {
      const err = new Error('Direct storage upload timed out');
      err.status = 408;
      reject(err);
    };

    xhr.send(blob);
  });
}
