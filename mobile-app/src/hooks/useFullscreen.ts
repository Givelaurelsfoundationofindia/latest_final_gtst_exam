import { useCallback, useEffect, useState } from 'react';
import { Platform, StatusBar } from 'react-native';
import * as NavigationBar from 'expo-navigation-bar';

/**
 * Native fullscreen/immersive-mode hook.
 * - Android: supports immersive mode via hidden StatusBar + `expo-navigation-bar` sticky-immersive.
 * - iOS: no equivalent system navigation lock API; honestly reports `supported: false` so the
 *   backend (`preflight.controller.js`) uses `fullscreenSupported: false` without blocking iOS users.
 */
export function useFullscreen() {
  const supported = Platform.OS === 'android';
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [error, setError] = useState('');

  const enterFullscreen = useCallback(async () => {
    if (!supported) {
      setIsFullscreen(false);
      return false;
    }
    try {
      StatusBar.setHidden(true, 'fade');
      await NavigationBar.setVisibilityAsync('hidden');
      await NavigationBar.setBehaviorAsync('overlay-swipe');
      setIsFullscreen(true);
      setError('');
      return true;
    } catch {
      setError('Unable to enable immersive fullscreen mode. Please tap Enter Fullscreen again.');
      setIsFullscreen(false);
      return false;
    }
  }, [supported]);

  const exitFullscreen = useCallback(async () => {
    StatusBar.setHidden(false, 'fade');
    if (Platform.OS === 'android') {
      try {
        await NavigationBar.setVisibilityAsync('visible');
      } catch {
        // Ignore
      }
    }
    setIsFullscreen(false);
  }, []);

  useEffect(() => {
    if (Platform.OS !== 'android') return undefined;
    const sub = NavigationBar.addVisibilityListener(({ visibility }) => {
      if (visibility === 'visible') {
        setIsFullscreen(false);
      } else {
        setIsFullscreen(true);
      }
    });
    return () => {
      sub.remove();
      StatusBar.setHidden(false, 'fade');
    };
  }, []);

  return { isFullscreen, enterFullscreen, exitFullscreen, supported, error };
}

