import { useEffect, useRef } from 'react';
import { BackHandler } from 'react-native';

/**
 * Blocks the Android hardware Back button on forward-only exam screens,
 * mirroring src/hooks/usePreventBackNavigation.js.
 */
export function usePreventBackNavigation({
  enabled = true,
  onBlocked,
}: { enabled?: boolean; onBlocked?: () => void } = {}) {
  const onBlockedRef = useRef(onBlocked);
  onBlockedRef.current = onBlocked;

  useEffect(() => {
    if (!enabled) return undefined;
    const sub = BackHandler.addEventListener('hardwareBackPress', () => {
      onBlockedRef.current?.();
      return true;
    });
    return () => sub.remove();
  }, [enabled]);
}

