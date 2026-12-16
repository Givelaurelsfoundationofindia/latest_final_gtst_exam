/**
 * SFU Transport Provider Adapter.
 *
 * GTST+ uses Cloudflare Realtime Serverless SFU (`cloudflare-realtime`)
 * with native browser WebRTC (`RTCPeerConnection`).
 */

export const SFU_PROVIDERS = Object.freeze({
  CLOUDFLARE_REALTIME: 'cloudflare-realtime'
});

export function resolveSfuProvider(config = {}) {
  const raw = String(config?.sfuProvider || config?.provider || SFU_PROVIDERS.CLOUDFLARE_REALTIME)
    .trim()
    .toLowerCase();
  if (raw === SFU_PROVIDERS.CLOUDFLARE_REALTIME) {
    return SFU_PROVIDERS.CLOUDFLARE_REALTIME;
  }
  return SFU_PROVIDERS.CLOUDFLARE_REALTIME;
}

export function describeSfuTransport(provider = SFU_PROVIDERS.CLOUDFLARE_REALTIME) {
  void provider;
  return {
    provider: SFU_PROVIDERS.CLOUDFLARE_REALTIME,
    label: 'Cloudflare Realtime SFU',
    supportsSimulcast: true,
    supportsDualVideoTracks: true
  };
}
