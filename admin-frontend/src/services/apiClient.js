// Multi-Cloud Failover API Client:
// Primary: Render (https://gtst-exam-test.onrender.com)
// Backup: AWS EC2 (https://3.107.103.14.sslip.io)

const DEV_URL = typeof window !== 'undefined'
  ? `${window.location.protocol}//${window.location.hostname}:5000`
  : '';

const isBrowser = typeof window !== 'undefined';
const isLocalhost = isBrowser && (window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1');

const USE_SAME_ORIGIN = import.meta.env?.VITE_SAME_ORIGIN_API === 'true' ||
  (isBrowser && !isLocalhost && !import.meta.env?.VITE_API_URL);

export const PRIMARY_API_URL = USE_SAME_ORIGIN
  ? ''
  : (import.meta.env?.VITE_API_URL ||
    (import.meta.env?.DEV ? DEV_URL : ''));

export const BACKUP_API_URL = (USE_SAME_ORIGIN || import.meta.env?.VITE_BACKUP_API_URL === 'NONE')
  ? ''
  : (import.meta.env?.VITE_BACKUP_API_URL || '');

let activeBaseUrl = PRIMARY_API_URL;

export function getActiveApiBaseUrl() {
  return activeBaseUrl;
}

export const API_BASE_URL = PRIMARY_API_URL;

const TOKEN_KEY = "adminToken";

// localStorage key read/written by the admin dashboard's login/logout
// flow (src/newadmin/App.tsx, src/newadmin/pages/LoginPage.tsx).
export function getToken() {
  return localStorage.getItem(TOKEN_KEY);
}

export function setToken(token) {
  localStorage.setItem(TOKEN_KEY, token);
}

export function clearToken() {
  localStorage.removeItem(TOKEN_KEY);
}

// Fired whenever a request comes back 401 (expired/invalid/deactivated
// admin session) so App.jsx can drop back to the login screen from
// anywhere, not just from the explicit logout button.
const SESSION_EXPIRED_EVENT = "admin-session-expired";

export function onSessionExpired(handler) {
  window.addEventListener(SESSION_EXPIRED_EVENT, handler);
  return () => window.removeEventListener(SESSION_EXPIRED_EVENT, handler);
}

export const REQUEST_TIMEOUT_MS = 60000;

async function withTimeout(path, options, readResponse) {
  const candidateUrls = [activeBaseUrl];
  const alternateUrl = activeBaseUrl === PRIMARY_API_URL ? BACKUP_API_URL : PRIMARY_API_URL;
  if (alternateUrl && alternateUrl !== activeBaseUrl) {
    candidateUrls.push(alternateUrl);
  }

  for (let i = 0; i < candidateUrls.length; i++) {
    const targetUrl = candidateUrls[i];
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    let shouldTryNext = false;

    try {
      const response = await fetch(`${targetUrl}${path}`, { ...options, signal: controller.signal });

      if ([502, 504].includes(response.status) && i < candidateUrls.length - 1) {
        console.warn(`[Admin Failover] Server at ${targetUrl} returned ${response.status}. Retrying via fallback: ${candidateUrls[i + 1]}`);
        shouldTryNext = true;
      } else {
        if (response.status === 401) {
          clearToken();
          window.dispatchEvent(new Event(SESSION_EXPIRED_EVENT));
        }

        if (targetUrl !== activeBaseUrl) {
          console.info(`[Admin Failover] Switching active API base URL from ${activeBaseUrl} to ${targetUrl}`);
          activeBaseUrl = targetUrl;
        }

        return await readResponse(response);
      }
    } catch (error) {
      if (!controller.signal.aborted && i < candidateUrls.length - 1) {
        console.warn(`[Admin Failover] Failed to connect to ${targetUrl}. Retrying via fallback: ${candidateUrls[i + 1]}`);
        shouldTryNext = true;
      } else {
        if (controller.signal.aborted) {
          const timeoutError = new Error('The server took too long to respond. Check your connection and retry.');
          timeoutError.status = 0;
          throw timeoutError;
        }
        throw error;
      }
    } finally {
      clearTimeout(timeout);
    }

    if (shouldTryNext) continue;
  }
}

async function request(method, path, { body, isFormData } = {}) {
  const headers = {};
  const token = getToken();
  if (token) headers.Authorization = `Bearer ${token}`;
  if (!isFormData && body !== undefined) headers["Content-Type"] = "application/json";

  return withTimeout(path, {
    method,
    headers,
    body: isFormData ? body : body !== undefined ? JSON.stringify(body) : undefined,
  }, async response => {
    const data = await response.json().catch(() => {
      if (!response.ok) return {};
      throw new Error('The server returned an invalid response. Check the backend API URL and retry.');
    });

    if (!response.ok) {
      const error = new Error(data.message || "Request failed");
      error.status = response.status;
      error.data = data;
      throw error;
    }

    return data;
  });
}

export const apiGet = (path) => request("GET", path);
export const apiPost = (path, body) => request("POST", path, { body });
export const apiPut = (path, body) => request("PUT", path, { body });
export const apiPatch = (path, body) => request("PATCH", path, { body });
export const apiDelete = (path) => request("DELETE", path);
export const apiUpload = (path, formData) => request("POST", path, { body: formData, isFormData: true });

// Authenticated binary download (e.g. the question upload template) —
// separate from request() above since the response body is a file blob,
// not JSON. Reuses the same auth header and 401 -> session-expired
// handling; triggers a normal browser save via a throwaway <a download>.
export async function apiDownload(path, filename) {
  const headers = {};
  const token = getToken();
  if (token) headers.Authorization = `Bearer ${token}`;

  const blob = await withTimeout(path, { method: "GET", headers }, async response => {
    if (!response.ok) {
      const data = await response.json().catch(() => ({}));
      const error = new Error(data.message || "Download failed");
      error.status = response.status;
      error.data = data;
      throw error;
    }

    return response.blob();
  });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  URL.revokeObjectURL(url);
}

// Authenticated binary fetch that hands back the raw Blob instead of
// triggering a save — for images displayed inline (e.g. the Captured
// Images gallery, which reads private-bucket screenshots that have no
// public URL). Same auth header + 401/session-expired handling as
// apiDownload; the caller is responsible for URL.createObjectURL/revoke.
export async function apiGetBlob(path) {
  const headers = {};
  const token = getToken();
  if (token) headers.Authorization = `Bearer ${token}`;

  return withTimeout(path, { method: "GET", headers }, async response => {
    if (!response.ok) {
      const data = await response.json().catch(() => ({}));
      const error = new Error(data.message || "Request failed");
      error.status = response.status;
      error.data = data;
      throw error;
    }

    return response.blob();
  });
}
