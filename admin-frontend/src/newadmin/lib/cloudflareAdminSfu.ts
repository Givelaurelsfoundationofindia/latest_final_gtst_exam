/**
 * Admin / Invigilator Cloudflare Realtime SFU WebRTC Client Helper.
 * Pure browser RTCPeerConnection + GTST backend SFU signaling APIs.
 * Zero LiveKit dependency and zero Cloudflare App Secret exposure.
 */

export const DEFAULT_CLOUDFLARE_ICE_SERVERS: RTCIceServer[] = [
  { urls: ['stun:stun.cloudflare.com:3478', 'stun:stun.cloudflare.com:443'] }
];

export interface ResolvedSfuTrackMeta {
  mid: string | null;
  trackName: string | null;
  studentId: string | null;
  kind: 'camera' | 'screen' | 'microphone' | string | null;
  liveSessionId?: string | null;
  errorCode?: string | null;
  errorDescription?: string | null;
}

export function createAdminPeerConnection(iceServers?: RTCIceServer[]): RTCPeerConnection {
  const servers = Array.isArray(iceServers) && iceServers.length
    ? iceServers
    : DEFAULT_CLOUDFLARE_ICE_SERVERS;
  return new RTCPeerConnection({
    iceServers: servers,
    bundlePolicy: 'max-bundle'
  });
}

export function createSerialQueue(): <T>(fn: () => Promise<T>) => Promise<T> {
  let tail: Promise<unknown> = Promise.resolve();
  return function enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const next = tail.catch(() => {}).then(fn);
    tail = next.catch(() => {});
    return next;
  };
}

export function waitForIceGatheringComplete(pc: RTCPeerConnection, timeoutMs = 1500): Promise<void> {
  if (!pc || pc.iceGatheringState === 'complete') {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const finish = () => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      pc.removeEventListener('icegatheringstatechange', onStateChange);
      pc.removeEventListener('icecandidate', onCandidate);
      resolve();
    };
    const onStateChange = () => {
      if (pc.iceGatheringState === 'complete') finish();
    };
    const onCandidate = (evt: RTCPeerConnectionIceEvent) => {
      if (!evt.candidate) finish();
    };
    pc.addEventListener('icegatheringstatechange', onStateChange);
    pc.addEventListener('icecandidate', onCandidate);
    timer = setTimeout(finish, timeoutMs);
  });
}

export async function completeAdminSfuAnswer({
  pc,
  sessionDescription,
  requiresImmediateRenegotiation,
  renegotiateFn
}: {
  pc: RTCPeerConnection;
  sessionDescription?: RTCSessionDescriptionInit | null;
  requiresImmediateRenegotiation?: boolean;
  renegotiateFn: (desc: RTCSessionDescriptionInit) => Promise<unknown>;
}): Promise<void> {
  if (!pc || pc.signalingState === 'closed' || !sessionDescription?.sdp) return;
  await pc.setRemoteDescription(new RTCSessionDescription(sessionDescription));
  if (sessionDescription.type === 'offer' || requiresImmediateRenegotiation) {
    const answer = await pc.createAnswer();
    await pc.setLocalDescription(answer);
    await waitForIceGatheringComplete(pc, 1200);
    const finalDesc = pc.localDescription || answer;
    await renegotiateFn({ type: finalDesc.type, sdp: finalDesc.sdp });
  }
}

export async function publishAdminAudioToSfu({
  pc,
  track,
  publishFn,
  renegotiateFn
}: {
  pc: RTCPeerConnection;
  track: MediaStreamTrack;
  publishFn: (payload: { mid: string | null; sessionDescription: RTCSessionDescriptionInit }) => Promise<{
    sessionDescription?: RTCSessionDescriptionInit | null;
    requiresImmediateRenegotiation?: boolean;
  }>;
  renegotiateFn: (desc: RTCSessionDescriptionInit) => Promise<unknown>;
}): Promise<{ mid: string | null; transceiver: RTCRtpTransceiver }> {
  if (!pc || pc.signalingState === 'closed') {
    throw new Error('Admin audio PeerConnection is closed');
  }
  const transceiver = pc.addTransceiver(track, { direction: 'sendonly' });
  const offer = await pc.createOffer();
  await pc.setLocalDescription(offer);
  await waitForIceGatheringComplete(pc, 1500);
  const localDesc = pc.localDescription || offer;
  const res = await publishFn({
    mid: transceiver.mid,
    sessionDescription: { type: localDesc.type, sdp: localDesc.sdp }
  });
  if (res?.sessionDescription?.sdp) {
    await pc.setRemoteDescription(new RTCSessionDescription(res.sessionDescription));
    if (res.sessionDescription.type === 'offer' && res.requiresImmediateRenegotiation) {
      const ans = await pc.createAnswer();
      await pc.setLocalDescription(ans);
      await waitForIceGatheringComplete(pc, 1200);
      const finalAns = pc.localDescription || ans;
      await renegotiateFn({ type: finalAns.type, sdp: finalAns.sdp });
    }
  }
  return { mid: transceiver.mid, transceiver };
}

