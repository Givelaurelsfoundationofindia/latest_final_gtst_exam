/**
 * Pure WebRTC SFU Browser Engine for Cloudflare Realtime (Calls) SFU.
 * Zero LiveKit dependency and zero secret exposure.
 */

export const DEFAULT_CLOUDFLARE_ICE_SERVERS = [
  { urls: ['stun:stun.cloudflare.com:3478', 'stun:stun.cloudflare.com:443'] }
];

export function createCloudflarePeerConnection(iceServers) {
  const servers = Array.isArray(iceServers) && iceServers.length
    ? iceServers
    : DEFAULT_CLOUDFLARE_ICE_SERVERS;
  return new RTCPeerConnection({
    iceServers: servers,
    bundlePolicy: 'max-bundle'
  });
}

export function createSerialQueue() {
  let tail = Promise.resolve();
  return function enqueue(fn) {
    const next = tail.catch(() => {}).then(fn);
    tail = next.catch(() => {});
    return next;
  };
}

/**
 * Waits until WebRTC ICE gathering completes (or timeout elapses once at least local SDP exists)
 * because Cloudflare Calls Connection API takes complete offer/answer SDPs without trickle endpoints.
 */
export function waitForIceGatheringComplete(pc, timeoutMs = 1500) {
  if (!pc || pc.iceGatheringState === 'complete') {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    let settled = false;
    let timer = null;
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
    const onCandidate = (evt) => {
      if (!evt.candidate) finish();
    };
    pc.addEventListener('icegatheringstatechange', onStateChange);
    pc.addEventListener('icecandidate', onCandidate);
    timer = setTimeout(finish, timeoutMs);
  });
}

/**
 * Adds one or more local MediaStreamTracks as sendonly transceivers, generates an SDP offer,
 * waits for ICE candidates, publishes through our authenticated backend SFU endpoint,
 * and applies the SFU SDP answer (handling immediate renegotiation if requested).
 */
export async function publishTracksOverSfu({
  pc,
  enqueue,
  items,
  publishFn,
  renegotiateFn
}) {
  if (!pc || pc.signalingState === 'closed') {
    throw new Error('PeerConnection is closed');
  }
  if (!Array.isArray(items) || items.length === 0) {
    return [];
  }

  return enqueue(async () => {
    if (pc.signalingState === 'closed') {
      throw new Error('PeerConnection is closed');
    }

    const entries = items.map(({ track, kind, maxBitrate }) => {
      const transceiver = pc.addTransceiver(track, { direction: 'sendonly' });
      if (maxBitrate && typeof transceiver.sender?.getParameters === 'function') {
        try {
          const params = transceiver.sender.getParameters() || {};
          if (!params.encodings || params.encodings.length === 0) {
            params.encodings = [{}];
          }
          params.encodings[0].maxBitrate = maxBitrate;
          transceiver.sender.setParameters(params).catch(() => {});
        } catch {
          // Optional bitrate hint unsupported in some browsers
        }
      }
      return { track, kind, transceiver };
    });

    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    await waitForIceGatheringComplete(pc, 1500);

    const localDesc = pc.localDescription || offer;
    const trackDescriptors = entries.map((e) => ({
      kind: e.kind,
      mid: e.transceiver.mid
    }));

    const res = await publishFn({
      sessionDescription: { type: localDesc.type, sdp: localDesc.sdp },
      tracks: trackDescriptors
    });

    if (res?.sessionDescription?.sdp) {
      await pc.setRemoteDescription(new RTCSessionDescription(res.sessionDescription));
      if (res.sessionDescription.type === 'offer' && res.requiresImmediateRenegotiation && renegotiateFn) {
        const ans = await pc.createAnswer();
        await pc.setLocalDescription(ans);
        await waitForIceGatheringComplete(pc, 1200);
        const finalDesc = pc.localDescription || ans;
        await renegotiateFn({
          sessionDescription: { type: finalDesc.type, sdp: finalDesc.sdp }
        });
      }
    }

    return entries.map((e, idx) => ({
      kind: e.kind,
      mid: res?.tracks?.[idx]?.mid ?? e.transceiver.mid,
      trackName: res?.tracks?.[idx]?.trackName || null,
      transceiver: e.transceiver,
      sender: e.transceiver.sender,
      track: e.track
    }));
  });
}

/**
 * Applies a remote SFU SDP offer (during remote track subscription), creates an answer,
 * gathers ICE candidates, and completes PUT /renegotiate through backend.
 */
export async function completeRemoteSubscriptionSfu({
  pc,
  enqueue,
  sessionDescription,
  requiresImmediateRenegotiation,
  renegotiateFn
}) {
  if (!pc || pc.signalingState === 'closed' || !sessionDescription?.sdp) return;

  const run = async () => {
    if (pc.signalingState === 'closed') return;
    await pc.setRemoteDescription(new RTCSessionDescription(sessionDescription));
    if (sessionDescription.type === 'offer' || requiresImmediateRenegotiation) {
      const answer = await pc.createAnswer();
      await pc.setLocalDescription(answer);
      await waitForIceGatheringComplete(pc, 1200);
      const finalAnswer = pc.localDescription || answer;
      if (renegotiateFn) {
        await renegotiateFn({
          sessionDescription: { type: finalAnswer.type, sdp: finalAnswer.sdp }
        });
      }
    }
  };
  return typeof enqueue === 'function' ? enqueue(run) : run();
}

/**
 * Inspects RTCPeerConnection.getStats() to map live WebRTC network health
 * to GTST quality tiers: EXCELLENT | GOOD | POOR | LOST | UNKNOWN.
 */
export async function measurePeerConnectionQuality(pc) {
  if (!pc || pc.connectionState === 'failed' || pc.iceConnectionState === 'failed') {
    return 'LOST';
  }
  if (pc.connectionState === 'disconnected' || pc.iceConnectionState === 'disconnected') {
    return 'POOR';
  }
  if (typeof pc.getStats !== 'function') return 'UNKNOWN';
  try {
    const stats = await pc.getStats();
    let rtt = null;
    let packetsLost = 0;
    let packetsTotal = 0;
    stats.forEach((report) => {
      if (report.type === 'candidate-pair' && report.nominated && typeof report.currentRoundTripTime === 'number') {
        rtt = report.currentRoundTripTime;
      }
      if (report.type === 'outbound-rtp' || report.type === 'remote-inbound-rtp') {
        if (typeof report.packetsLost === 'number') packetsLost += Math.max(0, report.packetsLost);
        if (typeof report.packetsSent === 'number') packetsTotal += Math.max(0, report.packetsSent);
        if (typeof report.packetsReceived === 'number') packetsTotal += Math.max(0, report.packetsReceived);
      }
    });

    const lossRatio = packetsTotal > 0 ? packetsLost / packetsTotal : 0;
    if (lossRatio > 0.08 || (rtt !== null && rtt > 0.6)) return 'POOR';
    if (lossRatio > 0.02 || (rtt !== null && rtt > 0.25)) return 'GOOD';
    if (pc.iceConnectionState === 'connected' || pc.iceConnectionState === 'completed' || pc.connectionState === 'connected') {
      return 'EXCELLENT';
    }
    return 'GOOD';
  } catch {
    return 'UNKNOWN';
  }
}
