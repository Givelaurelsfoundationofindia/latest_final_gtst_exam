/**
 * Transaction-Scoped Database Actor Context (AsyncLocalStorage).
 *
 * Propagates verified caller claims (`gtst.actor_role`, `gtst.actor_id`,
 * `gtst.candidate_id`) into PostgreSQL via transaction-local `set_config(..., true)`
 * so pooled `pg` connections enforce student, admin, worker, and recovery RLS
 * without ever leaking claims across concurrent requests or pool reuse.
 */
const { AsyncLocalStorage } = require("node:async_hooks");
const { isUuid } = require("../utils/validation");

const DB_ACTOR_ROLES = Object.freeze({
    STUDENT: "STUDENT",
    ADMIN: "ADMIN",
    WORKER: "WORKER",
    RECOVERY: "RECOVERY"
});

const ALLOWED_ROLES = new Set(Object.values(DB_ACTOR_ROLES));
const SAFE_WORKER_ID_RE = /^[a-zA-Z0-9._:@-]{1,128}$/;

const actorStorage = new AsyncLocalStorage();

function normalizeActor(actor) {
    if (!actor || typeof actor !== "object") {
        throw new Error("DB actor context object is required");
    }
    const role = String(actor.role || "").trim().toUpperCase();
    if (!ALLOWED_ROLES.has(role)) {
        throw new Error(`Unsupported DB actor role: "${role}"`);
    }

    const rawActorId = actor.actorId !== undefined && actor.actorId !== null
        ? String(actor.actorId).trim()
        : "";
    const rawCandidateId = actor.candidateId !== undefined && actor.candidateId !== null
        ? String(actor.candidateId).trim()
        : "";

    if (role === DB_ACTOR_ROLES.ADMIN) {
        if (!isUuid(rawActorId)) {
            throw new Error("ADMIN DB actor context requires a valid UUID actorId");
        }
        return Object.freeze({ role, actorId: rawActorId, candidateId: "" });
    }

    if (role === DB_ACTOR_ROLES.STUDENT) {
        const cid = rawCandidateId || rawActorId;
        if (!isUuid(cid)) {
            throw new Error("STUDENT DB actor context requires a valid UUID candidateId");
        }
        return Object.freeze({ role, actorId: cid, candidateId: cid });
    }

    // WORKER / RECOVERY
    if (!rawActorId || !SAFE_WORKER_ID_RE.test(rawActorId)) {
        throw new Error(`${role} DB actor context requires a safe non-empty actorId`);
    }
    if (rawCandidateId && !isUuid(rawCandidateId)) {
        throw new Error(`${role} DB actor context candidateId must be a valid UUID when supplied`);
    }
    return Object.freeze({ role, actorId: rawActorId, candidateId: rawCandidateId });
}

function runWithDbActor(actor, fn) {
    const normalized = normalizeActor(actor);
    return actorStorage.run(normalized, fn);
}

function getDbActor() {
    return actorStorage.getStore() || null;
}

async function applyDbActorLocals(conn, actor) {
    const normalized = normalizeActor(actor);
    await conn.query(
        "SELECT set_config('gtst.actor_role', $1, true), set_config('gtst.actor_id', $2, true), set_config('gtst.candidate_id', $3, true)",
        [normalized.role, normalized.actorId, normalized.candidateId]
    );
}

async function clearDbActorLocals(conn) {
    await conn.query(
        "SELECT set_config('gtst.actor_role', '', false), set_config('gtst.actor_id', '', false), set_config('gtst.candidate_id', '', false)"
    );
}

module.exports = {
    DB_ACTOR_ROLES,
    normalizeActor,
    runWithDbActor,
    getDbActor,
    applyDbActorLocals,
    clearDbActorLocals
};
