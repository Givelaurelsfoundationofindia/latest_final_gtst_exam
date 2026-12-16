import React from 'react';
import { RemoteMediaVideo } from './RemoteMediaVideo';
import type { StudentTrackLifecycleState } from '../../types/liveInvigilation';

export const StudentCameraPlayer = React.memo(function StudentCameraPlayer({
  stream,
  identity,
  connectionStatus,
  cameraStatus,
  lifecycleState = 'IDLE'
}: {
  stream: MediaStream | undefined;
  identity: string;
  connectionStatus: string;
  cameraStatus: string;
  lifecycleState?: StudentTrackLifecycleState;
}) {
  let emptyMessage = 'Video Stream Offline';
  if (lifecycleState === 'RECOVERING') {
    emptyMessage = 'Reconnecting Camera Stream...';
  } else if (cameraStatus === 'DENIED') {
    emptyMessage = 'Camera Permission Denied';
  } else if (cameraStatus === 'DISABLED') {
    emptyMessage = 'Camera Disconnected';
  } else if (connectionStatus === 'DISCONNECTED') {
    emptyMessage = 'Student Disconnected';
  } else if (lifecycleState === 'FAILED') {
    emptyMessage = 'Camera Subscription Failed — Click Retry';
  } else if (connectionStatus === 'CONNECTED' && cameraStatus === 'ACTIVE') {
    emptyMessage = 'Awaiting Live Camera Stream...';
  }

  return (
    <RemoteMediaVideo
      stream={stream}
      identity={identity}
      trackSource="camera"
      lifecycleState={lifecycleState}
      emptyMessage={emptyMessage}
      objectFitClass="object-cover"
    />
  );
});
