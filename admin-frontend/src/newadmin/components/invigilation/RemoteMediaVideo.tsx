import React, { useEffect, useRef, useState } from 'react';
import { MonitorOff, RefreshCw, VideoOff } from 'lucide-react';
import type { SfuTrackKind, StudentTrackLifecycleState } from '../../types/liveInvigilation';

/**
 * Shared low-level <video> attachment component with unmute/ended listeners
 * and autoplay stall watchdog. Preserves DOM element and srcObject identity
 * whenever stream reference stays stable.
 */
export const RemoteMediaVideo = React.memo(function RemoteMediaVideo({
  stream,
  identity,
  trackSource,
  lifecycleState,
  emptyMessage,
  objectFitClass
}: {
  stream: MediaStream | undefined;
  identity: string;
  trackSource: SfuTrackKind;
  lifecycleState: StudentTrackLifecycleState;
  emptyMessage: string;
  objectFitClass: string;
}) {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const [hasTrack, setHasTrack] = useState(false);

  useEffect(() => {
    const el = videoRef.current;
    if (!el || !stream) {
      if (el) el.srcObject = null;
      setHasTrack(false);
      return undefined;
    }

    const videoTracks = stream.getVideoTracks();
    const activeTrack = videoTracks.find((t) => t.readyState === 'live') || videoTracks[0];
    if (!activeTrack) {
      el.srcObject = null;
      setHasTrack(false);
      return undefined;
    }

    if (el.srcObject !== stream) {
      el.srcObject = stream;
    }
    el.play?.().catch(() => {});
    setHasTrack(activeTrack.readyState === 'live');

    const handleUnmute = () => {
      if (activeTrack.readyState === 'live') {
        setHasTrack(true);
        if (el.paused) el.play?.().catch(() => {});
      }
    };
    const handleEnded = () => setHasTrack(false);
    activeTrack.addEventListener('unmute', handleUnmute);
    activeTrack.addEventListener('ended', handleEnded);

    const watchdog = setInterval(() => {
      if (activeTrack.readyState === 'ended') {
        setHasTrack(false);
        return;
      }
      if (activeTrack.readyState === 'live') {
        setHasTrack(true);
        if (el.paused) {
          el.play?.().catch(() => {});
        }
      }
    }, 3000);

    return () => {
      clearInterval(watchdog);
      activeTrack.removeEventListener('unmute', handleUnmute);
      activeTrack.removeEventListener('ended', handleEnded);
      if (el.srcObject === stream) {
        el.srcObject = null;
      }
    };
  }, [stream]);

  return (
    <div className="relative w-full h-full bg-slate-900 flex items-center justify-center overflow-hidden">
      <video
        ref={videoRef}
        autoPlay
        playsInline
        muted
        data-student-identity={identity}
        data-track-source={trackSource}
        data-has-live-track={hasTrack ? 'true' : 'false'}
        data-media-state={lifecycleState}
        className={`w-full h-full ${objectFitClass} ${hasTrack ? 'opacity-100' : 'opacity-0'}`}
      />
      {!hasTrack && (
        <div className="absolute inset-0 flex flex-col items-center justify-center text-slate-300 p-4 text-center bg-slate-900 pointer-events-none">
          {lifecycleState === 'RECOVERING' || lifecycleState === 'CONNECTING' ? (
            <RefreshCw className="w-6 h-6 mb-1.5 opacity-80 animate-spin text-amber-400" />
          ) : trackSource === 'screen' ? (
            <MonitorOff className="w-7 h-7 mb-1.5 opacity-70" />
          ) : (
            <VideoOff className="w-7 h-7 mb-1.5 opacity-70" />
          )}
          <span className="text-xs font-medium">{emptyMessage}</span>
        </div>
      )}
    </div>
  );
});
