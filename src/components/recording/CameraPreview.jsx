import React from 'react';

export default function CameraPreview({ videoRef, stream, ready, error }) {
  return (
    <div className={`camera-preview exam-camera-preview ${ready ? 'face-ok' : ''}`}>
      <video
        ref={(video) => {
          if (videoRef) videoRef.current = video;
          if (video && stream && video.srcObject !== stream) {
            video.srcObject = stream;
            video.play().catch(() => {});
          }
        }}
        autoPlay
        playsInline
        muted
        aria-label="Your live camera recording preview"
        className="video-preview"
        onLoadedMetadata={(event) => event.currentTarget.play().catch(() => {})}
        onCanPlay={(event) => event.currentTarget.play().catch(() => {})}
      />
      <span className="camera-preview-label" role="status">
        {ready ? 'Camera Connected' : error ? 'Camera Disconnected' : 'Connecting…'}
      </span>
    </div>
  );
}
