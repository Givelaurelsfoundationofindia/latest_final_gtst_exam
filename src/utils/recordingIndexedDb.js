// Bounded IndexedDB persistence for finalized camera recording segments awaiting upload.
// Never holds unbounded blobs in memory; surfaces clear storage warnings if unavailable/full.

const DB_NAME = 'gtst_camera_recordings_v1';
const DB_VERSION = 1;
const STORE_NAME = 'pending_segments';

export const MAX_PENDING_SEGMENTS = 60;
export const MAX_PENDING_BYTES = 150 * 1024 * 1024; // 150 MB local safety cap
export const WARN_PENDING_BYTES = 100 * 1024 * 1024; // 100 MB warning threshold

function openDb() {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('Browser IndexedDB storage is unavailable'));
      return;
    }
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        const store = db.createObjectStore(STORE_NAME, { keyPath: 'id' });
        store.createIndex('by_session', 'recordingSessionId', { unique: false });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error('Unable to open recording IndexedDB'));
  });
}

export function makePendingKey(recordingSessionId, segmentNumber) {
  return `${recordingSessionId}:${segmentNumber}`;
}

export async function listPendingSegments(recordingSessionId = null) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readonly');
    const store = tx.objectStore(STORE_NAME);
    const req = recordingSessionId
      ? store.index('by_session').getAll(IDBKeyRange.only(recordingSessionId))
      : store.getAll();
    req.onsuccess = () => {
      const rows = Array.isArray(req.result) ? req.result : [];
      rows.sort((a, b) => (a.segmentNumber || 0) - (b.segmentNumber || 0));
      resolve(rows);
    };
    req.onerror = () => reject(req.error || new Error('Failed to read pending segments'));
    tx.oncomplete = () => db.close();
  });
}

export async function getPendingStorageStats(recordingSessionId = null) {
  try {
    const rows = await listPendingSegments(recordingSessionId);
    const totalBytes = rows.reduce((sum, r) => sum + (Number(r.fileSizeBytes) || r.blob?.size || 0), 0);
    let quotaEstimate = null;
    if (typeof navigator !== 'undefined' && navigator.storage?.estimate) {
      try {
        const est = await navigator.storage.estimate();
        quotaEstimate = {
          usage: est.usage ?? null,
          quota: est.quota ?? null,
          available: est.quota != null && est.usage != null ? Math.max(0, est.quota - est.usage) : null,
        };
      } catch {
        // Ignore estimate errors
      }
    }
    return {
      available: true,
      count: rows.length,
      totalBytes,
      nearLimit: totalBytes >= WARN_PENDING_BYTES || rows.length >= Math.floor(MAX_PENDING_SEGMENTS * 0.8),
      atLimit: totalBytes >= MAX_PENDING_BYTES || rows.length >= MAX_PENDING_SEGMENTS,
      quotaEstimate,
    };
  } catch (err) {
    return {
      available: false,
      count: 0,
      totalBytes: 0,
      nearLimit: true,
      atLimit: false,
      error: err?.message || 'Local storage unavailable',
    };
  }
}

export async function savePendingSegment(record) {
  const stats = await getPendingStorageStats();
  if (!stats.available) {
    throw new Error(stats.error || 'Local offline recording storage is unavailable');
  }
  const incomingSize = Number(record.fileSizeBytes) || record.blob?.size || 0;
  if (stats.count >= MAX_PENDING_SEGMENTS || stats.totalBytes + incomingSize > MAX_PENDING_BYTES) {
    const err = new Error('Local browser recording buffer is full. Reconnect internet to upload pending segments.');
    err.code = 'LOCAL_STORAGE_FULL';
    throw err;
  }

  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readwrite');
    const store = tx.objectStore(STORE_NAME);
    const entry = {
      id: makePendingKey(record.recordingSessionId, record.segmentNumber),
      recordingSessionId: record.recordingSessionId,
      attemptId: record.attemptId || null,
      segmentNumber: record.segmentNumber,
      blob: record.blob,
      mimeType: record.mimeType,
      fileSizeBytes: incomingSize,
      durationSeconds: record.durationSeconds ?? 60,
      checksum: record.checksum || null,
      createdAt: record.createdAt || new Date().toISOString(),
      retryCount: record.retryCount || 0,
    };
    const req = store.put(entry);
    req.onsuccess = () => resolve(entry);
    req.onerror = () => reject(req.error || new Error('Unable to store pending video segment'));
    tx.oncomplete = () => db.close();
  });
}

export async function deletePendingSegment(recordingSessionId, segmentNumber) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readwrite');
    const req = tx.objectStore(STORE_NAME).delete(makePendingKey(recordingSessionId, segmentNumber));
    req.onsuccess = () => resolve(true);
    req.onerror = () => reject(req.error || new Error('Unable to delete pending segment'));
    tx.oncomplete = () => db.close();
  });
}

export async function clearSessionPendingSegments(recordingSessionId) {
  const rows = await listPendingSegments(recordingSessionId);
  if (!rows.length) return 0;
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readwrite');
    const store = tx.objectStore(STORE_NAME);
    for (const row of rows) {
      store.delete(row.id);
    }
    tx.oncomplete = () => {
      db.close();
      resolve(rows.length);
    };
    tx.onerror = () => reject(tx.error || new Error('Unable to clear pending segments'));
  });
}
