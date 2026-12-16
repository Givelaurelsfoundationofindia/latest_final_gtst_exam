import { apiGet } from './apiClient';
import type { Branding } from '../types';

export function fetchBranding(): Promise<{ success: boolean; branding: Branding | null }> {
  return apiGet('/api/exam/branding');
}

