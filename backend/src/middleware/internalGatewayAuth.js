/**
 * Service-to-Service Replay-Protected HMAC Authentication Middleware
 * for Coordinator <-> Shard EC2 HTTPS Communication (Option A).
 *
 * Headers verified:
 *   - X-GTST-Shard-Id
 *   - X-GTST-Request-Id (unique UUID / nonce tracked in bounded replay window)
 *   - X-GTST-Gateway-Timestamp (ISO-8601 within configurable TTL window)
 *   - X-GTST-Gateway-Signature (HMAC-SHA256 hex digest)
 */
const crypto = require("node:crypto");
const { signInternalShardRequest } = require("../sharding/shardOrchestrator");

const MAX_NONCES = 20_000;
const seenRequestIds = new Map();

function pruneExpiredNonces(nowMs, ttlMs) {
    for (const [key, ts] of seenRequestIds) {
        if (nowMs - ts > ttlMs || seenRequestIds.size > MAX_NONCES) {
            seenRequestIds.delete(key);
        } else {
            break;
        }
    }
}

function verifyInternalGatewayRequest(req, options = {}) {
    const env = options.env || process.env;
    const secret = options.secret || env.GTST_INTERNAL_SHARD_SECRET || env.ADMIN_JWT_SECRET;
    const ttlSeconds = Math.max(10, Number(options.ttlSeconds || env.SHARD_SERVICE_TOKEN_TTL_SECONDS || 60));
    const ttlMs = ttlSeconds * 1000;

    const shardId = req.headers["x-gtst-shard-id"];
    const requestId = req.headers["x-gtst-request-id"];
    const timestamp = req.headers["x-gtst-gateway-timestamp"];
    const signature = req.headers["x-gtst-gateway-signature"];

    if (!shardId || !requestId || !timestamp || !signature) {
        return { ok: false, status: 401, code: "GATEWAY_AUTH_MISSING", message: "Missing gateway authentication headers" };
    }

    const reqTimeMs = Date.parse(String(timestamp));
    const nowMs = options.nowMs ?? Date.now();
    if (!Number.isFinite(reqTimeMs) || Math.abs(nowMs - reqTimeMs) > ttlMs) {
        return { ok: false, status: 401, code: "GATEWAY_TIMESTAMP_EXPIRED", message: "Gateway request timestamp is outside allowed window" };
    }

    const nonceStore = options.nonceStore || seenRequestIds;
    const nonceKey = `${shardId}:${requestId}`;
    if (nonceStore.has(nonceKey)) {
        return { ok: false, status: 409, code: "GATEWAY_REPLAY_DETECTED", message: "Duplicate gateway request ID rejected" };
    }

    const expectedSig = signInternalShardRequest(
        secret,
        req.method,
        req.originalUrl || req.url,
        String(timestamp),
        String(requestId),
        req.rawBodyString !== undefined ? req.rawBodyString : (req.body ? JSON.stringify(req.body) : "")
    );

    const a = Buffer.from(String(signature), "utf8");
    const b = Buffer.from(expectedSig, "utf8");
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
        return { ok: false, status: 403, code: "GATEWAY_SIGNATURE_INVALID", message: "Invalid gateway signature" };
    }

    nonceStore.set(nonceKey, nowMs);
    if (nonceStore === seenRequestIds) pruneExpiredNonces(nowMs, ttlMs);

    return { ok: true, shardId: String(shardId), requestId: String(requestId) };
}

function requireInternalGatewayAuth(options = {}) {
    return (req, res, next) => {
        const enforced = options.strict ?? (process.env.REQUIRE_INTERNAL_GATEWAY_AUTH === "true");
        if (!enforced) return next();

        const check = verifyInternalGatewayRequest(req, options);
        if (!check.ok) {
            return res.status(check.status).json({
                success: false,
                code: check.code,
                message: check.message
            });
        }
        req.gatewayAuth = { shardId: check.shardId, requestId: check.requestId };
        return next();
    };
}

module.exports = {
    verifyInternalGatewayRequest,
    requireInternalGatewayAuth
};
