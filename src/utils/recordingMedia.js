// Browser MediaRecorder helpers for continuous camera-only recording.
// Strictly video-only (audio: false); dynamically probes supported MIME types.

export const RECORDING_VIDEO_CONSTRAINTS = {
  width: { ideal: 640 },
  height: { ideal: 360 },
  frameRate: { ideal: 12, max: 15 },
};

export const TARGET_VIDEO_BITS_PER_SECOND = 300_000;
export const DEFAULT_SEGMENT_DURATION_MS = 60_000;

const MIME_CANDIDATES = [
  'video/webm;codecs=vp8',
  'video/webm;codecs=vp9',
  'video/webm',
  'video/mp4;codecs=avc1.42E01E',
  'video/mp4',
];

export function selectSupportedVideoMimeType() {
  if (typeof window === 'undefined' || typeof window.MediaRecorder !== 'function') {
    return null;
  }
  if (typeof window.MediaRecorder.isTypeSupported !== 'function') {
    return 'video/webm';
  }
  for (const candidate of MIME_CANDIDATES) {
    try {
      if (window.MediaRecorder.isTypeSupported(candidate)) {
        return candidate;
      }
    } catch {
      // Try next candidate
    }
  }
  return null;
}

export function getBaseMimeType(mimeType) {
  if (!mimeType || typeof mimeType !== 'string') return 'video/webm';
  return mimeType.split(';')[0].trim().toLowerCase() || 'video/webm';
}

// Always isolate ONLY live video tracks so audio is never recorded.
export function createVideoOnlyStream(sourceStream) {
  if (!sourceStream || typeof sourceStream.getVideoTracks !== 'function') return null;
  const videoTracks = sourceStream.getVideoTracks().filter((t) => t && t.readyState === 'live');
  if (!videoTracks.length) return null;
  return new MediaStream([videoTracks[0]]);
}

export async function computeBlobSha256(blob) {
  try {
    if (!blob || !globalThis.crypto?.subtle?.digest) return null;
    const buffer = await blob.arrayBuffer();
    const digest = await globalThis.crypto.subtle.digest('SHA-256', buffer);
    return Array.from(new Uint8Array(digest))
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('');
  } catch {
    return null;
  }
}

export function formatBytes(bytes) {
  const n = Number(bytes) || 0;
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(2)} MB`;
  return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}
