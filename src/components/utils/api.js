// Unified Central GTST API Client
// All student requests connect through one Central GTST API / Allocation Layer over HTTPS.
// Never expose AWS credentials, private IPs, RDS endpoints, or secrets in VITE_* variables.

const DEV_URL = typeof window !== 'undefined'
  ? `${window.location.protocol}//${window.location.hostname}:5000`
  : '';

const isBrowser = typeof window !== 'undefined';
const isLocalhost = isBrowser && (window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1');

const explicitCentralUrl = (
  import.meta.env?.VITE_CENTRAL_API_URL ||
  import.meta.env?.VITE_API_URL ||
  ''
).trim().replace(/\/+$/, '');

const USE_SAME_ORIGIN =
  import.meta.env?.VITE_SAME_ORIGIN_API === 'true' ||
  (isBrowser && !isLocalhost && !explicitCentralUrl);

export const API_BASE_URL = USE_SAME_ORIGIN
  ? ''
  : (explicitCentralUrl || (import.meta.env?.DEV ? DEV_URL : ''));

export const PRIMARY_API_URL = API_BASE_URL;

export function getActiveApiBaseUrl() {
  return API_BASE_URL;
}

const RETRY_DELAYS_MS = [300, 850];

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function executeRequest(url, path, { method, headers, initBody, signal }) {
  const init = { method, headers, signal };
  if (initBody !== undefined) init.body = initBody;
  return await fetch(`${url}${path}`, init);
}

async function apiRequest(method, path, { body, token, isFormData, idempotencyKey, maxRetries } = {}) {
  const headers = {};
  if (!isFormData) headers['Content-Type'] = 'application/json';
  if (token) headers.Authorization = `Bearer ${token}`;
  if (idempotencyKey) headers['X-Idempotency-Key'] = String(idempotencyKey);

  const initBody = isFormData ? body : body !== undefined ? JSON.stringify(body) : undefined;

  // Retry only safe GETs or explicitly idempotent requests with controlled backoff
  const isSafeToRetry = method === 'GET' || Boolean(idempotencyKey);
  const allowedRetries = typeof maxRetries === 'number'
    ? maxRetries
    : (isSafeToRetry ? RETRY_DELAYS_MS.length : 0);

  let response = null;

  for (let attempt = 0; attempt <= allowedRetries; attempt++) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 15000);

    try {
      response = await executeRequest(API_BASE_URL, path, {
        method,
        headers,
        initBody,
        signal: controller.signal
      });
      clearTimeout(timeout);
    } catch {
      clearTimeout(timeout);
      response = null;
      if (attempt < allowedRetries) {
        const jitter = Math.floor(Math.random() * 120);
        await sleep((RETRY_DELAYS_MS[attempt] || 1000) + jitter);
        continue;
      }
      break;
    }

    if ([502, 504].includes(response.status) && attempt < allowedRetries) {
      const jitter = Math.floor(Math.random() * 120);
      await sleep((RETRY_DELAYS_MS[attempt] || 1000) + jitter);
      continue;
    }

    break;
  }

  if (!response) {
    const error = new Error('Unable to reach the exam server. Please check your internet connection and try again.');
    error.status = 0;
    error.data = {};
    throw error;
  }

  const data = await response.json().catch(() => ({}));

  if (!response.ok) {
    const error = new Error(data.message || 'Request failed');
    error.status = response.status;
    error.data = data;
    throw error;
  }

  return data;
}

export function apiGet(path, token, options = {}) {
  return apiRequest('GET', path, { token, ...options });
}

export function apiPost(path, body, token, options = {}) {
  return apiRequest('POST', path, { body, token, ...options });
}

export function apiPut(path, body, token, options = {}) {
  return apiRequest('PUT', path, { body, token, ...options });
}

export function apiUpload(path, formData, token) {
  return apiRequest('POST', path, { body: formData, token, isFormData: true, maxRetries: 0 });
}
