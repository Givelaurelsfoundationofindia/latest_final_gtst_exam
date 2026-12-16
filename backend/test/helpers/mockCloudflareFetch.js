const crypto = require("node:crypto");

const CF_PREFIX = "https://rtc.live.cloudflare.com/v1/";

function createCloudflareFetchMock() {
    const originalFetch = globalThis.fetch;
    const state = {
        sessions: new Map(),
        requests: []
    };

    function reset() {
        state.sessions.clear();
        state.requests = [];
    }

    async function handleCloudflareRequest(url, init = {}) {
        const expectedAppId = String(process.env.CLOUDFLARE_REALTIME_APP_ID || "").trim();
        const expectedToken = String(process.env.CLOUDFLARE_REALTIME_API_TOKEN || "").trim();
        const authHeader = String((init.headers && (init.headers.Authorization || init.headers.authorization)) || "");
        const method = String(init.method || "GET").toUpperCase();
        const body = init.body ? JSON.parse(String(init.body)) : {};

        state.requests.push({ url: String(url), method, body });

        if (!expectedAppId || !expectedToken || authHeader !== `Bearer ${expectedToken}`) {
            return new Response(JSON.stringify({ errorCode: "unauthorized", errorDescription: "Invalid Cloudflare API credentials" }), {
                status: 401,
                headers: { "Content-Type": "application/json" }
            });
        }

        const parsed = new URL(String(url));
        const segments = parsed.pathname.split("/").filter(Boolean);
        // Expected: v1 / apps / :appId / ...
        if (segments[0] !== "v1" || segments[1] !== "apps" || decodeURIComponent(segments[2] || "") !== expectedAppId) {
            return new Response(JSON.stringify({ errorCode: "not_found", errorDescription: "Unknown Cloudflare App ID" }), {
                status: 404,
                headers: { "Content-Type": "application/json" }
            });
        }

        if (segments[3] === "sessions" && segments[4] === "new" && method === "POST") {
            const sessionId = `cf_sess_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
            state.sessions.set(sessionId, { sessionId, tracks: new Map(), midCounter: 0 });
            return new Response(JSON.stringify({ sessionId }), {
                status: 201,
                headers: { "Content-Type": "application/json" }
            });
        }

        const sessionId = segments[4];
        const sess = state.sessions.get(sessionId);
        if (!sess) {
            return new Response(JSON.stringify({ errorCode: "session_not_found", errorDescription: "Session not found" }), {
                status: 404,
                headers: { "Content-Type": "application/json" }
            });
        }

        if (segments.length === 5 && method === "GET") {
            return new Response(
                JSON.stringify({
                    sessionId,
                    tracks: Array.from(sess.tracks.values())
                }),
                { status: 200, headers: { "Content-Type": "application/json" } }
            );
        }

        if (segments[5] === "tracks" && segments[6] === "new" && method === "POST") {
            const reqTracks = Array.isArray(body.tracks) ? body.tracks : [];
            const isLocalPublish = Boolean(body.sessionDescription && body.sessionDescription.sdp);

            if (isLocalPublish) {
                const outTracks = reqTracks.map((t) => {
                    const mid = String(t.mid ?? sess.midCounter++);
                    const trackObj = {
                        location: "local",
                        mid,
                        trackName: t.trackName,
                        status: "active"
                    };
                    sess.tracks.set(t.trackName, trackObj);
                    return trackObj;
                });
                return new Response(
                    JSON.stringify({
                        requiresImmediateRenegotiation: false,
                        sessionDescription: {
                            type: "answer",
                            sdp: "v=0\r\no=- 1001 1 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\n"
                        },
                        tracks: outTracks
                    }),
                    { status: 200, headers: { "Content-Type": "application/json" } }
                );
            }

            // Remote pull subscription
            const pulledTracks = reqTracks.map((t) => {
                const pubSession = state.sessions.get(t.sessionId);
                const pubTrack = pubSession?.tracks?.get(t.trackName);
                if (!pubTrack || pubTrack.status !== "active") {
                    return {
                        sessionId: t.sessionId,
                        trackName: t.trackName,
                        errorCode: "track_not_found",
                        errorDescription: "Requested track is not active"
                    };
                }
                const mid = String(sess.midCounter++);
                const subEntry = {
                    location: "remote",
                    sessionId: t.sessionId,
                    trackName: t.trackName,
                    mid,
                    status: "active"
                };
                sess.tracks.set(`${t.sessionId}:${t.trackName}`, subEntry);
                return subEntry;
            });

            return new Response(
                JSON.stringify({
                    requiresImmediateRenegotiation: true,
                    sessionDescription: {
                        type: "offer",
                        sdp: "v=0\r\no=- 2002 1 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\n"
                    },
                    tracks: pulledTracks
                }),
                { status: 200, headers: { "Content-Type": "application/json" } }
            );
        }

        if (segments[5] === "renegotiate" && method === "PUT") {
            return new Response(
                JSON.stringify({
                    sessionDescription: {
                        type: "answer",
                        sdp: "v=0\r\no=- 3003 1 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\n"
                    }
                }),
                { status: 200, headers: { "Content-Type": "application/json" } }
            );
        }

        if (segments[5] === "tracks" && segments[6] === "close" && method === "PUT") {
            const reqTracks = Array.isArray(body.tracks) ? body.tracks : [];
            const closeMids = new Set(reqTracks.map((t) => String(t.mid || "")).filter(Boolean));
            const closeNames = new Set(reqTracks.map((t) => String(t.trackName || "")).filter(Boolean));
            const closed = [];
            for (const entry of sess.tracks.values()) {
                if (closeMids.has(String(entry.mid)) || closeNames.has(String(entry.trackName)) || reqTracks.length === 0) {
                    entry.status = "closed";
                    closed.push({ mid: entry.mid, trackName: entry.trackName, status: "closed" });
                }
            }
            return new Response(
                JSON.stringify({
                    requiresImmediateRenegotiation: false,
                    sessionDescription: null,
                    tracks: closed
                }),
                { status: 200, headers: { "Content-Type": "application/json" } }
            );
        }

        return new Response(JSON.stringify({ errorCode: "unsupported", errorDescription: `Unhandled ${method} ${parsed.pathname}` }), {
            status: 400,
            headers: { "Content-Type": "application/json" }
        });
    }

    function install() {
        globalThis.fetch = async (url, init) => {
            if (typeof url === "string" && url.startsWith(CF_PREFIX)) {
                return handleCloudflareRequest(url, init);
            }
            return originalFetch(url, init);
        };
    }

    function restore() {
        globalThis.fetch = originalFetch;
    }

    return { install, restore, reset, state };
}

module.exports = { createCloudflareFetchMock };
