import React from 'react';
import { RemoteMediaVideo } from './RemoteMediaVideo';
import type { StudentTrackLifecycleState } from '../../types/liveInvigilation';

export const StudentScreenSharePlayer = React.memo(function StudentScreenSharePlayer({
  stream,
  identity,
  screenShareStatus = 'INACTIVE',
  lifecycleState = 'IDLE'
}: {
  stream: MediaStream | undefined;
  identity: string;
  screenShareStatus?: string;
  lifecycleState?: StudentTrackLifecycleState;
}) {
  let emptyMessage = 'Screen Not Shared Yet';
  if (lifecycleState === 'RECOVERING' && screenShareStatus === 'ACTIVE') {
    emptyMessage = 'Reconnecting Screen Stream...';
  } else if (screenShareStatus === 'UNAVAILABLE') {
    emptyMessage = 'Screen Share Unavailable (Mobile)';
  } else if (screenShareStatus === 'DENIED') {
    emptyMessage = 'Screen Permission Denied';
  } else if (screenShareStatus === 'INTERRUPTED') {
    emptyMessage = 'Screen Share Interrupted';
  } else if (screenShareStatus === 'STOPPED') {
    emptyMessage = 'Screen Share Stopped';
  } else if (lifecycleState === 'FAILED' && screenShareStatus === 'ACTIVE') {
    emptyMessage = 'Screen Subscription Failed — Click Retry';
  } else if (screenShareStatus === 'ACTIVE') {
    emptyMessage = 'Awaiting Screen Stream...';
  }

  return (
    <RemoteMediaVideo
      stream={stream}
      identity={identity}
      trackSource="screen"
      lifecycleState={lifecycleState}
      emptyMessage={emptyMessage}
      objectFitClass="object-contain bg-slate-950"
    />
  );
});
