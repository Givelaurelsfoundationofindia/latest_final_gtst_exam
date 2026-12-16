/**
 * Cloudflare Realtime Serverless SFU Service
 *
 * Implements the official Cloudflare Realtime (Calls) WebRTC Connection API:
 *   Base URL: https://rtc.live.cloudflare.com/v1/apps/{appId}
 *   - POST /sessions/new
 *   - GET  /sessions/{sessionId}
 *   - POST /sessions/{sessionId}/tracks/new
 *   - PUT  /sessions/{sessionId}/renegotiate
 *   - PUT  /sessions/{sessionId}/tracks/close
 *
 * Security:
 * - Zero hardcoded credential fallbacks. Reads strictly from process.env:
 *     CLOUDFLARE_REALTIME_APP_ID
 *     CLOUDFLARE_REALTIME_API_TOKEN
 * - API token is NEVER exposed to frontend browsers, responses, or logs.
 * - Optional short-lived TURN server credentials generated backend-side when
 *   CLOUDFLARE_TURN_KEY_ID and CLOUDFLARE_TURN_API_TOKEN are configured.
 * - Per-session mutations are serialized sequentially to avoid SDP offer/answer
 *   glare against Cloudflare's SFU session state machine.
 */

const CF_BASE_URL = "https://rtc.live.cloudflare.com/v1";
const DEFAULT_STUN_ICE_SERVERS = Object.freeze([
    Object.freeze({ urls: ["stun:stun.cloudflare.com:3478", "stun:stun.cloudflare.com:443"] })
]);

function getCloudflareConfig() {
    return {
        appId: String(process.env.CLOUDFLARE_REALTIME_APP_ID || "").trim(),
        apiToken: String(process.env.CLOUDFLARE_REALTIME_API_TOKEN || "").trim()
    };
}

function isCloudflareConfigured() {
    const { appId, apiToken } = getCloudflareConfig();
    return Boolean(appId && apiToken);
}

function getCloudflareAppId() {
    return getCloudflareConfig().appId;
}

function getTurnConfig() {
    return {
        turnKeyId: String(process.env.CLOUDFLARE_TURN_KEY_ID || "").trim(),
        turnApiToken: String(process.env.CLOUDFLARE_TURN_API_TOKEN || "").trim()
    };
}

// Serialize mutations for a single Cloudflare sessionId.
const sessionQueues = new Map();

async function serializeSessionMutation(sessionId, taskFn) {
    if (!sessionId) return taskFn();
    const prev = sessionQueues.get(sessionId) || Promise.resolve();
    const next = prev.catch(() => {}).then(taskFn);
    sessionQueues.set(sessionId, next);
    next.finally(() => {
        if (sessionQueues.get(sessionId) === next) {
            sessionQueues.delete(sessionId);
        }
    }).catch(() => {});
    return next;
}

async function cfRequest(path, { method = "POST", body = null, correlationId = null, timeoutMs = 12000 } = {}) {
    const { appId, apiToken } = getCloudflareConfig();
    if (!appId || !apiToken) {
        const err = new Error("Cloudflare Realtime SFU credentials are not configured on the server");
        err.code = "CLOUDFLARE_NOT_CONFIGURED";
        err.status = 503;
        throw err;
    }

    let url = `${CF_BASE_URL}/apps/${encodeURIComponent(appId)}${path}`;
    if (correlationId) {
        url += (url.includes("?") ? "&" : "?") + `correlationId=${encodeURIComponent(correlationId)}`;
    }

    const headers = {
        "Authorization": `Bearer ${apiToken}`
    };
    if (body !== null && body !== undefined) {
        headers["Content-Type"] = "application/json";
    }

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), timeoutMs);

    try {
        const res = await fetch(url, {
            method,
            headers,
            body: body !== null && body !== undefined ? JSON.stringify(body) : undefined,
            signal: controller.signal
        });

        clearTimeout(timeoutId);
        const data = await res.json().catch(() => null);

        if (!res.ok) {
            const safeMsg = data?.errorDescription || `Cloudflare SFU API error (${res.status})`;
            const err = new Error(safeMsg);
            err.status = res.status;
            err.code = data?.errorCode || "CLOUDFLARE_API_ERROR";
            err.details = data && typeof data === "object"
                ? { errorCode: data.errorCode, errorDescription: data.errorDescription }
                : null;
            throw err;
        }

        return data;
    } catch (err) {
        clearTimeout(timeoutId);
        if (err.name === "AbortError") {
            const timeoutErr = new Error("Cloudflare Realtime SFU request timed out");
            timeoutErr.code = "CLOUDFLARE_TIMEOUT";
            timeoutErr.status = 504;
            throw timeoutErr;
        }
        throw err;
    }
}

