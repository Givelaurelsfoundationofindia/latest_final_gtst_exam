const jwt = require("jsonwebtoken");
const { getShardOrchestrator } = require("../sharding/shardOrchestrator");
const { SESSION_EXPIRED_BODY } = require("../utils/studentSessions");
const { isUuid } = require("../utils/validation");

function decodeShardStudentToken(req, { allowExpired = false } = {}) {
    const [scheme, token] = (req.headers.authorization || "").split(" ");
    if (scheme !== "Bearer" || !token) return null;
    const secret = process.env.STUDENT_JWT_SECRET;
    if (!secret) throw new Error("STUDENT_JWT_SECRET is not configured");
    try {
        const payload = jwt.verify(token, secret, {
            algorithms: ["HS256"],
            ignoreExpiration: allowExpired
        });
        if (
            payload.typ !== "student" ||
            payload.adminId !== undefined ||
            !isUuid(payload.candidateId) ||
            !isUuid(payload.loginSessionId) ||
            !Number.isFinite(payload.exp)
        ) {
            return null;
        }
        return { payload, rawToken: token };
    } catch {
        return null;
    }
}

function issueShardStudentToken({ candidateId, registrationId, studentClass, loginSessionId, shardId, examKey }) {
    const token = jwt.sign(
        {
            candidateId,
            registrationId,
            studentClass,
            loginSessionId,
            shardId: shardId || null,
            examKey: examKey || null,
            typ: "student"
        },
        process.env.STUDENT_JWT_SECRET,
        {
            algorithm: "HS256",
            expiresIn: process.env.STUDENT_JWT_EXPIRES_IN || "4h"
        }
    );
    return {
        token,
        expiresAt: new Date(jwt.decode(token).exp * 1000).toISOString()
    };
}

/**
 * Authenticates student requests on `/api/gtst/*` and resolves the student's
 * permanently assigned shard repository (or marks `req.shardDegraded = true`
 * when the shard DB is down and journal-backed recovery/queuing applies).
 */
const shardStudentAuth = async (req, res, next) => {
    try {
        const parsed = decodeShardStudentToken(req);
        if (!parsed) {
            return res.status(401).json({
                success: false,
                message: "Authentication required. Please log in again."
            });
        }
        const { payload, rawToken } = parsed;
        const orchestrator = getShardOrchestrator();

        let shardId = payload.shardId || null;
        const examKey = payload.examKey || "DEFAULT_ACTIVE_EXAM";
        if (!shardId && payload.registrationId) {
            const alloc = await orchestrator.registry.getAllocation(payload.registrationId, examKey);
            if (alloc?.shardId) shardId = alloc.shardId;
        }
        shardId = shardId || process.env.SHARD_ID || "shard-1";

        let resolved = null;
        let degradedError = null;

        try {
            resolved = await orchestrator.resolveShardRepository(shardId, { allowFailover: true });
        } catch (err) {
            degradedError = err;
        }

        if (resolved?.repository) {
            try {
                const { data: lease, error: leaseErr } = await resolved.repository.rpc("touch_student_login_session", {
                    p_candidate_id: payload.candidateId,
                    p_login_session_id: payload.loginSessionId,
                    p_token_expires_at: new Date(payload.exp * 1000).toISOString()
                });
                if (leaseErr) throw leaseErr;
                if (!lease?.active) {
                    return res.status(409).json(SESSION_EXPIRED_BODY);
                }

                req.student = {
                    candidateId: payload.candidateId,
                    registrationId: payload.registrationId,
                    studentClass: payload.studentClass,
                    loginSessionId: payload.loginSessionId,
                    shardId,
                    examKey,
                    tokenExpiresAt: payload.exp,
                    loginExpiresAt: lease.expiresAt,
                    loginServerTime: lease.serverTime,
                    rawToken
                };
                req.shardContext = resolved;
                req.shardDegraded = false;
                return next();
            } catch (dbErr) {
                degradedError = dbErr;
            }
        }

        // If remote shard backend URL is configured (HTTP gateway mode), attach context for proxy forwarding
        const shardCfg = orchestrator.getShard(shardId);
        if (shardCfg?.backendUrl && !shardCfg.repository) {
            req.student = {
                candidateId: payload.candidateId,
                registrationId: payload.registrationId,
                studentClass: payload.studentClass,
                loginSessionId: payload.loginSessionId,
                shardId,
                examKey,
                tokenExpiresAt: payload.exp,
                rawToken
            };
            req.shardContext = { mode: "REMOTE_HTTPS_SHARD", shardId, backendId: shardCfg.backendId, repository: null };
            req.shardDegraded = Boolean(degradedError);
            return next();
        }

        // Scenario B: Shard RDS/EC2 is down — allow journal-backed endpoints (/answers, /recovery, /reconnect)
        const allowJournalFallback = orchestrator.journal.isJournalConfigured() && (
            req.path.startsWith("/answers") ||
            req.path.startsWith("/recovery/") ||
            req.path.startsWith("/reconnect")
        );

        if (allowJournalFallback) {
            req.student = {
                candidateId: payload.candidateId,
                registrationId: payload.registrationId,
                studentClass: payload.studentClass,
                loginSessionId: payload.loginSessionId,
                shardId,
                examKey,
                tokenExpiresAt: payload.exp,
                rawToken
            };
            req.shardContext = {
                mode: "DEGRADED_JOURNAL_ONLY",
                shardId,
                backendId: shardCfg?.backendId || shardId,
                repository: null,
                degradedReason: degradedError?.code || degradedError?.message || "SHARD_UNAVAILABLE"
            };
            req.shardDegraded = true;
            return next();
        }

        return res.status(503).json({
            success: false,
            code: degradedError?.code || "SESSION_UNAVAILABLE",
            shardId,
            message: "Your assigned examination shard is temporarily unavailable. Please retry shortly."
        });
    } catch (err) {
        console.error("[shardStudentAuth] error:", err.code || err.message);
        return res.status(503).json({
            success: false,
            code: "SESSION_UNAVAILABLE",
            message: "Unable to verify active examination session. Please retry shortly."
        });
    }
};

module.exports = {
    shardStudentAuth,
    decodeShardStudentToken,
    issueShardStudentToken
};
