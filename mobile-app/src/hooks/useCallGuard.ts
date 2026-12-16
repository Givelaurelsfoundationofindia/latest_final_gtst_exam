/**
 * useCallGuard
 *
 * Detects when a phone call or VoIP call (WhatsApp, Telegram, etc.) steals audio
 * focus from the exam and surfaces a warning to the student.
 *
 * Strategy:
 *  - Android: when the app goes to `background` or `inactive` state unexpectedly
 *    during a guarded exam screen, the system is likely showing a call overlay.
 *    We detect the state change, record an event, and show a warning that blocks
 *    the UI until the student returns to the app.
 *
 * This runs at the React level on top of the native FLAG_SECURE + audio focus
 * already set in MainActivity.kt.
 */
import { useEffect, useRef } from 'react';
import { AppState, type AppStateStatus } from 'react-native';

export interface CallGuardOptions {
  /** Whether the guard is active (should be true during exam + system check) */
  active: boolean;
  /** Called when the app loses focus (possible incoming call / overlay) */
  onFocusLost: (reason: 'call_overlay' | 'background') => void;
  /** Called when the app regains focus */
  onFocusRestored: () => void;
  /** Grace period ms before treating a focus loss as a violation (default 2000ms) */
  graceMs?: number;
}

export function useCallGuard({
  active,
  onFocusLost,
  onFocusRestored,
  graceMs = 2000,
}: CallGuardOptions): void {
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lostRef = useRef(false);

  useEffect(() => {
    if (!active) return undefined;

    const handleChange = (nextState: AppStateStatus) => {
      if (nextState === 'active') {
        // App regained focus - cancel pending timer and restore
        if (timerRef.current) {
          clearTimeout(timerRef.current);
          timerRef.current = null;
        }
        if (lostRef.current) {
          lostRef.current = false;
          onFocusRestored();
        }
        return;
      }

      // App going to background or inactive (call overlay, notification shade, etc.)
      if (!lostRef.current && !timerRef.current) {
        timerRef.current = setTimeout(() => {
          timerRef.current = null;
          lostRef.current = true;
          // 'inactive' on Android usually means a system overlay (call screen)
          // 'background' means the student minimised the app
          onFocusLost(nextState === 'inactive' ? 'call_overlay' : 'background');
        }, graceMs);
      }
    };

    const sub = AppState.addEventListener('change', handleChange);
    return () => {
      sub.remove();
      if (timerRef.current) clearTimeout(timerRef.current);
      lostRef.current = false;
    };
  }, [active, graceMs, onFocusLost, onFocusRestored]);
}