/**
 * Generates short-lived STUN + optional TURN ICE server list for WebRTC clients.
 * Never returns Cloudflare App Secret or TURN API Token.
 */
async function getIceServersConfig({ customIdentifier = null, ttl = 3600 } = {}) {
    const baseServers = DEFAULT_STUN_ICE_SERVERS.map((entry) => ({
        urls: [...entry.urls]
    }));

    const { turnKeyId, turnApiToken } = getTurnConfig();
    if (!turnKeyId || !turnApiToken) {
        return baseServers;
    }

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 6000);
    try {
        const res = await fetch(
            `${CF_BASE_URL}/turn/keys/${encodeURIComponent(turnKeyId)}/credentials/generate-ice-servers`,
            {
                method: "POST",
                headers: {
                    "Authorization": `Bearer ${turnApiToken}`,
                    "Content-Type": "application/json"
                },
                body: JSON.stringify({
                    ttl: Math.max(60, Math.min(86400, Number(ttl) || 3600)),
                    ...(customIdentifier ? { customIdentifier: String(customIdentifier).slice(0, 64) } : {})
                }),
                signal: controller.signal
            }
        );
        clearTimeout(timeoutId);
        if (!res.ok) return baseServers;
        const data = await res.json().catch(() => null);
        if (Array.isArray(data?.iceServers) && data.iceServers.length > 0) {
            return data.iceServers;
        }
        return baseServers;
    } catch {
        clearTimeout(timeoutId);
        return baseServers;
    }
}

/**
 * Creates a new WebRTC session on Cloudflare Realtime SFU.
 * Endpoint: POST /apps/{appId}/sessions/new
 */
async function createSession({ correlationId = null } = {}) {
    return cfRequest("/sessions/new", {
        method: "POST",
        body: null,
        correlationId
    });
}

/**
 * Inspects an active Cloudflare Realtime SFU session and its published/subscribed tracks.
 * Endpoint: GET /apps/{appId}/sessions/{sessionId}
 */
async function getSessionInfo({ sessionId }) {
    if (!sessionId) throw new Error("sessionId is required");
    return cfRequest(`/sessions/${encodeURIComponent(sessionId)}`, {
        method: "GET",
        body: null
    });
}

/**
 * Publishes local media tracks into an existing SFU session via SDP offer exchange.
 * Endpoint: POST /apps/{appId}/sessions/{sessionId}/tracks/new
 */
async function publishLocalTracks({ sessionId, sessionDescription, tracks }) {
    if (!sessionId) throw new Error("sessionId is required");
    if (!sessionDescription || sessionDescription.type !== "offer" || !sessionDescription.sdp) {
        throw new Error("Valid sessionDescription offer is required");
    }
    if (!Array.isArray(tracks) || tracks.length === 0) {
        throw new Error("At least one track must be specified");
    }

    return serializeSessionMutation(sessionId, async () => {
        return cfRequest(`/sessions/${encodeURIComponent(sessionId)}/tracks/new`, {
            method: "POST",
            body: {
                sessionDescription: {
                    type: "offer",
                    sdp: sessionDescription.sdp
                },
                tracks: tracks.map((t) => ({
                    location: "local",
                    mid: String(t.mid ?? "0"),
                    trackName: String(t.trackName || "camera")
                }))
            }
        });
    });
}

