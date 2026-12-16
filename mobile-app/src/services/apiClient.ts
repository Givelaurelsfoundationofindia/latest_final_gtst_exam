/**
 * Multi-Cloud Failover API Client matching GTST-EXAM-TEST-main/src/components/utils/api.js.
 * Primary URL comes from EXPO_PUBLIC_API_URL, with optional failover to EXPO_PUBLIC_BACKUP_API_URL
 * on unreachable host or 502/504 cloud proxy errors.
 */
function normalizeUrl(raw: string | undefined): string {
  const val = String(raw || '').trim();
  if (!val || val.toUpperCase() === 'NONE') return '';
  return val.replace(/\/+$/, '');
}

export const PRIMARY_API_URL =
  normalizeUrl(process.env.EXPO_PUBLIC_API_URL) || 'http://127.0.0.1:5000';
// Use the exact same single backend as the website; only enable failover if explicitly configured.
export const BACKUP_API_URL = normalizeUrl(process.env.EXPO_PUBLIC_BACKUP_API_URL);

let activeBaseUrl = PRIMARY_API_URL;

export function getActiveApiBaseUrl(): string {
  return activeBaseUrl;
}

export interface ApiError extends Error {
  status: number;
  data: any;
  code?: string;
}

export async function executeRequest(
  baseUrl: string,
  path: string,
  {
    method,
    headers,
    initBody,
    signal,
  }: {
    method: string;
    headers: Record<string, string>;
    initBody?: BodyInit;
    signal: AbortSignal;
  }
): Promise<Response> {
  const init: RequestInit = { method, headers, signal };
  if (initBody !== undefined) init.body = initBody;
  return fetch(`${baseUrl}${path}`, init);
}

export async function apiRequest<T = any>(
  method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE',
  path: string,
  {
    body,
    token,
    isFormData,
    primaryUrlOverride,
    backupUrlOverride,
  }: {
    body?: unknown;
    token?: string | null;
    isFormData?: boolean;
    primaryUrlOverride?: string;
    backupUrlOverride?: string;
  } = {}
): Promise<T> {
  const primary = primaryUrlOverride ?? PRIMARY_API_URL;
  const backup = backupUrlOverride ?? BACKUP_API_URL;

  if (!primary && !backup) {
    const err = new Error('App is not configured. Set EXPO_PUBLIC_API_URL in mobile-app/.env.') as ApiError;
    err.status = 0;
    err.data = {};
    throw err;
  }

  const headers: Record<string, string> = {};
  if (!isFormData) headers['Content-Type'] = 'application/json';
  if (token) headers.Authorization = `Bearer ${token}`;

  const initBody: BodyInit | undefined = isFormData
    ? (body as FormData)
    : body !== undefined
      ? JSON.stringify(body)
      : undefined;

  const currentActive = primaryUrlOverride
    ? primary
    : (activeBaseUrl || primary || backup);
  const candidateUrls = [currentActive];
  const alternateUrl = currentActive === primary ? backup : primary;
  if (alternateUrl && alternateUrl !== currentActive) {
    candidateUrls.push(alternateUrl);
  }

  let response: Response | undefined;

  for (let i = 0; i < candidateUrls.length; i += 1) {
    const targetUrl = candidateUrls[i];
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 15000);

    try {
      response = await executeRequest(targetUrl, path, {
        method,
        headers,
        initBody,
        signal: controller.signal,
      });
      clearTimeout(timeout);
    } catch {
      clearTimeout(timeout);
      if (i < candidateUrls.length - 1) {
        continue;
      }
      break;
    }

    if ([502, 503, 504].includes(response.status) && i < candidateUrls.length - 1) {
      continue;
    }

    if (targetUrl !== activeBaseUrl) {
      activeBaseUrl = targetUrl;
    }
    break;
  }

  if (!response) {
    const error = new Error(
      'Unable to reach the exam server. Please check your internet connection and try again.'
    ) as ApiError;
    error.status = 0;
    error.data = {};
    throw error;
  }

  const data: any = await response.json().catch(() => ({}));

  if (!response.ok) {
    const error = new Error(data.message || `Request failed (${response.status})`) as ApiError;
    error.status = response.status;
    error.data = data;
    error.code = data.code;
    throw error;
  }

  return data as T;
}

export function apiGet<T = any>(path: string, token?: string | null): Promise<T> {
  return apiRequest<T>('GET', path, { token });
}

export function apiPost<T = any>(path: string, body?: unknown, token?: string | null): Promise<T> {
  return apiRequest<T>('POST', path, { body, token });
}

export function apiUpload<T = any>(path: string, formData: FormData, token?: string | null): Promise<T> {
  return apiRequest<T>('POST', path, { body: formData, token, isFormData: true });
}

