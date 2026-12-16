import { registerRootComponent } from 'expo';
import { NativeModules } from 'react-native';

// Initialize LiveKit WebRTC globals cleanly when running inside a Development Build or standalone APK.
// In standard Expo Go or environments without native WebRTC linked, do not load to avoid crashes.
if (NativeModules && (NativeModules as any).WebRTCModule) {
  try {
    const lk = require('@livekit/react-native');
    if (typeof lk?.registerGlobals === 'function') {
      lk.registerGlobals();
    }
  } catch {
    // Native WebRTC module unavailable in current runtime.
  }
}

import App from './App';

registerRootComponent(App);


