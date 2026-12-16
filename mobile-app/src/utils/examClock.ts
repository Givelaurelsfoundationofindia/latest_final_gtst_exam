export interface CountdownAnchor {
  remainingSeconds: number;
  receivedAt: number;
}

export function monotonicNow(): number {
  if (typeof globalThis.performance !== 'undefined' && typeof globalThis.performance.now === 'function') {
    return globalThis.performance.now();
  }
  return Date.now();
}

/**
 * Anchor countdowns to server durations and a monotonic clock.
 * Changing the device's wall clock cannot add examination time.
 */
export function createCountdown(remainingSeconds: number | null | undefined, now: number = monotonicNow()): CountdownAnchor | null {
  return remainingSeconds == null
    ? null
    : {
        remainingSeconds: Math.max(0, Number(remainingSeconds) || 0),
        receivedAt: now,
      };
}

export function readCountdown(anchor: CountdownAnchor | null | undefined, now: number = monotonicNow()): number | null {
  if (!anchor) return null;
  return Math.max(0, Math.ceil(anchor.remainingSeconds - (now - anchor.receivedAt) / 1000));
}

export function formatCountdownMMSS(sec: number): string {
  const safe = Math.max(0, Math.floor(sec));
  const m = String(Math.floor(safe / 60)).padStart(2, '0');
  const s = String(safe % 60).padStart(2, '0');
  return `${m}:${s}`;
}

export function formatCountdownHHMMSS(totalSeconds: number): string {
  const s = Math.max(0, Math.floor(totalSeconds));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  const pad = (n: number) => String(n).padStart(2, '0');
  return h > 0 ? `${pad(h)}:${pad(m)}:${pad(sec)}` : `${pad(m)}:${pad(sec)}`;
}