/**
 * Subscribes a session to remote tracks from one or more authorized publisher sessions.
 * Endpoint: POST /apps/{appId}/sessions/{sessionId}/tracks/new
 */
async function subscribeRemoteTracks({ sessionId, tracks, sessionDescription = null }) {
    if (!sessionId) throw new Error("sessionId is required");
    if (!Array.isArray(tracks) || tracks.length === 0) {
        throw new Error("At least one remote track must be specified");
    }

    return serializeSessionMutation(sessionId, async () => {
        const body = {
            tracks: tracks.map((t) => ({
                location: "remote",
                sessionId: String(t.sessionId),
                trackName: String(t.trackName)
            }))
        };
        if (sessionDescription && sessionDescription.sdp && sessionDescription.type) {
            body.sessionDescription = {
                type: sessionDescription.type,
                sdp: sessionDescription.sdp
            };
        }
        return cfRequest(`/sessions/${encodeURIComponent(sessionId)}/tracks/new`, {
            method: "POST",
            body
        });
    });
}

/**
 * Submits an SDP answer (or offer/ICE update) during SFU session renegotiation.
 * Endpoint: PUT /apps/{appId}/sessions/{sessionId}/renegotiate
 */
async function renegotiateSession({ sessionId, sessionDescription }) {
    if (!sessionId) throw new Error("sessionId is required");
    if (!sessionDescription || !sessionDescription.sdp) {
        throw new Error("Valid sessionDescription is required");
    }

    return serializeSessionMutation(sessionId, async () => {
        return cfRequest(`/sessions/${encodeURIComponent(sessionId)}/renegotiate`, {
            method: "PUT",
            body: {
                sessionDescription: {
                    type: sessionDescription.type || "answer",
                    sdp: sessionDescription.sdp
                }
            }
        });
    });
}

/**
 * Closes specific tracks (with optional SDP renegotiation) or force-closes all tracks.
 * Endpoint: PUT /apps/{appId}/sessions/{sessionId}/tracks/close
 */
async function closeSessionTracks({ sessionId, tracks = [], sessionDescription = null, force = true }) {
    if (!sessionId) return { success: true };

    return serializeSessionMutation(sessionId, async () => {
        try {
            let resolvedTracks = Array.isArray(tracks)
                ? tracks
                    .map((t) => (typeof t === "string" ? t : t?.mid))
                    .filter((m) => m !== undefined && m !== null && String(m).trim() !== "")
                    .map((m) => ({ mid: String(m) }))
                : [];

            if (resolvedTracks.length === 0) {
                const info = await cfRequest(`/sessions/${encodeURIComponent(sessionId)}`, {
                    method: "GET",
                    body: null
                }).catch(() => null);
                const activeMids = Array.isArray(info?.tracks)
                    ? info.tracks
                        .filter((t) => t?.mid !== undefined && t?.mid !== null && t?.status !== "closed")
                        .map((t) => ({ mid: String(t.mid) }))
                    : [];
                resolvedTracks = activeMids;
            }

            if (resolvedTracks.length === 0) {
                return { success: true, alreadyClosed: true };
            }

            const payload = {
                force: Boolean(force),
                tracks: resolvedTracks
            };
            if (!payload.force && sessionDescription && sessionDescription.sdp) {
                payload.sessionDescription = {
                    type: sessionDescription.type || "offer",
                    sdp: sessionDescription.sdp
                };
            }
            return await cfRequest(`/sessions/${encodeURIComponent(sessionId)}/tracks/close`, {
                method: "PUT",
                body: payload
            });
        } catch (err) {
            // Treat missing/expired SFU sessions as idempotent close success
            if (err.status === 404 || err.status === 410 || err.code === "session_not_found" || err.status === 425) {
                return { success: true, alreadyClosed: true };
            }
            throw err;
        }
    });
}

module.exports = {
    getCloudflareConfig,
    isCloudflareConfigured,
    getCloudflareAppId,
    getIceServersConfig,
    createSession,
    getSessionInfo,
    publishLocalTracks,
    subscribeRemoteTracks,
    renegotiateSession,
    closeSessionTracks,
    serializeSessionMutation
};
