const crypto = require("node:crypto");
const rawSupabase = require("../config/examSupabase");
const registrationSupabase = require("../config/registrationSupabase");

let fallbackMemClient = null;
let liveTablesMode = "unknown"; // "supabase" | "memory"

function getFallbackMemClient() {
    if (!fallbackMemClient) {
        const { createMemorySupabase } = require("../../test/helpers/memorySupabase");
        fallbackMemClient = createMemorySupabase();
    }
    return fallbackMemClient;
}

async function ensureLiveTablesMode() {
    if (liveTablesMode !== "unknown") return liveTablesMode;
    try {
        const { error } = await rawSupabase.from("live_proctoring_rooms").select("id").limit(1);
        if (error && (error.code === "PGRST205" || error.code === "42P01")) {
            liveTablesMode = "memory";
            console.warn(
                "[liveInvigilation] Supabase tables from 024_live_invigilation.sql not found (PGRST205); using in-memory live_proctoring_* store for local session."
            );
            return liveTablesMode;
        }
        liveTablesMode = "supabase";
    } catch {
        liveTablesMode = "supabase";
    }
    return liveTablesMode;
}

const supabase = {
    from(table) {
        if (
            typeof table === "string" &&
            (table.startsWith("live_proctoring_") || table === "proctoring_screen_share_sessions") &&
            liveTablesMode === "memory"
        ) {
            return getFallbackMemClient().from(table);
        }
        return rawSupabase.from(table);
    }
};
const {
    getActiveExam,
    getStudentExamContext,
    getInProgressSession,
    getLatestSession,
    normalizeClassName
} = require("./_examShared");
const { logAdminAction } = require("../utils/auditLog");
const { isUuid, isNonEmptyString, sanitizeSearchTerm } = require("../utils/validation");
const {
    LIVE_INVIGILATION_PRIVACY_NOTICE,
    isLiveInvigilationEnabled,
    getRoomShardSize,
    buildClassIdentityKey,
    deriveSlotForExam,
    buildVideoRoomName,
    buildAudioRoomName
} = require("../utils/invigilationHelpers");
const cloudflareRealtime = require("../utils/cloudflareRealtime");
const { emitToExamAdmins, emitToStudent } = require("../realtime/socketServer");

const CALL_REQUEST_EXPIRY_MS = 2 * 60 * 1000;
const STALE_HEARTBEAT_MS = 180 * 1000;
const BATCH_SIZE = 100;

const VALID_CONNECTION_STATUSES = new Set(["DISCONNECTED", "CONNECTING", "CONNECTED", "RECONNECTING", "FAILED"]);
const VALID_CAMERA_STATUSES = new Set(["UNKNOWN", "ACTIVE", "DISABLED", "DENIED", "ERROR"]);
const VALID_PERMISSION_STATUSES = new Set(["PROMPT", "GRANTED", "DENIED"]);
const VALID_SCREEN_SHARE_STATUSES = new Set(["INACTIVE", "ACTIVE", "STOPPED", "DENIED", "UNAVAILABLE", "INTERRUPTED", "ERROR"]);
const VALID_SCREEN_SHARE_PERMISSIONS = new Set(["PROMPT", "GRANTED", "DENIED", "UNAVAILABLE"]);
const VALID_CONNECTION_QUALITIES = new Set(["UNKNOWN", "EXCELLENT", "GOOD", "POOR", "LOST"]);
const VALID_MONITORING_PLATFORMS = new Set(["DESKTOP_WEB", "MOBILE_BROWSER", "ANDROID_APP"]);
const VALID_MICROPHONE_STATUSES = new Set(["UNKNOWN", "ACTIVE", "MUTED", "NO_SIGNAL", "DENIED", "UNAVAILABLE"]);

const DEVICE_INFO_KEYS = new Set(["platform", "mobile", "screenWidth", "screenHeight", "language", "hardwareConcurrency", "deviceType", "monitoringPlatform"]);
const BROWSER_INFO_KEYS = new Set(["name", "userAgent", "screenShareSupported", "displaySurface", "reason", "os"]);
const CAPABILITY_KEYS = new Set([
    "getUserMedia",
    "getDisplayMedia",
    "visibilityState",
    "fullscreenEnabled",
    "secureContext",
    "coarsePointer",
    "touchCapable",
    "androidNativeApp",
    "androidMediaProjection"
]);

function sanitizeCapabilities(raw) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
    const out = {};
    for (const key of CAPABILITY_KEYS) {
        if (Object.prototype.hasOwnProperty.call(raw, key) && typeof raw[key] === "boolean") {
            out[key] = raw[key];
        }
    }
    return Object.keys(out).length ? out : null;
}

function resolveMonitoringPlatform({ explicitPlatform, deviceInfo, capabilities }) {
    if (VALID_MONITORING_PLATFORMS.has(explicitPlatform)) return explicitPlatform;
    if (VALID_MONITORING_PLATFORMS.has(deviceInfo?.monitoringPlatform)) return deviceInfo.monitoringPlatform;
    if (capabilities?.androidNativeApp || deviceInfo?.deviceType === "android-app") return "ANDROID_APP";
    if (deviceInfo?.mobile === true || ["mobile", "tablet"].includes(deviceInfo?.deviceType)) return "MOBILE_BROWSER";
    return "DESKTOP_WEB";
}

const ALLOWED_INVIGILATOR_ROLES = new Set(["admin", "super_admin", "invigilator", "proctor"]);
const VALID_SFU_TRACK_KINDS = new Set(["camera", "microphone", "screen", "call_audio"]);
const adminSfuSessionStore = new Map();

let invigilationSyncSeq = 0;
function nextSyncSeq() {
    invigilationSyncSeq = Math.max(invigilationSyncSeq + 1, Date.now() * 1000);
    return invigilationSyncSeq;
}

function emitAdminInvigilationEvent(examId, eventName, payload = {}) {
    if (!examId) return null;
    const syncSeq = payload.syncSeq || nextSyncSeq();
    const stamped = {
        ...payload,
        examId,
        syncSeq,
        timestamp: payload.timestamp || new Date().toISOString()
    };
    emitToExamAdmins(examId, eventName, stamped);
    return stamped;
}

function normalizeSfuState(raw) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
        return {
            provider: "cloudflare-realtime",
            studentSessionId: null,
            tracks: {},
            audioCalls: {},
            updatedAt: null
        };
    }
    return {
        provider: "cloudflare-realtime",
        studentSessionId: typeof raw.studentSessionId === "string" && raw.studentSessionId ? raw.studentSessionId : null,
        tracks: raw.tracks && typeof raw.tracks === "object" && !Array.isArray(raw.tracks) ? { ...raw.tracks } : {},
        audioCalls: raw.audioCalls && typeof raw.audioCalls === "object" && !Array.isArray(raw.audioCalls) ? { ...raw.audioCalls } : {},
        updatedAt: raw.updatedAt || null
    };
}

function buildMergedBrowserInfo(existingBrowserInfo, cleanBrowserInfo, nextSfuState = undefined) {
    const existing = existingBrowserInfo && typeof existingBrowserInfo === "object" && !Array.isArray(existingBrowserInfo)
        ? existingBrowserInfo
        : {};
    const merged = {
        ...existing,
        ...(cleanBrowserInfo && typeof cleanBrowserInfo === "object" ? cleanBrowserInfo : {})
    };
    const resolvedSfu = nextSfuState !== undefined ? nextSfuState : existing.sfu;
    if (resolvedSfu) {
        merged.sfu = resolvedSfu;
    }
    return Object.keys(merged).length ? merged : null;
}

const sessionBrowserUpdateQueue = new Map();

function enqueueSessionBrowserMutation(sessionId, workFn) {
    const key = String(sessionId || "default");
    const prev = sessionBrowserUpdateQueue.get(key) || Promise.resolve();
    const next = prev.catch(() => {}).then(workFn);
    const tracked = next.catch(() => {}).finally(() => {
        if (sessionBrowserUpdateQueue.get(key) === tracked) {
            sessionBrowserUpdateQueue.delete(key);
        }
    });
    sessionBrowserUpdateQueue.set(key, tracked);
    return next;
}

async function applySerializedSessionPatch({ sessionId, selectLatest = false, buildPatch }) {
    return enqueueSessionBrowserMutation(sessionId, async () => {
        const query = supabase.from("live_proctoring_sessions").select("*").eq("id", sessionId);
        const { data: latestRow, error: fetchErr } = selectLatest
            ? await query.single()
            : await query.maybeSingle();
        if (fetchErr) throw fetchErr;
        if (!latestRow) return null;

        const patch = await buildPatch(latestRow);
        if (!patch) return latestRow;

        const { data: updated, error: updErr } = await supabase
            .from("live_proctoring_sessions")
            .update(patch)
            .eq("id", sessionId)
            .select("*")
            .single();
        if (updErr) throw updErr;
        return updated;
    });
}

function assertInvigilatorRole(req, res) {
    const role = String(req.admin?.role || "").trim().toLowerCase();
    if (!req.admin?.id || !ALLOWED_INVIGILATOR_ROLES.has(role)) {
        res.status(403).json({
            success: false,
            code: "INVIGILATOR_FORBIDDEN",
            message: "Authorized invigilator role required"
        });
        return false;
    }
    return true;
}

function buildPublicPublishedTracks(sessionRow) {
    const sfu = normalizeSfuState(sessionRow?.browser_info?.sfu);
    const tracks = {};
    for (const kind of ["camera", "microphone", "screen"]) {
        const entry = sfu.tracks?.[kind];
        if (entry && entry.active && entry.trackName) {
            tracks[kind] = {
                kind,
                trackName: entry.trackName,
                mid: entry.mid || null,
                publishedAt: entry.publishedAt || sfu.updatedAt || null
            };
        }
    }
    return {
        hasSfuSession: Boolean(sfu.studentSessionId),
        tracks
    };
}

async function resolveAuthorizedAdminSfuSession({ adminSessionId, adminId, examId = null }) {
    if (!adminSessionId || typeof adminSessionId !== "string" || adminSessionId.length > 200) {
        return null;
    }
    const cached = adminSfuSessionStore.get(adminSessionId);
    if (cached && cached.active !== false) {
        if (cached.adminId !== adminId) return { forbidden: true };
        if (examId && cached.examId !== examId) return { examMismatch: true };
        return cached;
    }

    const { data: rows, error } = await supabase
        .from("live_proctoring_admin_actions")
        .select("id, admin_id, exam_id, metadata, created_at")
        .eq("action_type", "ADMIN_SFU_SESSION_CREATED")
        .order("created_at", { ascending: false })
        .limit(100);
    if (error) throw error;

    const match = (rows || []).find((r) => r.metadata?.adminSessionId === adminSessionId && r.metadata?.status !== "CLOSED");
    if (!match) return null;
    if (match.admin_id !== adminId) return { forbidden: true };
    if (examId && match.exam_id !== examId) return { examMismatch: true };

    const record = {
        sessionId: adminSessionId,
        adminId: match.admin_id,
        examId: match.exam_id,
        active: true,
        subscribedTracks: Array.isArray(match.metadata?.subscribedTracks) ? match.metadata.subscribedTracks : []
    };
    adminSfuSessionStore.set(adminSessionId, record);
    return record;
}

function sanitizeClientMetadata(raw, allowedKeys) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
    const out = {};
    for (const key of allowedKeys) {
        if (!Object.prototype.hasOwnProperty.call(raw, key)) continue;
        const val = raw[key];
        if (typeof val === "boolean") out[key] = val;
        else if (typeof val === "number" && Number.isFinite(val)) out[key] = val;
        else if (typeof val === "string" && val.trim()) out[key] = val.trim().slice(0, 200);
    }
    return Object.keys(out).length ? out : null;
}

function resolveWebhookTrackKind(event) {
    const src = event?.track?.source;
    const name = String(event?.track?.name || "").trim().toLowerCase();
    if (src === 3 || src === "SCREEN_SHARE" || src === "screen_share" || src === "SCREEN_SHARE_AUDIO" || name.includes("screen")) {
        return "SCREEN_SHARE";
    }
    if (src === 1 || src === "CAMERA" || src === "camera" || name === "camera") {
        return "CAMERA";
    }
    return "CAMERA";
}

async function applyScreenShareState({
    sessionRow,
    nextStatus,
    permissionStatus = null,
    stopReason = null,
    monitoringPlatform = null,
    capabilities = null,
    deviceInfo = null,
    browserInfo = null,
    dedupeKey = null,
    actorRole = "STUDENT",
    actorId = null
}) {
    if (!sessionRow) return { session: null, screenShareSession: null };
    const nowIso = new Date().toISOString();
    const cleanDevice = sanitizeClientMetadata(deviceInfo, DEVICE_INFO_KEYS);
    const cleanBrowser = sanitizeClientMetadata(browserInfo, BROWSER_INFO_KEYS);
    const cleanCaps = sanitizeCapabilities(capabilities);
    const resolvedPlatform = resolveMonitoringPlatform({
        explicitPlatform: monitoringPlatform || sessionRow.monitoring_platform,
        deviceInfo: cleanDevice || sessionRow.device_info,
        capabilities: cleanCaps || sessionRow.browser_capabilities
    });
    const prevStatus = sessionRow.screen_share_status || "INACTIVE";
    const resolvedPermission = VALID_SCREEN_SHARE_PERMISSIONS.has(permissionStatus)
        ? permissionStatus
        : nextStatus === "ACTIVE"
            ? "GRANTED"
            : nextStatus === "DENIED"
                ? "DENIED"
                : nextStatus === "UNAVAILABLE"
                    ? "UNAVAILABLE"
                    : null;

    const sessionPatch = { updated_at: nowIso };
    if (VALID_SCREEN_SHARE_STATUSES.has(nextStatus)) {
        sessionPatch.screen_share_status = nextStatus;
        if (nextStatus === "ACTIVE") {
            sessionPatch.screen_share_started_at = nowIso;
            sessionPatch.screen_share_ended_at = null;
        } else if (nextStatus === "STOPPED" || nextStatus === "INACTIVE" || nextStatus === "ERROR") {
            sessionPatch.screen_share_ended_at = nowIso;
        } else if (nextStatus === "INTERRUPTED") {
            sessionPatch.screen_share_interruptions = (sessionRow.screen_share_interruptions || 0) + 1;
        }
    }
    if (cleanDevice) sessionPatch.device_info = cleanDevice;
    if (cleanBrowser || sessionRow.browser_info) {
        sessionPatch.browser_info = buildMergedBrowserInfo(sessionRow.browser_info, cleanBrowser);
    }
    if (cleanCaps) sessionPatch.browser_capabilities = cleanCaps;
    if (resolvedPlatform) sessionPatch.monitoring_platform = resolvedPlatform;

    const { data: updatedSession, error: updErr } = await supabase
        .from("live_proctoring_sessions")
        .update(sessionPatch)
        .eq("id", sessionRow.id)
        .select("*")
        .single();
    if (updErr) throw updErr;

    if (resolvedPermission) {
        await supabase
            .from("live_proctoring_permissions")
            .upsert(
                {
                    candidate_id: sessionRow.candidate_id,
                    exam_id: sessionRow.exam_id,
                    screen_share_permission: resolvedPermission,
                    updated_at: nowIso
                },
                { onConflict: "candidate_id,exam_id" }
            );
    }

    let screenShareSession = null;
    try {
        const { data: latestShare } = await supabase
            .from("proctoring_screen_share_sessions")
            .select("*")
            .eq("candidate_id", sessionRow.candidate_id)
            .eq("exam_id", sessionRow.exam_id)
            .order("started_at", { ascending: false })
            .limit(1)
            .maybeSingle();

        if (nextStatus === "ACTIVE") {
            if (latestShare && ["ACTIVE", "INTERRUPTED"].includes(latestShare.stream_status)) {
                const { data: updatedShare } = await supabase
                    .from("proctoring_screen_share_sessions")
                    .update({
                        stream_status: "ACTIVE",
                        permission_status: "GRANTED",
                        stopped_at: null,
                        ...(cleanDevice ? { device_info: cleanDevice } : {}),
                        ...(cleanBrowser ? { browser_info: cleanBrowser } : {}),
                        updated_at: nowIso
                    })
                    .eq("id", latestShare.id)
                    .select("*")
                    .single();
                screenShareSession = updatedShare;
            } else {
                const { data: createdShare } = await supabase
                    .from("proctoring_screen_share_sessions")
                    .insert({
                        exam_id: sessionRow.exam_id,
                        candidate_id: sessionRow.candidate_id,
                        exam_session_id: updatedSession.exam_session_id || null,
                        live_session_id: updatedSession.id,
                        permission_status: "GRANTED",
                        stream_status: "ACTIVE",
                        started_at: nowIso,
                        monitoring_platform: resolvedPlatform,
                        browser_capabilities: cleanCaps,
                        device_info: cleanDevice,
                        browser_info: cleanBrowser,
                        created_at: nowIso,
                        updated_at: nowIso
                    })
                    .select("*")
                    .single();
                screenShareSession = createdShare;
            }
        } else if (nextStatus === "INTERRUPTED") {
            if (latestShare && ["ACTIVE", "INTERRUPTED"].includes(latestShare.stream_status)) {
                const { data: updatedShare } = await supabase
                    .from("proctoring_screen_share_sessions")
                    .update({
                        stream_status: "INTERRUPTED",
                        interruption_count: (latestShare.interruption_count || 0) + 1,
                        stop_reason: stopReason ? String(stopReason).slice(0, 120) : "network_interrupted",
                        updated_at: nowIso
                    })
                    .eq("id", latestShare.id)
                    .select("*")
                    .single();
                screenShareSession = updatedShare;
            }
        } else if (nextStatus === "STOPPED" || nextStatus === "ERROR") {
            if (latestShare && ["ACTIVE", "INTERRUPTED"].includes(latestShare.stream_status)) {
                const { data: closedShare } = await supabase
                    .from("proctoring_screen_share_sessions")
                    .update({
                        stream_status: "STOPPED",
                        stopped_at: nowIso,
                        stop_reason: stopReason ? String(stopReason).slice(0, 120) : "stopped",
                        updated_at: nowIso
                    })
                    .eq("id", latestShare.id)
                    .select("*")
                    .single();
                screenShareSession = closedShare;
            }
        } else if (nextStatus === "DENIED" || nextStatus === "UNAVAILABLE") {
            const { data: loggedShare } = await supabase
                .from("proctoring_screen_share_sessions")
                .insert({
                    exam_id: sessionRow.exam_id,
                    candidate_id: sessionRow.candidate_id,
                    exam_session_id: updatedSession.exam_session_id || null,
                    live_session_id: updatedSession.id,
                    permission_status: resolvedPermission || nextStatus,
                    stream_status: nextStatus,
                    started_at: nowIso,
                    stopped_at: nowIso,
                    stop_reason: stopReason ? String(stopReason).slice(0, 120) : nextStatus.toLowerCase(),
                    monitoring_platform: resolvedPlatform,
                    browser_capabilities: cleanCaps,
                    device_info: cleanDevice,
                    browser_info: cleanBrowser,
                    created_at: nowIso,
                    updated_at: nowIso
                })
                .select("*")
                .single();
            screenShareSession = loggedShare;
        }
    } catch (shareTableErr) {
        console.warn("[liveInvigilation] proctoring_screen_share_sessions sync warning:", shareTableErr.message || shareTableErr);
    }

    const eventType = nextStatus === "ACTIVE"
        ? "SCREEN_SHARE_STARTED"
        : nextStatus === "INTERRUPTED"
            ? "SCREEN_SHARE_INTERRUPTED"
            : nextStatus === "DENIED"
                ? "SCREEN_SHARE_DENIED"
                : nextStatus === "UNAVAILABLE"
                    ? "SCREEN_SHARE_UNAVAILABLE"
                    : nextStatus === "STOPPED" || nextStatus === "ERROR"
                        ? "SCREEN_SHARE_STOPPED"
                        : null;

    if (eventType && (nextStatus !== prevStatus || dedupeKey)) {
        await recordLiveEvent({
            examId: updatedSession.exam_id,
            candidateId: updatedSession.candidate_id,
            examSessionId: updatedSession.exam_session_id,
            liveSessionId: updatedSession.id,
            eventType,
            actorRole,
            actorId: actorId || (actorRole === "STUDENT" ? updatedSession.candidate_id : null),
            details: {
                screenShareStatus: nextStatus,
                permissionStatus: resolvedPermission,
                stopReason: stopReason ? String(stopReason).slice(0, 120) : null,
                ...(cleanBrowser ? { browser: cleanBrowser.name, displaySurface: cleanBrowser.displaySurface } : {})
            },
            dedupeKey: typeof dedupeKey === "string" && dedupeKey ? `ss:${dedupeKey}` : null
        });
    }

    if (nextStatus) {
        const streamPayload = {
            liveSessionId: updatedSession.id,
            examSessionId: updatedSession.exam_session_id || null,
            examId: updatedSession.exam_id,
            candidateId: updatedSession.candidate_id,
            screenShareStatus: nextStatus,
            permissionStatus: resolvedPermission,
            interruptions: updatedSession.screen_share_interruptions || 0,
            stopReason: stopReason || null,
            timestamp: nowIso,
            syncSeq: nextSyncSeq()
        };
        emitToExamAdmins(updatedSession.exam_id, "proctoring:stream_status", streamPayload);
        if (nextStatus === "ACTIVE") {
            emitAdminInvigilationEvent(updatedSession.exam_id, "invigilation:screen-share-started", streamPayload);
        } else if (["STOPPED", "INTERRUPTED", "DENIED", "ERROR"].includes(nextStatus)) {
            emitAdminInvigilationEvent(updatedSession.exam_id, "invigilation:screen-share-stopped", streamPayload);
        }
    }

    return { session: updatedSession, screenShareSession };
}

async function requireLiveInvigilationEnabled(req, res, next) {
    if (!isLiveInvigilationEnabled()) {
        return res.status(503).json({
            success: false,
            code: "LIVE_INVIGILATION_DISABLED",
            message: "Live invigilation is currently disabled."
        });
    }
    await ensureLiveTablesMode();
    return next();
}

function ensureCloudflareConfigured(res) {
    if (!cloudflareRealtime.isCloudflareConfigured()) {
        res.status(503).json({
            success: false,
            code: "CLOUDFLARE_NOT_CONFIGURED",
            message: "Cloudflare Realtime SFU credentials are not configured on the server"
        });
        return false;
    }
    return true;
}

function parsePagination(query, defaultLimit = 12, maxLimit = 100) {
    const page = Math.max(1, parseInt(query.page, 10) || 1);
    const limit = Math.min(maxLimit, Math.max(1, parseInt(query.limit, 10) || defaultLimit));
    return { page, limit, offset: (page - 1) * limit };
}

async function selectInBatches(values, runQuery) {
    const rows = [];
    for (let i = 0; i < values.length; i += BATCH_SIZE) {
        const { data, error } = await runQuery(values.slice(i, i + BATCH_SIZE));
        if (error) throw error;
        rows.push(...(data || []));
    }
    return rows;
}

async function resolveExamRecord(examId) {
    if (examId) {
        if (!isUuid(examId)) return null;
        let { data, error } = await supabase
            .from("exams")
            .select("id, exam_code, exam_name, status, seconds_per_question, exam_start_at, duration_minutes")
            .eq("id", examId)
            .maybeSingle();
        if (error?.code === "42703") {
            const fallback = await supabase
                .from("exams")
                .select("id, exam_code, exam_name, status, seconds_per_question")
                .eq("id", examId)
                .maybeSingle();
            if (fallback.error) throw fallback.error;
            data = fallback.data ? { ...fallback.data, exam_start_at: null, duration_minutes: null } : null;
        } else if (error) {
            throw error;
        }
        return data;
    }

    const active = await getActiveExam();
    if (!active) return null;
    return resolveExamRecord(active.id);
}

async function resolveStudentTargetExam(candidateId, studentClass) {
    const context = await getStudentExamContext(candidateId, studentClass);
    if (context?.exam) {
        const fullExam = await resolveExamRecord(context.exam.id);
        return { exam: fullExam || context.exam, examSession: context.session || null, code: null };
    }
    const latest = await getLatestSession(candidateId);
    if (latest) {
        const fullExam = await resolveExamRecord(latest.exam_id);
        if (fullExam) return { exam: fullExam, examSession: latest, code: null };
    }
    return { exam: null, examSession: null, code: context?.code || "NO_ACTIVE_EXAM" };
}

async function recordLiveEvent({
    examId,
    candidateId,
    examSessionId = null,
    liveSessionId = null,
    eventType,
    actorRole,
    actorId = null,
    details = null,
    dedupeKey = null
}) {
    if (!examId || !candidateId || !eventType || !actorRole) return null;
    try {
        const { data, error } = await supabase
            .from("live_proctoring_events")
            .insert({
                exam_id: examId,
                candidate_id: candidateId,
                exam_session_id: examSessionId,
                live_session_id: liveSessionId,
                event_type: eventType,
                actor_role: actorRole,
                actor_id: actorId,
                details,
                dedupe_key: dedupeKey
            })
            .select()
            .maybeSingle();
        if (error) {
            if (error.code === "23505" || error.code === "23514") return null;
            console.warn("[liveInvigilation] event insert warning:", error.message || error);
            return null;
        }
        return data;
    } catch (err) {
        console.warn("[liveInvigilation] event insert failed:", err.message || err);
        return null;
    }
}

async function recordLiveAdminAction({ adminId, candidateId = null, examId = null, actionType, reason = null, metadata = null }) {
    try {
        await supabase.from("live_proctoring_admin_actions").insert({
            admin_id: adminId,
            candidate_id: candidateId,
            exam_id: examId,
            action_type: actionType,
            reason: reason ? String(reason).slice(0, 500) : null,
            metadata
        });
    } catch (err) {
        console.warn("[liveInvigilation] admin action insert failed:", err.message || err);
    }
    await logAdminAction(adminId, actionType, "live_invigilation", candidateId || examId, metadata);
}

async function expireStaleRequestedCalls(candidateId = null) {
    const cutoff = new Date(Date.now() - CALL_REQUEST_EXPIRY_MS).toISOString();
    let query = supabase
        .from("live_proctoring_calls")
        .update({
            call_status: "MISSED",
            ended_at: new Date().toISOString(),
            ended_by: "SYSTEM"
        })
        .eq("call_status", "REQUESTED")
        .lte("requested_at", cutoff);
    if (candidateId) query = query.eq("candidate_id", candidateId);
    const { error } = await query;
    if (error && error.code !== "42P01") {
        console.warn("[liveInvigilation] expireStaleRequestedCalls warning:", error.message || error);
    }
}

async function allocateRoomForStudent({ candidateId, exam, studentClass }) {
    const { data: existingSession, error: sessionErr } = await supabase
        .from("live_proctoring_sessions")
        .select("id, room_id, slot_key, slot_label")
        .eq("candidate_id", candidateId)
        .eq("exam_id", exam.id)
        .maybeSingle();
    if (sessionErr) throw sessionErr;

    if (existingSession?.room_id) {
        const { data: existingRoom, error: roomErr } = await supabase
            .from("live_proctoring_rooms")
            .select("*")
            .eq("id", existingSession.room_id)
            .maybeSingle();
        if (roomErr) throw roomErr;
        if (existingRoom && existingRoom.status === "ACTIVE") {
            return existingRoom;
        }
    }

    const classInfo = buildClassIdentityKey(studentClass);
    const slotInfo = deriveSlotForExam(exam);
    const shardSize = getRoomShardSize();

    const { data: rooms, error: listErr } = await supabase
        .from("live_proctoring_rooms")
        .select("*")
        .eq("exam_id", exam.id)
        .eq("class_key", classInfo.classKey)
        .eq("slot_key", slotInfo.slotKey)
        .eq("status", "ACTIVE")
        .order("shard_index", { ascending: true });
    if (listErr) throw listErr;

    for (const room of rooms || []) {
        const { count, error: countErr } = await supabase
            .from("live_proctoring_sessions")
            .select("id", { count: "exact", head: true })
            .eq("room_id", room.id);
        if (countErr) throw countErr;
        if ((count || 0) < (room.max_participants || shardSize)) {
            return room;
        }
    }

    const nextShard = (rooms || []).reduce((max, r) => Math.max(max, r.shard_index + 1), 0);
    const roomName = buildVideoRoomName({
        examId: exam.id,
        classKey: classInfo.classKey,
        slotKey: slotInfo.slotKey,
        shardIndex: nextShard
    });

    const { data: created, error: createErr } = await supabase
        .from("live_proctoring_rooms")
        .insert({
            room_name: roomName,
            exam_id: exam.id,
            class_key: classInfo.classKey,
            class_name: classInfo.className,
            normalized_class: classInfo.normalizedClass,
            slot_key: slotInfo.slotKey,
            slot_label: slotInfo.slotLabel,
            shard_index: nextShard,
            max_participants: shardSize,
            status: "ACTIVE"
        })
        .select("*")
        .single();

    if (createErr?.code === "23505") {
        const { data: raced } = await supabase
            .from("live_proctoring_rooms")
            .select("*")
            .eq("exam_id", exam.id)
            .eq("class_key", classInfo.classKey)
            .eq("slot_key", slotInfo.slotKey)
            .eq("shard_index", nextShard)
            .maybeSingle();
        if (raced) return raced;
    }
    if (createErr) throw createErr;
    return created;
}

// =====================================================
// PUBLIC / CONFIG
// =====================================================

const getConfig = async (_req, res) => {
    const iceServers = await cloudflareRealtime.getIceServersConfig();
    return res.json({
        success: true,
        enabled: isLiveInvigilationEnabled(),
        configured: cloudflareRealtime.isCloudflareConfigured(),
        sfuProvider: "cloudflare-realtime",
        supportedSfuProviders: ["cloudflare-realtime"],
        iceServers,
        privacyNotice: LIVE_INVIGILATION_PRIVACY_NOTICE
    });
};

// =====================================================
// STUDENT ENDPOINTS
// =====================================================

const issueStudentToken = async (req, res) => {
    try {
        if (!ensureCloudflareConfigured(res)) return;
        const { candidateId, studentClass } = req.student;
        const {
            privacyNoticeAccepted,
            cameraPermission,
            microphonePermission,
            microphoneStatus,
            screenSharePermission,
            monitoringPlatform,
            capabilities,
            deviceInfo,
            browserInfo
        } = req.body || {};
        const cleanDevice = sanitizeClientMetadata(deviceInfo, DEVICE_INFO_KEYS) || {};
        const cleanBrowser = sanitizeClientMetadata(browserInfo, BROWSER_INFO_KEYS);
        const cleanCaps = sanitizeCapabilities(capabilities);
        const resolvedPlatform = resolveMonitoringPlatform({
            explicitPlatform: monitoringPlatform,
            deviceInfo: cleanDevice,
            capabilities: cleanCaps
        });
        if (resolvedPlatform) {
            cleanDevice.monitoringPlatform = resolvedPlatform;
        }
        if (cleanCaps) {
            cleanDevice.capabilities = cleanCaps;
        }

        const { data: candidate, error: candErr } = await supabase
            .from("exam_candidates")
            .select("id, registration_id, full_name, student_class, hall_ticket_number")
            .eq("id", candidateId)
            .maybeSingle();
        if (candErr) throw candErr;
        if (!candidate) {
            return res.status(404).json({ success: false, message: "Candidate profile not found" });
        }

        const target = await resolveStudentTargetExam(candidateId, candidate.student_class || studentClass);
        if (!target.exam) {
            return res.status(404).json({ success: false, code: target.code, message: "No active exam is configured" });
        }
        const exam = target.exam;
        const examSession = target.examSession || await getInProgressSession(candidateId);
        const slotInfo = deriveSlotForExam(exam);
        const room = await allocateRoomForStudent({
            candidateId,
            exam,
            studentClass: candidate.student_class || studentClass
        });

        const identity = `student:${candidateId}`;
        const nowIso = new Date().toISOString();

        const { data: prevSession } = await supabase
            .from("live_proctoring_sessions")
            .select("id, browser_info")
            .eq("candidate_id", candidateId)
            .eq("exam_id", exam.id)
            .maybeSingle();

        const cfSession = await cloudflareRealtime.createSession({
            correlationId: `${exam.id}:${candidateId}`
        });
        if (!cfSession?.sessionId) {
            throw new Error("Cloudflare SFU did not return a sessionId");
        }

        // If reconnecting after a prior SFU session, close stale tracks asynchronously (best-effort)
        const prevSfu = normalizeSfuState(prevSession?.browser_info?.sfu);
        if (prevSfu.studentSessionId && prevSfu.studentSessionId !== cfSession.sessionId) {
            cloudflareRealtime.closeSessionTracks({ sessionId: prevSfu.studentSessionId, force: true }).catch(() => { });
        }

        const nextSfuState = {
            provider: "cloudflare-realtime",
            studentSessionId: cfSession.sessionId,
            tracks: {},
            audioCalls: prevSfu.audioCalls || {},
            updatedAt: nowIso
        };
        const mergedBrowserInfo = buildMergedBrowserInfo(prevSession?.browser_info, cleanBrowser, nextSfuState);

        const { data: liveSession, error: liveErr } = await supabase
            .from("live_proctoring_sessions")
            .upsert({
                candidate_id: candidateId,
                exam_id: exam.id,
                exam_session_id: examSession?.id || null,
                room_id: room.id,
                livekit_identity: identity,
                slot_key: slotInfo.slotKey,
                slot_label: slotInfo.slotLabel,
                connection_status: "CONNECTING",
                monitoring_platform: resolvedPlatform,
                ...(VALID_MICROPHONE_STATUSES.has(microphoneStatus) ? { microphone_status: microphoneStatus } : {}),
                ...(cleanCaps ? { browser_capabilities: cleanCaps } : {}),
                ...(cleanDevice ? { device_info: cleanDevice } : {}),
                browser_info: mergedBrowserInfo,
                last_heartbeat_at: nowIso,
                started_at: nowIso,
                ended_at: null,
                updated_at: nowIso
            }, { onConflict: "candidate_id,exam_id" })
            .select("*")
            .single();
        if (liveErr) throw liveErr;

        if (
            privacyNoticeAccepted !== undefined ||
            cameraPermission !== undefined ||
            microphonePermission !== undefined ||
            screenSharePermission !== undefined
        ) {
            const permUpdate = {
                candidate_id: candidateId,
                exam_id: exam.id,
                updated_at: nowIso
            };
            if (typeof privacyNoticeAccepted === "boolean") {
                permUpdate.privacy_notice_accepted = privacyNoticeAccepted;
                permUpdate.privacy_notice_version = LIVE_INVIGILATION_PRIVACY_NOTICE.version;
                if (privacyNoticeAccepted) permUpdate.consent_at = nowIso;
            }
            if (VALID_PERMISSION_STATUSES.has(cameraPermission)) {
                permUpdate.camera_permission = cameraPermission;
            }
            if (VALID_PERMISSION_STATUSES.has(microphonePermission)) {
                permUpdate.microphone_permission = microphonePermission;
            }
            if (VALID_SCREEN_SHARE_PERMISSIONS.has(screenSharePermission)) {
                permUpdate.screen_share_permission = screenSharePermission;
            }
            await supabase
                .from("live_proctoring_permissions")
                .upsert(permUpdate, { onConflict: "candidate_id,exam_id" });
        }

        const iceServers = await cloudflareRealtime.getIceServersConfig({ customIdentifier: `stu-${candidateId.slice(0, 8)}` });

        return res.json({
            success: true,
            sfuProvider: "cloudflare-realtime",
            sessionId: cfSession.sessionId,
            cfSessionId: cfSession.sessionId,
            iceServers,
            identity,
            roomName: room.room_name,
            roomId: room.id,
            liveSessionId: liveSession.id,
            examId: exam.id,
            slotKey: slotInfo.slotKey,
            slotLabel: slotInfo.slotLabel,
            privacyNotice: LIVE_INVIGILATION_PRIVACY_NOTICE
        });
    } catch (error) {
        if (error.code === "CLOUDFLARE_NOT_CONFIGURED") {
            return res.status(503).json({ success: false, code: error.code, message: error.message });
        }
        console.error("[liveInvigilation.issueStudentToken] error:", error);
        return res.status(500).json({ success: false, message: "Unable to initialize live video session" });
    }
};

const joinStudentSession = async (req, res) => {
    try {
        const { candidateId, studentClass } = req.student;
        const { liveSessionId, cameraStatus, cameraPermission, microphonePermission, microphoneStatus, monitoringPlatform, capabilities, dedupeKey } = req.body || {};
        const nowIso = new Date().toISOString();
        const cleanCaps = sanitizeCapabilities(capabilities);

        let sessionRow = null;
        if (liveSessionId) {
            if (!isUuid(liveSessionId)) return res.status(400).json({ success: false, message: "Invalid liveSessionId" });
            const { data, error } = await supabase
                .from("live_proctoring_sessions")
                .select("*")
                .eq("id", liveSessionId)
                .maybeSingle();
            if (error) throw error;
            if (!data) return res.status(404).json({ success: false, message: "Live session not found" });
            if (data.candidate_id !== candidateId) return res.status(403).json({ success: false, message: "Forbidden" });
            sessionRow = data;
        } else {
            const target = await resolveStudentTargetExam(candidateId, studentClass);
            if (!target.exam) return res.status(404).json({ success: false, message: "No active exam is configured" });
            const { data } = await supabase
                .from("live_proctoring_sessions")
                .select("*")
                .eq("candidate_id", candidateId)
                .eq("exam_id", target.exam.id)
                .maybeSingle();
            sessionRow = data;
        }

        if (!sessionRow) {
            return res.status(404).json({ success: false, message: "Request a session token before joining" });
        }

        const activeAttempt = await getInProgressSession(candidateId);
        const nextCameraStatus = VALID_CAMERA_STATUSES.has(cameraStatus) ? cameraStatus : "ACTIVE";

        const { data: updated, error: updateErr } = await supabase
            .from("live_proctoring_sessions")
            .update({
                exam_session_id: activeAttempt?.id || sessionRow.exam_session_id || null,
                connection_status: "CONNECTED",
                camera_status: nextCameraStatus,
                mic_permission_status: VALID_PERMISSION_STATUSES.has(microphonePermission)
                    ? microphonePermission
                    : sessionRow.mic_permission_status,
                ...(VALID_MICROPHONE_STATUSES.has(microphoneStatus) ? { microphone_status: microphoneStatus } : {}),
                ...(VALID_MONITORING_PLATFORMS.has(monitoringPlatform) ? { monitoring_platform: monitoringPlatform } : {}),
                ...(cleanCaps ? { browser_capabilities: cleanCaps } : {}),
                last_heartbeat_at: nowIso,
                ended_at: null,
                updated_at: nowIso
            })
            .eq("id", sessionRow.id)
            .select("*")
            .single();
        if (updateErr) throw updateErr;

        if (VALID_PERMISSION_STATUSES.has(cameraPermission) || VALID_PERMISSION_STATUSES.has(microphonePermission)) {
            const permPatch = { candidate_id: candidateId, exam_id: updated.exam_id, updated_at: nowIso };
            if (VALID_PERMISSION_STATUSES.has(cameraPermission)) permPatch.camera_permission = cameraPermission;
            if (VALID_PERMISSION_STATUSES.has(microphonePermission)) permPatch.microphone_permission = microphonePermission;
            await supabase.from("live_proctoring_permissions").upsert(permPatch, { onConflict: "candidate_id,exam_id" });
        }

        const isReconnect =
            Boolean(sessionRow.last_heartbeat_at) ||
            sessionRow.connection_status === "DISCONNECTED" ||
            sessionRow.connection_status === "RECONNECTING" ||
            sessionRow.connection_status === "FAILED";
        await recordLiveEvent({
            examId: updated.exam_id,
            candidateId,
            examSessionId: updated.exam_session_id,
            liveSessionId: updated.id,
            eventType: isReconnect ? "VIDEO_RECONNECTED" : "VIDEO_CONNECTED",
            actorRole: "STUDENT",
            actorId: candidateId,
            details: { cameraStatus: nextCameraStatus },
            dedupeKey: typeof dedupeKey === "string" && dedupeKey ? `join:${dedupeKey}` : null
        });

        if (nextCameraStatus === "ACTIVE" || nextCameraStatus === "DISABLED" || nextCameraStatus === "DENIED") {
            await recordLiveEvent({
                examId: updated.exam_id,
                candidateId,
                examSessionId: updated.exam_session_id,
                liveSessionId: updated.id,
                eventType: nextCameraStatus === "ACTIVE" ? "CAMERA_ENABLED" : "CAMERA_DISABLED",
                actorRole: "STUDENT",
                actorId: candidateId,
                details: { cameraStatus: nextCameraStatus },
                dedupeKey: typeof dedupeKey === "string" && dedupeKey ? `cam:${dedupeKey}` : null
            });
        }

        const { data: candidateProfile } = await supabase
            .from("exam_candidates")
            .select("full_name, registration_id, student_class, hall_ticket_number")
            .eq("id", candidateId)
            .maybeSingle();

        const joinedPayload = {
            candidateId,
            fullName: candidateProfile?.full_name || null,
            registrationId: candidateProfile?.registration_id || null,
            studentClass: candidateProfile?.student_class || null,
            hallTicketNumber: candidateProfile?.hall_ticket_number || null,
            slotKey: updated.slot_key || null,
            slotLabel: updated.slot_label || null,
            examSessionId: updated.exam_session_id || null,
            examStatus: "IN_PROGRESS",
            liveSessionId: updated.id,
            connectionStatus: "CONNECTED",
            cameraStatus: nextCameraStatus,
            microphoneStatus: updated.microphone_status || "UNKNOWN",
            screenShareStatus: updated.screen_share_status || "INACTIVE",
            connectionQuality: updated.connection_quality || "UNKNOWN",
            monitoringPlatform: updated.monitoring_platform || "DESKTOP_WEB",
            browserCapabilities: updated.browser_capabilities || null,
            deviceInfo: updated.device_info || null,
            browserInfo: updated.browser_info || null,
            publishedTracks: buildPublicPublishedTracks(updated).tracks,
            lastHeartbeatAt: nowIso,
            timestamp: nowIso
        };
        emitAdminInvigilationEvent(updated.exam_id, "invigilation:student-joined", joinedPayload);
        if (isReconnect) {
            emitAdminInvigilationEvent(updated.exam_id, "invigilation:media-reconnected", joinedPayload);
        }

        return res.json({ success: true, session: updated });
    } catch (error) {
        console.error("[liveInvigilation.joinStudentSession] error:", error);
        return res.status(500).json({ success: false, message: "Unable to record session join" });
    }
};

const updateStudentSessionStatus = async (req, res) => {
    try {
        const { candidateId } = req.student;
        const {
            liveSessionId,
            connectionStatus,
            cameraStatus,
            cameraPermission,
            microphonePermission,
            microphoneStatus,
            screenShareStatus,
            screenSharePermission,
            connectionQuality,
            stopReason,
            monitoringPlatform,
            capabilities,
            deviceInfo,
            browserInfo,
            dedupeKey
        } = req.body || {};

        let query = supabase.from("live_proctoring_sessions").select("*").eq("candidate_id", candidateId);
        if (liveSessionId) {
            if (!isUuid(liveSessionId)) return res.status(400).json({ success: false, message: "Invalid liveSessionId" });
            query = query.eq("id", liveSessionId);
        } else {
            query = query.order("updated_at", { ascending: false }).limit(1);
        }
        const { data: sessionRow, error } = await query.maybeSingle();
        if (error) throw error;
        if (!sessionRow) return res.status(404).json({ success: false, message: "Live session not found" });

        const nowIso = new Date().toISOString();
        const activeAttempt = await getInProgressSession(candidateId);
        const patch = {
            exam_session_id: activeAttempt?.id || sessionRow.exam_session_id || null,
            last_heartbeat_at: nowIso,
            updated_at: nowIso
        };

        if (VALID_CONNECTION_STATUSES.has(connectionStatus)) patch.connection_status = connectionStatus;
        if (VALID_CAMERA_STATUSES.has(cameraStatus)) patch.camera_status = cameraStatus;
        if (VALID_PERMISSION_STATUSES.has(microphonePermission)) patch.mic_permission_status = microphonePermission;
        if (VALID_MICROPHONE_STATUSES.has(microphoneStatus)) patch.microphone_status = microphoneStatus;
        if (VALID_CONNECTION_QUALITIES.has(connectionQuality)) patch.connection_quality = connectionQuality;
        const cleanDevice = sanitizeClientMetadata(deviceInfo, DEVICE_INFO_KEYS);
        const cleanBrowser = sanitizeClientMetadata(browserInfo, BROWSER_INFO_KEYS);
        const cleanCaps = sanitizeCapabilities(capabilities);
        if (cleanDevice) patch.device_info = cleanDevice;
        if (cleanCaps) patch.browser_capabilities = cleanCaps;
        if (VALID_MONITORING_PLATFORMS.has(monitoringPlatform)) {
            patch.monitoring_platform = monitoringPlatform;
        } else if (cleanDevice || cleanCaps) {
            patch.monitoring_platform = resolveMonitoringPlatform({
                explicitPlatform: sessionRow.monitoring_platform,
                deviceInfo: cleanDevice || sessionRow.device_info,
                capabilities: cleanCaps || sessionRow.browser_capabilities
            });
        }

        const updated = await applySerializedSessionPatch({
            sessionId: sessionRow.id,
            selectLatest: true,
            buildPatch: (latestRow) => {
                const nextPatch = { ...patch };
                if (cleanBrowser) {
                    nextPatch.browser_info = buildMergedBrowserInfo(latestRow.browser_info, cleanBrowser);
                }
                return nextPatch;
            }
        });

        if (
            VALID_PERMISSION_STATUSES.has(cameraPermission) ||
            VALID_PERMISSION_STATUSES.has(microphonePermission) ||
            VALID_SCREEN_SHARE_PERMISSIONS.has(screenSharePermission)
        ) {
            const permPatch = { candidate_id: candidateId, exam_id: updated.exam_id, updated_at: nowIso };
            if (VALID_PERMISSION_STATUSES.has(cameraPermission)) permPatch.camera_permission = cameraPermission;
            if (VALID_PERMISSION_STATUSES.has(microphonePermission)) permPatch.microphone_permission = microphonePermission;
            if (VALID_SCREEN_SHARE_PERMISSIONS.has(screenSharePermission)) permPatch.screen_share_permission = screenSharePermission;
            await supabase.from("live_proctoring_permissions").upsert(permPatch, { onConflict: "candidate_id,exam_id" });
        }

        if (connectionStatus && connectionStatus !== sessionRow.connection_status) {
            const mapped = connectionStatus === "CONNECTED" && (sessionRow.connection_status === "RECONNECTING" || sessionRow.connection_status === "DISCONNECTED")
                ? "VIDEO_RECONNECTED"
                : connectionStatus === "DISCONNECTED" || connectionStatus === "FAILED"
                    ? "VIDEO_DISCONNECTED"
                    : connectionStatus === "CONNECTED"
                        ? "VIDEO_CONNECTED"
                        : null;
            if (mapped) {
                await recordLiveEvent({
                    examId: updated.exam_id,
                    candidateId,
                    examSessionId: updated.exam_session_id,
                    liveSessionId: updated.id,
                    eventType: mapped,
                    actorRole: "STUDENT",
                    actorId: candidateId,
                    details: { connectionStatus },
                    dedupeKey: typeof dedupeKey === "string" && dedupeKey ? `conn:${dedupeKey}` : null
                });
            }
        }

        if (cameraStatus && cameraStatus !== sessionRow.camera_status && ["ACTIVE", "DISABLED", "DENIED", "ERROR"].includes(cameraStatus)) {
            await recordLiveEvent({
                examId: updated.exam_id,
                candidateId,
                examSessionId: updated.exam_session_id,
                liveSessionId: updated.id,
                eventType: cameraStatus === "ACTIVE" ? "CAMERA_ENABLED" : "CAMERA_DISABLED",
                actorRole: "STUDENT",
                actorId: candidateId,
                details: { cameraStatus },
                dedupeKey: typeof dedupeKey === "string" && dedupeKey ? `cam:${dedupeKey}` : null
            });
        }

        if (microphoneStatus && VALID_MICROPHONE_STATUSES.has(microphoneStatus) && microphoneStatus !== sessionRow.microphone_status) {
            await recordLiveEvent({
                examId: updated.exam_id,
                candidateId,
                examSessionId: updated.exam_session_id,
                liveSessionId: updated.id,
                eventType: "MICROPHONE_STATUS_CHANGED",
                actorRole: "STUDENT",
                actorId: candidateId,
                details: { microphoneStatus, previousStatus: sessionRow.microphone_status || "UNKNOWN" },
                dedupeKey: typeof dedupeKey === "string" && dedupeKey ? `mic:${dedupeKey}` : null
            });
        }

        let finalSession = updated;
        let screenShareSession = null;
        if (VALID_SCREEN_SHARE_STATUSES.has(screenShareStatus)) {
            const shareRes = await applyScreenShareState({
                sessionRow: updated,
                nextStatus: screenShareStatus,
                permissionStatus: VALID_SCREEN_SHARE_PERMISSIONS.has(screenSharePermission) ? screenSharePermission : null,
                stopReason,
                monitoringPlatform,
                capabilities,
                deviceInfo,
                browserInfo,
                dedupeKey,
                actorRole: "STUDENT",
                actorId: candidateId
            });
            finalSession = shareRes.session || updated;
            screenShareSession = shareRes.screenShareSession || null;
        }

        const statusSyncSeq = nextSyncSeq();
        if (cameraStatus && cameraStatus !== sessionRow.camera_status) {
            emitAdminInvigilationEvent(finalSession.exam_id, "invigilation:camera-updated", {
                syncSeq: statusSyncSeq,
                candidateId,
                liveSessionId: finalSession.id,
                cameraStatus: finalSession.camera_status,
                timestamp: nowIso
            });
        }
        if (connectionQuality && connectionQuality !== sessionRow.connection_quality) {
            emitAdminInvigilationEvent(finalSession.exam_id, "invigilation:connection-quality-updated", {
                syncSeq: statusSyncSeq,
                candidateId,
                liveSessionId: finalSession.id,
                connectionQuality: finalSession.connection_quality,
                timestamp: nowIso
            });
        }
        if (
            connectionStatus === "CONNECTED" &&
            ["RECONNECTING", "DISCONNECTED", "FAILED"].includes(sessionRow.connection_status)
        ) {
            emitAdminInvigilationEvent(finalSession.exam_id, "invigilation:media-reconnected", {
                syncSeq: statusSyncSeq,
                candidateId,
                liveSessionId: finalSession.id,
                connectionStatus: "CONNECTED",
                cameraStatus: finalSession.camera_status,
                publishedTracks: buildPublicPublishedTracks(finalSession).tracks,
                timestamp: nowIso
            });
        }
        if (
            (connectionStatus && connectionStatus !== sessionRow.connection_status) ||
            (cameraStatus && cameraStatus !== sessionRow.camera_status) ||
            (microphoneStatus && microphoneStatus !== sessionRow.microphone_status) ||
            (connectionQuality && connectionQuality !== sessionRow.connection_quality) ||
            VALID_SCREEN_SHARE_STATUSES.has(screenShareStatus)
        ) {
            emitAdminInvigilationEvent(finalSession.exam_id, "invigilation:student-status-updated", {
                syncSeq: statusSyncSeq,
                candidateId,
                liveSessionId: finalSession.id,
                connectionStatus: finalSession.connection_status,
                cameraStatus: finalSession.camera_status,
                microphoneStatus: finalSession.microphone_status || "UNKNOWN",
                screenShareStatus: finalSession.screen_share_status || "INACTIVE",
                connectionQuality: finalSession.connection_quality || "UNKNOWN",
                lastHeartbeatAt: nowIso,
                timestamp: nowIso
            });
        }

        return res.json({ success: true, session: finalSession, screenShareSession });
    } catch (error) {
        console.error("[liveInvigilation.updateStudentSessionStatus] error:", error);
        return res.status(500).json({ success: false, message: "Unable to update live session status" });
    }
};

const leaveStudentSession = async (req, res) => {
    try {
        const { candidateId } = req.student;
        const { liveSessionId, dedupeKey } = req.body || {};

        let query = supabase.from("live_proctoring_sessions").select("*").eq("candidate_id", candidateId);
        if (liveSessionId) {
            if (!isUuid(liveSessionId)) return res.status(400).json({ success: false, message: "Invalid liveSessionId" });
            query = query.eq("id", liveSessionId);
        } else {
            query = query.order("updated_at", { ascending: false }).limit(1);
        }
        const { data: sessionRow, error } = await query.maybeSingle();
        if (error) throw error;
        if (!sessionRow) return res.json({ success: true, left: false });

        const nowIso = new Date().toISOString();
        const prevSfu = normalizeSfuState(sessionRow.browser_info?.sfu);
        if (prevSfu.studentSessionId) {
            cloudflareRealtime.closeSessionTracks({ sessionId: prevSfu.studentSessionId, force: true }).catch(() => { });
        }
        const closedTracks = {};
        for (const [k, v] of Object.entries(prevSfu.tracks || {})) {
            closedTracks[k] = { ...v, active: false, closedAt: nowIso };
        }
        const closedSfu = { ...prevSfu, tracks: closedTracks, updatedAt: nowIso };
        const mergedBrowser = buildMergedBrowserInfo(sessionRow.browser_info, null, closedSfu);

        const { data: updated, error: updErr } = await supabase
            .from("live_proctoring_sessions")
            .update({
                connection_status: "DISCONNECTED",
                ended_at: nowIso,
                ...(mergedBrowser ? { browser_info: mergedBrowser } : {}),
                updated_at: nowIso
            })
            .eq("id", sessionRow.id)
            .select("*")
            .single();
        if (updErr) throw updErr;

        const leaveSyncSeq = nextSyncSeq();
        emitToExamAdmins(updated.exam_id, "proctoring:sfu_track_update", {
            candidateId,
            liveSessionId: updated.id,
            examId: updated.exam_id,
            connectionStatus: "DISCONNECTED",
            tracks: {},
            syncSeq: leaveSyncSeq,
            timestamp: nowIso
        });
        emitAdminInvigilationEvent(updated.exam_id, "invigilation:student-left", {
            syncSeq: leaveSyncSeq,
            candidateId,
            liveSessionId: updated.id,
            connectionStatus: "DISCONNECTED",
            endedAt: nowIso,
            tracks: {},
            timestamp: nowIso
        });

        let finalUpdated = updated;
        if (["ACTIVE", "INTERRUPTED"].includes(sessionRow.screen_share_status)) {
            const shareClosed = await applyScreenShareState({
                sessionRow: updated,
                nextStatus: "STOPPED",
                stopReason: "session_ended",
                dedupeKey: typeof dedupeKey === "string" && dedupeKey ? `leave_ss:${dedupeKey}` : null,
                actorRole: "STUDENT",
                actorId: candidateId
            });
            if (shareClosed?.session) finalUpdated = shareClosed.session;
        }

        await recordLiveEvent({
            examId: finalUpdated.exam_id,
            candidateId,
            examSessionId: finalUpdated.exam_session_id,
            liveSessionId: finalUpdated.id,
            eventType: "VIDEO_DISCONNECTED",
            actorRole: "STUDENT",
            actorId: candidateId,
            details: { reason: "client_leave" },
            dedupeKey: typeof dedupeKey === "string" && dedupeKey ? `leave:${dedupeKey}` : null
        });

        return res.json({ success: true, left: true, session: finalUpdated });
    } catch (error) {
        console.error("[liveInvigilation.leaveStudentSession] error:", error);
        return res.status(500).json({ success: false, message: "Unable to end live session" });
    }
};

const getStudentInbox = async (req, res) => {
    try {
        const { candidateId, studentClass } = req.student;
        await expireStaleRequestedCalls(candidateId);

        const target = await resolveStudentTargetExam(candidateId, studentClass);
        if (!target.exam) {
            return res.json({ success: true, conversationExists: false, conversationId: null, messages: [], activeCall: null });
        }

        const { data: messages, error: msgErr } = await supabase
            .from("live_proctoring_messages")
            .select("id, conversation_id, exam_id, candidate_id, admin_id, sender_role, message_text, delivery_status, created_at, delivered_at, read_at")
            .eq("exam_id", target.exam.id)
            .eq("candidate_id", candidateId)
            .order("created_at", { ascending: true });
        if (msgErr) throw msgErr;

        const pendingDeliveryIds = (messages || [])
            .filter((m) => m.sender_role === "ADMIN" && m.delivery_status === "SENT")
            .map((m) => m.id);
        const nowIso = new Date().toISOString();
        if (pendingDeliveryIds.length) {
            await supabase
                .from("live_proctoring_messages")
                .update({ delivery_status: "DELIVERED", delivered_at: nowIso })
                .in("id", pendingDeliveryIds);
        }

        const { data: activeCall, error: callErr } = await supabase
            .from("live_proctoring_calls")
            .select("id, exam_id, admin_id, call_status, requested_at, accepted_at")
            .eq("candidate_id", candidateId)
            .in("call_status", ["REQUESTED", "ACCEPTED", "ACTIVE"])
            .order("requested_at", { ascending: false })
            .limit(1)
            .maybeSingle();
        if (callErr) throw callErr;

        const adminMsg = (messages || []).find((m) => m.sender_role === "ADMIN");
        return res.json({
            success: true,
            examId: target.exam.id,
            conversationExists: Boolean(adminMsg),
            conversationId: adminMsg?.conversation_id || null,
            messages: (messages || []).map((m) =>
                pendingDeliveryIds.includes(m.id) ? { ...m, delivery_status: "DELIVERED", delivered_at: nowIso } : m
            ),
            activeCall: activeCall || null
        });
    } catch (error) {
        console.error("[liveInvigilation.getStudentInbox] error:", error);
        return res.status(500).json({ success: false, message: "Unable to load messages and notifications" });
    }
};

const replyToAdminMessage = async (req, res) => {
    try {
        const { candidateId, studentClass } = req.student;
        const { messageText, clientMessageId } = req.body || {};

        if (!isNonEmptyString(messageText) || messageText.trim().length > 1000) {
            return res.status(400).json({ success: false, message: "Message must be between 1 and 1000 characters" });
        }
        if (clientMessageId !== undefined && !isUuid(clientMessageId)) {
            return res.status(400).json({ success: false, message: "Invalid clientMessageId" });
        }

        const target = await resolveStudentTargetExam(candidateId, studentClass);
        if (!target.exam) {
            return res.status(404).json({ success: false, message: "No active examination found" });
        }

        // Strict rule: students can ONLY reply inside an admin-initiated conversation.
        const { data: existingAdminMsg, error: checkErr } = await supabase
            .from("live_proctoring_messages")
            .select("id, conversation_id, admin_id")
            .eq("exam_id", target.exam.id)
            .eq("candidate_id", candidateId)
            .eq("sender_role", "ADMIN")
            .order("created_at", { ascending: true })
            .limit(1)
            .maybeSingle();
        if (checkErr) throw checkErr;

        if (!existingAdminMsg) {
            return res.status(403).json({
                success: false,
                code: "ADMIN_INITIATION_REQUIRED",
                message: "Only an administrator can initiate a conversation."
            });
        }

        const { data: inserted, error: insErr } = await supabase
            .from("live_proctoring_messages")
            .insert({
                conversation_id: existingAdminMsg.conversation_id,
                exam_id: target.exam.id,
                candidate_id: candidateId,
                admin_id: existingAdminMsg.admin_id,
                sender_role: "STUDENT",
                message_text: messageText.trim(),
                delivery_status: "SENT",
                client_message_id: clientMessageId || null
            })
            .select("*")
            .single();

        if (insErr?.code === "23505" && clientMessageId) {
            const { data: existing } = await supabase
                .from("live_proctoring_messages")
                .select("*")
                .eq("candidate_id", candidateId)
                .eq("client_message_id", clientMessageId)
                .maybeSingle();
            if (existing) return res.json({ success: true, duplicate: true, message: existing });
        }
        if (insErr) throw insErr;

        await recordLiveEvent({
            examId: target.exam.id,
            candidateId,
            examSessionId: target.examSession?.id || null,
            eventType: "STUDENT_REPLIED",
            actorRole: "STUDENT",
            actorId: candidateId,
            details: { messageId: inserted.id, conversationId: existingAdminMsg.conversation_id }
        });

        return res.status(201).json({ success: true, message: inserted });
    } catch (error) {
        console.error("[liveInvigilation.replyToAdminMessage] error:", error);
        return res.status(500).json({ success: false, message: "Unable to send reply" });
    }
};

const acceptAudioCall = async (req, res) => {
    try {
        if (!ensureCloudflareConfigured(res)) return;
        const { callId } = req.params;
        const { candidateId } = req.student;

        const { data: call, error } = await supabase
            .from("live_proctoring_calls")
            .select("*")
            .eq("id", callId)
            .maybeSingle();
        if (error) throw error;
        if (!call) return res.status(404).json({ success: false, message: "Audio call request not found" });
        if (call.candidate_id !== candidateId) return res.status(403).json({ success: false, message: "Forbidden" });
        if (!["REQUESTED", "ACCEPTED", "ACTIVE"].includes(call.call_status)) {
            return res.status(409).json({ success: false, message: `Call is already ${call.call_status.toLowerCase()}` });
        }

        const nowIso = new Date().toISOString();
        const { data: updated, error: updErr } = await supabase
            .from("live_proctoring_calls")
            .update({
                call_status: "ACTIVE",
                accepted_at: call.accepted_at || nowIso
            })
            .eq("id", call.id)
            .select("*")
            .single();
        if (updErr) throw updErr;

        await supabase.from("live_proctoring_permissions").upsert({
            candidate_id: candidateId,
            exam_id: call.exam_id,
            microphone_permission: "GRANTED",
            updated_at: nowIso
        }, { onConflict: "candidate_id,exam_id" });

        const { data: sessRow } = await supabase
            .from("live_proctoring_sessions")
            .select("*")
            .eq("candidate_id", candidateId)
            .eq("exam_id", call.exam_id)
            .maybeSingle();

        const prevSfu = normalizeSfuState(sessRow?.browser_info?.sfu);
        const existingCallMeta = prevSfu.audioCalls?.[call.id] || {};
        let studentAudioSessionId = existingCallMeta.studentSessionId || null;
        if (!studentAudioSessionId) {
            const cfAudio = await cloudflareRealtime.createSession({ correlationId: `call-stu:${call.id}` });
            studentAudioSessionId = cfAudio?.sessionId;
        }
        if (!studentAudioSessionId) {
            throw new Error("Cloudflare SFU did not return a student audio sessionId");
        }
        const studentTrackName = existingCallMeta.studentTrackName || `student-call-${call.id.slice(0, 8)}`;

        if (sessRow) {
            await applySerializedSessionPatch({
                sessionId: sessRow.id,
                buildPatch: (latestRow) => {
                    const latestSfu = normalizeSfuState(latestRow.browser_info?.sfu);
                    const latestCallMeta = latestSfu.audioCalls?.[call.id] || existingCallMeta || {};
                    const nextSfu = {
                        ...latestSfu,
                        audioCalls: {
                            ...(latestSfu.audioCalls || {}),
                            [call.id]: {
                                ...latestCallMeta,
                                callId: call.id,
                                studentSessionId: studentAudioSessionId,
                                studentTrackName,
                                status: "ACTIVE",
                                updatedAt: nowIso
                            }
                        },
                        updatedAt: nowIso
                    };
                    return {
                        mic_permission_status: "GRANTED",
                        browser_info: buildMergedBrowserInfo(latestRow.browser_info, null, nextSfu),
                        updated_at: nowIso
                    };
                }
            });
        }

        const iceServers = await cloudflareRealtime.getIceServersConfig({ customIdentifier: `call-stu-${candidateId.slice(0, 8)}` });

        if (call.call_status === "REQUESTED") {
            await recordLiveEvent({
                examId: call.exam_id,
                candidateId,
                examSessionId: call.exam_session_id,
                eventType: "AUDIO_ACCEPTED",
                actorRole: "STUDENT",
                actorId: candidateId,
                details: { callId: call.id, sfuProvider: "cloudflare-realtime" }
            });
        }

        emitToExamAdmins(call.exam_id, "proctoring:audio_call_accepted", {
            callId: call.id,
            examId: call.exam_id,
            candidateId,
            studentTrackName,
            timestamp: nowIso
        });

        return res.json({
            success: true,
            call: updated,
            audio: {
                sfuProvider: "cloudflare-realtime",
                sessionId: studentAudioSessionId,
                trackName: studentTrackName,
                callId: call.id,
                roomName: call.audio_room_name,
                identity: `student:${candidateId}`,
                adminTrackReady: Boolean(existingCallMeta.adminSessionId && existingCallMeta.adminTrackPublished),
                iceServers
            }
        });
    } catch (error) {
        if (error.code === "CLOUDFLARE_NOT_CONFIGURED") {
            return res.status(503).json({ success: false, code: error.code, message: error.message });
        }
        console.error("[liveInvigilation.acceptAudioCall] error:", error);
        return res.status(500).json({ success: false, message: "Unable to accept audio call" });
    }
};

const declineAudioCall = async (req, res) => {
    try {
        const { callId } = req.params;
        const { candidateId } = req.student;
        const { microphonePermission } = req.body || {};

        const { data: call, error } = await supabase
            .from("live_proctoring_calls")
            .select("*")
            .eq("id", callId)
            .maybeSingle();
        if (error) throw error;
        if (!call) return res.status(404).json({ success: false, message: "Audio call request not found" });
        if (call.candidate_id !== candidateId) return res.status(403).json({ success: false, message: "Forbidden" });
        if (call.call_status !== "REQUESTED") {
            return res.status(409).json({ success: false, message: `Call is already ${call.call_status.toLowerCase()}` });
        }

        const nowIso = new Date().toISOString();
        const { data: updated, error: updErr } = await supabase
            .from("live_proctoring_calls")
            .update({
                call_status: "DECLINED",
                ended_at: nowIso,
                ended_by: "STUDENT"
            })
            .eq("id", call.id)
            .select("*")
            .single();
        if (updErr) throw updErr;

        if (VALID_PERMISSION_STATUSES.has(microphonePermission)) {
            await supabase.from("live_proctoring_permissions").upsert({
                candidate_id: candidateId,
                exam_id: call.exam_id,
                microphone_permission: microphonePermission,
                updated_at: nowIso
            }, { onConflict: "candidate_id,exam_id" });
        }

        await recordLiveEvent({
            examId: call.exam_id,
            candidateId,
            examSessionId: call.exam_session_id,
            eventType: "AUDIO_DECLINED",
            actorRole: "STUDENT",
            actorId: candidateId,
            details: { callId: call.id, microphonePermission: microphonePermission || null }
        });

        return res.json({ success: true, call: updated });
    } catch (error) {
        console.error("[liveInvigilation.declineAudioCall] error:", error);
        return res.status(500).json({ success: false, message: "Unable to decline audio call" });
    }
};

const endAudioCall = async (req, res) => {
    try {
        const { callId } = req.params;
        const isAdmin = Boolean(req.admin?.id);

        if (!isAdmin) {
            return res.status(403).json({
                success: false,
                code: "ADMIN_ONLY_CALL_END",
                message: "Only the exam invigilator can end an active audio call."
            });
        }

        const { data: call, error } = await supabase
            .from("live_proctoring_calls")
            .select("*")
            .eq("id", callId)
            .maybeSingle();
        if (error) throw error;
        if (!call) return res.status(404).json({ success: false, message: "Audio call not found" });

        if (["ENDED", "DECLINED", "MISSED", "CANCELLED"].includes(call.call_status)) {
            return res.json({ success: true, call });
        }

        const nowMs = Date.now();
        const nowIso = new Date(nowMs).toISOString();
        const durationSeconds = call.accepted_at
            ? Math.max(0, Math.round((nowMs - new Date(call.accepted_at).getTime()) / 1000))
            : 0;
        const nextStatus = call.call_status === "REQUESTED" && isAdmin ? "CANCELLED" : "ENDED";

        const { data: updated, error: updErr } = await supabase
            .from("live_proctoring_calls")
            .update({
                call_status: nextStatus,
                ended_at: nowIso,
                ended_by: isAdmin ? "ADMIN" : "STUDENT",
                duration_seconds: durationSeconds
            })
            .eq("id", call.id)
            .select("*")
            .single();
        if (updErr) throw updErr;

        // Close Cloudflare SFU sessions associated with this call gracefully
        const { data: sessRow } = await supabase
            .from("live_proctoring_sessions")
            .select("*")
            .eq("candidate_id", call.candidate_id)
            .eq("exam_id", call.exam_id)
            .maybeSingle();
        if (sessRow) {
            const sfu = normalizeSfuState(sessRow.browser_info?.sfu);
            const callMeta = sfu.audioCalls?.[call.id];
            if (callMeta?.studentSessionId) {
                cloudflareRealtime.closeSessionTracks({ sessionId: callMeta.studentSessionId, force: true }).catch(() => { });
            }
            if (callMeta?.adminSessionId) {
                cloudflareRealtime.closeSessionTracks({ sessionId: callMeta.adminSessionId, force: true }).catch(() => { });
            }
            if (callMeta) {
                const nextSfu = {
                    ...sfu,
                    audioCalls: {
                        ...(sfu.audioCalls || {}),
                        [call.id]: { ...callMeta, status: nextStatus, endedAt: nowIso }
                    },
                    updatedAt: nowIso
                };
                await supabase
                    .from("live_proctoring_sessions")
                    .update({ browser_info: buildMergedBrowserInfo(sessRow.browser_info, null, nextSfu), updated_at: nowIso })
                    .eq("id", sessRow.id);
            }
        }

        emitToStudent(call.candidate_id, "proctoring:audio_call_ended", {
            callId: call.id,
            status: nextStatus,
            endedBy: isAdmin ? "ADMIN" : "STUDENT",
            timestamp: nowIso
        });
        emitToExamAdmins(call.exam_id, "proctoring:audio_call_ended", {
            callId: call.id,
            candidateId: call.candidate_id,
            status: nextStatus,
            endedBy: isAdmin ? "ADMIN" : "STUDENT",
            timestamp: nowIso
        });

        await recordLiveEvent({
            examId: call.exam_id,
            candidateId: call.candidate_id,
            examSessionId: call.exam_session_id,
            eventType: "AUDIO_ENDED",
            actorRole: isAdmin ? "ADMIN" : "STUDENT",
            actorId: isAdmin ? req.admin.id : req.student.candidateId,
            details: { callId: call.id, durationSeconds, status: nextStatus }
        });

        if (isAdmin) {
            await recordLiveAdminAction({
                adminId: req.admin.id,
                candidateId: call.candidate_id,
                examId: call.exam_id,
                actionType: "END_AUDIO_CALL",
                metadata: { callId: call.id, durationSeconds }
            });
        }

        return res.json({ success: true, call: updated });
    } catch (error) {
        console.error("[liveInvigilation.endAudioCall] error:", error);
        return res.status(500).json({ success: false, message: "Unable to end audio call" });
    }
};

// =====================================================
// ADMIN ENDPOINTS
// =====================================================

const listInvigilationExams = async (_req, res) => {
    try {
        let { data: exams, error } = await supabase
            .from("exams")
            .select("id, exam_code, exam_name, status, exam_date, exam_start_at, duration_minutes, created_at")
            .order("created_at", { ascending: false });
        if (error?.code === "42703") {
            const fb = await supabase
                .from("exams")
                .select("id, exam_code, exam_name, status, created_at")
                .order("created_at", { ascending: false });
            if (fb.error) throw fb.error;
            exams = (fb.data || []).map((e) => ({ ...e, exam_date: null, exam_start_at: null, duration_minutes: null }));
        } else if (error) {
            throw error;
        }

        const { data: classes, error: clsErr } = await supabase
            .from("classes")
            .select("id, exam_id, class_name, display_order")
            .order("display_order", { ascending: true });
        if (clsErr) throw clsErr;

        const classesByExam = new Map();
        for (const cls of classes || []) {
            if (!classesByExam.has(cls.exam_id)) classesByExam.set(cls.exam_id, []);
            classesByExam.get(cls.exam_id).push(cls);
        }

        const activeExam = (exams || []).find((e) => e.status === "ACTIVE") || (exams || [])[0] || null;
        return res.json({
            success: true,
            activeExamId: activeExam?.id || null,
            exams: (exams || []).map((exam) => ({
                ...exam,
                examCode: exam.exam_code,
                examName: exam.exam_name,
                slot: deriveSlotForExam(exam),
                classes: (classesByExam.get(exam.id) || []).map((c) => ({
                    ...c,
                    className: c.class_name,
                    classKey: String(normalizeClassName(c.class_name) ?? c.class_name)
                }))
            }))
        });
    } catch (error) {
        console.error("[liveInvigilation.listInvigilationExams] error:", error);
        return res.status(500).json({ success: false, message: "Unable to load exams" });
    }
};

function matchesClassFilter(studentClass, filterClass) {
    if (!filterClass || filterClass === "all") return true;
    const normFilter = normalizeClassName(filterClass);
    const normStudent = normalizeClassName(studentClass);
    if (normFilter !== null && normStudent !== null) return normFilter === normStudent;
    return String(studentClass || "").trim().toLowerCase() === String(filterClass).trim().toLowerCase();
}

function isLiveHeartbeatFresh(liveSession) {
    if (!liveSession?.last_heartbeat_at) return false;
    return Date.now() - new Date(liveSession.last_heartbeat_at).getTime() <= STALE_HEARTBEAT_MS;
}

async function buildStudentRoster({ exam, classFilter, slotFilter, connectionFilter, screenShareFilter = "all", riskFilter = "all", platformFilter = "all", search }) {
    const examSlot = deriveSlotForExam(exam);

    const [
        { data: candidates, error: candErr },
        { data: examSessions, error: sessErr },
        { data: liveSessions, error: liveErr },
        { data: rooms, error: roomErr },
        { data: presenceRows, error: presErr },
        { data: activeCalls, error: callErr },
        { data: permissionRows, error: permErr }
    ] = await Promise.all([
        supabase.from("exam_candidates").select("id, registration_id, full_name, student_class, hall_ticket_number, created_at"),
        supabase.from("exam_sessions").select("*").eq("exam_id", exam.id),
        supabase.from("live_proctoring_sessions").select("*").eq("exam_id", exam.id),
        supabase.from("live_proctoring_rooms").select("*").eq("exam_id", exam.id),
        supabase.from("student_presence").select("candidate_id, stage, updated_at"),
        supabase.from("live_proctoring_calls").select("id, candidate_id, call_status, requested_at, accepted_at").eq("exam_id", exam.id).in("call_status", ["REQUESTED", "ACCEPTED", "ACTIVE"]),
        supabase.from("live_proctoring_permissions").select("candidate_id, screen_share_permission, camera_permission, microphone_permission").eq("exam_id", exam.id)
    ]);

    for (const err of [candErr, sessErr, liveErr, roomErr, presErr, callErr, permErr]) {
        if (err) throw err;
    }

    const openRiskAlertsBySession = new Map();
    try {
        const { data: openAlerts } = await supabase
            .from("proctoring_alerts")
            .select("exam_session_id")
            .eq("exam_id", exam.id)
            .eq("status", "OPEN");
        for (const al of openAlerts || []) {
            if (al.exam_session_id) {
                openRiskAlertsBySession.set(al.exam_session_id, (openRiskAlertsBySession.get(al.exam_session_id) || 0) + 1);
            }
        }
    } catch {
        // Optional table before migration 026
    }

    const sessionByCandidate = new Map((examSessions || []).map((s) => [s.candidate_id, s]));
    const liveByCandidate = new Map((liveSessions || []).map((l) => [l.candidate_id, l]));
    const roomById = new Map((rooms || []).map((r) => [r.id, r]));
    const presenceByCandidate = new Map((presenceRows || []).map((p) => [p.candidate_id, p]));
    const callByCandidate = new Map((activeCalls || []).map((c) => [c.candidate_id, c]));
    const permByCandidate = new Map((permissionRows || []).map((p) => [p.candidate_id, p]));

    const sessionIds = (examSessions || []).map((s) => s.id);
    const alertCountBySession = new Map();
    if (sessionIds.length) {
        const unreviewedEvents = await selectInBatches(sessionIds, (batch) =>
            supabase
                .from("exam_events")
                .select("session_id, event_type, is_violation")
                .in("session_id", batch)
                .eq("reviewed", false)
        );
        for (const ev of unreviewedEvents) {
            const isViolation = ev.is_violation ?? !["NETWORK_DISCONNECT", "NETWORK_RECONNECT"].includes(ev.event_type);
            if (!isViolation) continue;
            alertCountBySession.set(ev.session_id, (alertCountBySession.get(ev.session_id) || 0) + 1);
        }
    }

    const term = sanitizeSearchTerm(search).toLowerCase();
    const roster = [];

    for (const candidate of candidates || []) {
        const examSession = sessionByCandidate.get(candidate.id) || null;
        const liveSession = liveByCandidate.get(candidate.id) || null;
        const presence = presenceByCandidate.get(candidate.id) || null;

        // For an INACTIVE exam, only include students who actually participated in it.
        if (exam.status !== "ACTIVE" && !examSession && !liveSession) continue;
        if (!matchesClassFilter(candidate.student_class, classFilter)) continue;

        const room = liveSession?.room_id ? roomById.get(liveSession.room_id) || null : null;
        const slotKey = liveSession?.slot_key || room?.slot_key || examSlot.slotKey;
        const slotLabel = liveSession?.slot_label || room?.slot_label || examSlot.slotLabel;
        if (slotFilter && slotFilter !== "all" && slotKey !== slotFilter) continue;

        const rawConnStatus = liveSession?.connection_status || "DISCONNECTED";
        const effectiveConnectionStatus = rawConnStatus === "CONNECTED" && !isLiveHeartbeatFresh(liveSession)
            ? "DISCONNECTED"
            : rawConnStatus;
        const cameraStatus = liveSession?.camera_status || "UNKNOWN";
        const permRow = permByCandidate.get(candidate.id) || null;
        const screenShareStatus = liveSession?.screen_share_status || "INACTIVE";
        const screenSharePermission = permRow?.screen_share_permission || (screenShareStatus === "UNAVAILABLE" ? "UNAVAILABLE" : "PROMPT");

        if (connectionFilter && connectionFilter !== "all") {
            if (connectionFilter === "CONNECTED" && effectiveConnectionStatus !== "CONNECTED") continue;
            if (connectionFilter === "DISCONNECTED" && effectiveConnectionStatus === "CONNECTED") continue;
            if (connectionFilter === "CAMERA_DISCONNECTED" && !["DISABLED", "DENIED", "ERROR", "UNKNOWN"].includes(cameraStatus)) continue;
        }

        if (screenShareFilter && screenShareFilter !== "all") {
            if (screenShareFilter === "UNAVAILABLE") {
                if (screenShareStatus !== "UNAVAILABLE" && screenSharePermission !== "UNAVAILABLE") continue;
            } else if (screenShareFilter === "INTERRUPTED_OR_STOPPED") {
                if (!["INTERRUPTED", "STOPPED", "DENIED", "ERROR"].includes(screenShareStatus)) continue;
            } else if (screenShareStatus !== screenShareFilter) {
                continue;
            }
        }

        if (term) {
            const hay = `${candidate.full_name || ""} ${candidate.registration_id || ""} ${candidate.hall_ticket_number || ""} ${candidate.student_class || ""}`.toLowerCase();
            if (!hay.includes(term)) continue;
        }

        const pendingAlerts = examSession ? (alertCountBySession.get(examSession.id) || 0) : 0;
        const openRiskAlerts = examSession ? (openRiskAlertsBySession.get(examSession.id) || 0) : 0;
        const riskScore = examSession?.risk_score || 0;
        const riskLevel = examSession?.risk_level || "LOW";

        if (riskFilter && riskFilter !== "all") {
            if (riskFilter === "SUSPICIOUS" && riskScore <= 0 && pendingAlerts === 0 && openRiskAlerts === 0) continue;
            if (riskFilter === "HIGH_RISK" && !["HIGH", "CRITICAL"].includes(riskLevel) && openRiskAlerts === 0) continue;
        }

        const activeCall = callByCandidate.get(candidate.id) || null;
        const monitoringPlatform = resolveMonitoringPlatform({
            explicitPlatform: liveSession?.monitoring_platform,
            deviceInfo: liveSession?.device_info,
            capabilities: liveSession?.browser_capabilities
        });
        const microphoneStatus = liveSession?.microphone_status || "UNKNOWN";
        const browserCapabilities = liveSession?.browser_capabilities || null;

        if (platformFilter && platformFilter !== "all" && monitoringPlatform !== platformFilter) {
            continue;
        }

        roster.push({
            candidateId: candidate.id,
            registrationId: candidate.registration_id,
            hallTicketNumber: candidate.hall_ticket_number || null,
            fullName: candidate.full_name || "Unknown",
            studentClass: candidate.student_class || null,
            slotKey,
            slotLabel,
            examId: exam.id,
            examName: exam.exam_name,
            examStatus: examSession?.status || (presence?.stage === "COMPLETED" ? "SUBMITTED" : "NOT_STARTED"),
            presenceStage: presence?.stage || null,
            examSessionId: examSession?.id || null,
            startedAt: examSession?.started_at || null,
            submittedAt: examSession?.submitted_at || null,
            pauseReason: examSession?.pause_reason || null,
            terminationReason: examSession?.termination_reason || null,
            riskScore,
            riskLevel,
            openRiskAlerts,
            warningCount: examSession?.proctoring_warning_count || 0,
            pendingAlerts,
            liveSessionId: liveSession?.id || null,
            roomName: room?.room_name || null,
            livekitIdentity: liveSession?.livekit_identity || `student:${candidate.id}`,
            sfuProvider: "cloudflare-realtime",
            sfuConnected: Boolean(liveSession?.browser_info?.sfu?.studentSessionId),
            publishedTracks: buildPublicPublishedTracks(liveSession).tracks,
            connectionStatus: effectiveConnectionStatus,
            cameraStatus,
            microphoneStatus,
            monitoringPlatform,
            browserCapabilities,
            screenShareStatus,
            screenSharePermission,
            screenShareStartedAt: liveSession?.screen_share_started_at || null,
            screenShareEndedAt: liveSession?.screen_share_ended_at || null,
            screenShareInterruptions: liveSession?.screen_share_interruptions || 0,
            connectionQuality: liveSession?.connection_quality || "UNKNOWN",
            deviceInfo: liveSession?.device_info || null,
            browserInfo: liveSession?.browser_info || null,
            micPermissionStatus: liveSession?.mic_permission_status || "PROMPT",
            lastHeartbeatAt: liveSession?.last_heartbeat_at || null,
            stateVersion: Math.max(
                Date.parse(liveSession?.updated_at || "") || 0,
                Date.parse(examSession?.updated_at || "") || 0
            ),
            activeCall
        });
    }

    const statusPriority = { CONNECTED: 0, RECONNECTING: 1, CONNECTING: 2, FAILED: 3, DISCONNECTED: 4 };
    roster.sort((a, b) => {
        const diff = (statusPriority[a.connectionStatus] ?? 9) - (statusPriority[b.connectionStatus] ?? 9);
        if (diff !== 0) return diff;
        return (b.pendingAlerts - a.pendingAlerts) || (a.fullName || "").localeCompare(b.fullName || "");
    });

    return roster;
}

const getDashboardStats = async (req, res) => {
    try {
        await expireStaleRequestedCalls();
        const exam = await resolveExamRecord(req.query.examId || null);
        if (!exam) {
            return res.json({
                success: true,
                exam: null,
                stats: {
                    totalEligible: 0,
                    videoConnected: 0,
                    cameraDisconnected: 0,
                    currentlyWriting: 0,
                    submitted: 0,
                    pendingActivityAlerts: 0,
                    activeAudioCalls: 0,
                    screenSharingActive: 0,
                    screenSharingUnavailable: 0,
                    screenShareInterrupted: 0
                }
            });
        }

        const classFilter = req.query.class ? String(req.query.class).trim() : "all";
        const slotFilter = req.query.slot ? String(req.query.slot).trim() : "all";

        const [{ data: regRows, error: regErr }, roster] = await Promise.all([
            registrationSupabase
                .from("registrations")
                .select("registration_id, student_class")
                .eq("payment_status", "SUCCESS"),
            buildStudentRoster({ exam, classFilter, slotFilter, connectionFilter: "all", search: "" })
        ]);
        if (regErr) throw regErr;

        const eligibleFiltered = (regRows || []).filter((r) => matchesClassFilter(r.student_class, classFilter));

        const stats = {
            totalEligible: eligibleFiltered.length,
            videoConnected: roster.filter((s) => s.connectionStatus === "CONNECTED").length,
            cameraDisconnected: roster.filter((s) => s.examStatus === "IN_PROGRESS" && (s.connectionStatus !== "CONNECTED" || ["DISABLED", "DENIED", "ERROR"].includes(s.cameraStatus))).length,
            currentlyWriting: roster.filter((s) => s.examStatus === "IN_PROGRESS").length,
            submitted: roster.filter((s) => s.examStatus === "SUBMITTED").length,
            pendingActivityAlerts: roster.filter((s) => s.pendingAlerts > 0).length,
            activeAudioCalls: roster.filter((s) => s.activeCall?.call_status === "ACTIVE").length,
            screenSharingActive: roster.filter((s) => s.screenShareStatus === "ACTIVE").length,
            screenSharingUnavailable: roster.filter((s) => s.screenShareStatus === "UNAVAILABLE" || s.screenSharePermission === "UNAVAILABLE").length,
            screenShareInterrupted: roster.filter((s) => ["INTERRUPTED", "DENIED", "ERROR"].includes(s.screenShareStatus) || s.screenShareInterruptions > 0).length,
            desktopStudents: roster.filter((s) => s.monitoringPlatform === "DESKTOP_WEB").length,
            mobileBrowserStudents: roster.filter((s) => s.monitoringPlatform === "MOBILE_BROWSER").length,
            androidAppStudents: roster.filter((s) => s.monitoringPlatform === "ANDROID_APP").length
        };

        return res.json({
            success: true,
            exam: {
                id: exam.id,
                examCode: exam.exam_code,
                examName: exam.exam_name,
                status: exam.status,
                slot: deriveSlotForExam(exam)
            },
            stats
        });
    } catch (error) {
        console.error("[liveInvigilation.getDashboardStats] error:", error);
        return res.status(500).json({ success: false, message: "Unable to load live invigilation stats" });
    }
};

const listStudents = async (req, res) => {
    try {
        await expireStaleRequestedCalls();
        const exam = await resolveExamRecord(req.query.examId || null);
        const { page, limit, offset } = parsePagination(req.query, 12, 48);
        if (!exam) {
            return res.json({ success: true, exam: null, page, limit, total: 0, students: [], rooms: [] });
        }

        const roster = await buildStudentRoster({
            exam,
            classFilter: req.query.class ? String(req.query.class).trim() : "all",
            slotFilter: req.query.slot ? String(req.query.slot).trim() : "all",
            connectionFilter: req.query.connectionStatus ? String(req.query.connectionStatus).trim() : "all",
            screenShareFilter: req.query.screenShareStatus ? String(req.query.screenShareStatus).trim() : "all",
            riskFilter: req.query.riskFilter ? String(req.query.riskFilter).trim() : "all",
            platformFilter: req.query.monitoringPlatform ? String(req.query.monitoringPlatform).trim() : "all",
            search: req.query.search ? String(req.query.search) : ""
        });

        const paged = roster.slice(offset, offset + limit);
        const rooms = Array.from(new Set(paged.map((s) => s.roomName).filter(Boolean)));

        return res.json({
            success: true,
            exam: { id: exam.id, examCode: exam.exam_code, examName: exam.exam_name, status: exam.status },
            page,
            limit,
            total: roster.length,
            syncSeq: nextSyncSeq(),
            serverTime: new Date().toISOString(),
            students: paged,
            rooms
        });
    } catch (error) {
        console.error("[liveInvigilation.listStudents] error:", error);
        return res.status(500).json({ success: false, message: "Unable to load live invigilation students" });
    }
};

const getStudentDetail = async (req, res) => {
    try {
        const { studentId } = req.params;
        await expireStaleRequestedCalls(studentId);

        const { data: candidate, error: candErr } = await supabase
            .from("exam_candidates")
            .select("id, registration_id, full_name, student_class, hall_ticket_number, last_verified_at, created_at")
            .eq("id", studentId)
            .maybeSingle();
        if (candErr) throw candErr;
        if (!candidate) return res.status(404).json({ success: false, message: "Student not found" });

        const exam = await resolveExamRecord(req.query.examId || null);
        if (!exam) return res.status(404).json({ success: false, message: "Exam not found" });

        const [
            { data: examSession, error: sessErr },
            { data: liveSession, error: liveErr },
            { data: permissions, error: permErr },
            { data: presence, error: presErr },
            { data: activeCall, error: callErr }
        ] = await Promise.all([
            supabase.from("exam_sessions").select("*").eq("candidate_id", studentId).eq("exam_id", exam.id).maybeSingle(),
            supabase.from("live_proctoring_sessions").select("*").eq("candidate_id", studentId).eq("exam_id", exam.id).maybeSingle(),
            supabase.from("live_proctoring_permissions").select("*").eq("candidate_id", studentId).eq("exam_id", exam.id).maybeSingle(),
            supabase.from("student_presence").select("stage, updated_at").eq("candidate_id", studentId).maybeSingle(),
            supabase.from("live_proctoring_calls").select("*").eq("candidate_id", studentId).in("call_status", ["REQUESTED", "ACCEPTED", "ACTIVE"]).order("requested_at", { ascending: false }).limit(1).maybeSingle()
        ]);

        for (const err of [sessErr, liveErr, permErr, presErr, callErr]) {
            if (err) throw err;
        }

        let room = null;
        if (liveSession?.room_id) {
            const { data } = await supabase.from("live_proctoring_rooms").select("*").eq("id", liveSession.room_id).maybeSingle();
            room = data || null;
        }

        let recentAlerts = [];
        if (examSession?.id) {
            const { data: events } = await supabase
                .from("exam_events")
                .select("id, event_type, event_message, is_violation, reviewed, created_at")
                .eq("session_id", examSession.id)
                .order("created_at", { ascending: false })
                .limit(20);
            recentAlerts = events || [];
        }

        let screenShareHistory = [];
        try {
            const { data: shareRows, error: shareHistErr } = await supabase
                .from("proctoring_screen_share_sessions")
                .select("*")
                .eq("candidate_id", studentId)
                .eq("exam_id", exam.id)
                .order("started_at", { ascending: false })
                .limit(20);
            if (!shareHistErr) screenShareHistory = shareRows || [];
        } catch {
            // Optional table before migration 025 is applied
        }

        return res.json({
            success: true,
            student: {
                candidateId: candidate.id,
                registrationId: candidate.registration_id,
                hallTicketNumber: candidate.hall_ticket_number || null,
                fullName: candidate.full_name || "Unknown",
                studentClass: candidate.student_class || null,
                exam: { id: exam.id, examCode: exam.exam_code, examName: exam.exam_name, slot: deriveSlotForExam(exam) },
                examSession: examSession || null,
                liveSession: liveSession || null,
                room,
                permissions: permissions || null,
                presence: presence || null,
                activeCall: activeCall || null,
                recentAlerts,
                screenShareHistory
            }
        });
    } catch (error) {
        console.error("[liveInvigilation.getStudentDetail] error:", error);
        return res.status(500).json({ success: false, message: "Unable to load student details" });
    }
};

const getStudentEvents = async (req, res) => {
    try {
        const { studentId } = req.params;
        const { page, limit, offset } = parsePagination(req.query, 25, 100);
        const exam = await resolveExamRecord(req.query.examId || null);

        let query = supabase
            .from("live_proctoring_events")
            .select("*", { count: "exact" })
            .eq("candidate_id", studentId)
            .order("created_at", { ascending: false })
            .range(offset, offset + limit - 1);
        if (exam?.id) query = query.eq("exam_id", exam.id);

        const { data: liveEvents, error, count } = await query;
        if (error) throw error;

        return res.json({
            success: true,
            page,
            limit,
            total: count || 0,
            events: liveEvents || []
        });
    } catch (error) {
        console.error("[liveInvigilation.getStudentEvents] error:", error);
        return res.status(500).json({ success: false, message: "Unable to load student events" });
    }
};

async function ensureStudentLiveSessionForExam({ candidateId, exam }) {
    const { data: existing } = await supabase
        .from("live_proctoring_sessions")
        .select("*")
        .eq("candidate_id", candidateId)
        .eq("exam_id", exam.id)
        .maybeSingle();
    if (existing) return existing;

    const { data: cand } = await supabase
        .from("exam_candidates")
        .select("id, student_class")
        .eq("id", candidateId)
        .maybeSingle();
    const slotInfo = deriveSlotForExam(exam);
    const room = await allocateRoomForStudent({
        candidateId,
        exam,
        studentClass: cand?.student_class || "General"
    });
    const examSession = await getInProgressSession(candidateId);
    const nowIso = new Date().toISOString();
    const { data: created, error } = await supabase
        .from("live_proctoring_sessions")
        .upsert({
            candidate_id: candidateId,
            exam_id: exam.id,
            exam_session_id: examSession?.id || null,
            room_id: room.id,
            livekit_identity: `student:${candidateId}`,
            slot_key: slotInfo.slotKey,
            slot_label: slotInfo.slotLabel,
            connection_status: "DISCONNECTED",
            browser_info: { sfu: { provider: "cloudflare-realtime", studentSessionId: null, tracks: {}, audioCalls: {}, updatedAt: nowIso } },
            created_at: nowIso,
            updated_at: nowIso
        }, { onConflict: "candidate_id,exam_id" })
        .select("*")
        .single();
    if (error) throw error;
    return created;
}

const createAdminSfuSession = async (req, res) => {
    try {
        if (!assertInvigilatorRole(req, res)) return;
        if (!ensureCloudflareConfigured(res)) return;
        const { roomNames, studentId, examId } = req.body || {};
        const adminId = req.admin.id;

        if (studentId !== undefined && !isUuid(studentId)) {
            return res.status(400).json({ success: false, message: "Invalid studentId" });
        }
        if (examId !== undefined && !isUuid(examId)) {
            return res.status(400).json({ success: false, message: "Invalid examId" });
        }

        const exam = await resolveExamRecord(examId || null);
        if (!exam) return res.status(404).json({ success: false, message: "Exam not found" });

        let targetRooms = [];
        if (studentId) {
            const { data: liveSession, error } = await supabase
                .from("live_proctoring_sessions")
                .select("id, room_id, exam_session_id, browser_info")
                .eq("candidate_id", studentId)
                .eq("exam_id", exam.id)
                .maybeSingle();
            if (error) throw error;
            if (!liveSession?.room_id) {
                return res.status(404).json({ success: false, message: "Student is not currently connected to a live video session" });
            }
            const { data: room } = await supabase
                .from("live_proctoring_rooms")
                .select("*")
                .eq("id", liveSession.room_id)
                .maybeSingle();
            if (!room || room.exam_id !== exam.id) {
                return res.status(403).json({ success: false, message: "Forbidden: student session does not match exam" });
            }
            targetRooms = [room];

            await recordLiveEvent({
                examId: exam.id,
                candidateId: studentId,
                examSessionId: liveSession.exam_session_id,
                liveSessionId: liveSession.id,
                eventType: "ADMIN_VIEWED_STUDENT",
                actorRole: "ADMIN",
                actorId: adminId,
                details: { roomName: room.room_name, sfuProvider: "cloudflare-realtime" }
            });
            await recordLiveAdminAction({
                adminId,
                candidateId: studentId,
                examId: exam.id,
                actionType: "VIEW_INDIVIDUAL_STUDENT",
                metadata: { roomName: room.room_name, sfuProvider: "cloudflare-realtime" }
            });
        } else if (Array.isArray(roomNames) && roomNames.length > 0) {
            const uniqueNames = Array.from(new Set(roomNames.map((r) => String(r).trim()).filter(Boolean))).slice(0, 20);
            const { data: rooms, error } = await supabase
                .from("live_proctoring_rooms")
                .select("*")
                .in("room_name", uniqueNames);
            if (error) throw error;
            targetRooms = (rooms || []).filter((r) => r.exam_id === exam.id);
        }

        const cfSession = await cloudflareRealtime.createSession({
            correlationId: `admin:${exam.id}:${adminId}`
        });
        if (!cfSession?.sessionId) {
            throw new Error("Cloudflare SFU did not return an admin sessionId");
        }

        const nowIso = new Date().toISOString();
        adminSfuSessionStore.set(cfSession.sessionId, {
            sessionId: cfSession.sessionId,
            adminId,
            examId: exam.id,
            active: true,
            createdAt: nowIso,
            subscribedTracks: []
        });

        await recordLiveAdminAction({
            adminId,
            candidateId: studentId || null,
            examId: exam.id,
            actionType: "ADMIN_SFU_SESSION_CREATED",
            metadata: {
                adminSessionId: cfSession.sessionId,
                examId: exam.id,
                sfuProvider: "cloudflare-realtime",
                status: "ACTIVE"
            }
        });

        const iceServers = await cloudflareRealtime.getIceServersConfig({ customIdentifier: `adm-${adminId.slice(0, 8)}` });

        return res.json({
            success: true,
            sfuProvider: "cloudflare-realtime",
            sessionId: cfSession.sessionId,
            adminSessionId: cfSession.sessionId,
            examId: exam.id,
            iceServers,
            rooms: targetRooms.map((r) => ({ roomId: r.id, roomName: r.room_name, className: r.class_name, slotKey: r.slot_key }))
        });
    } catch (error) {
        if (error.code === "CLOUDFLARE_NOT_CONFIGURED") {
            return res.status(503).json({ success: false, code: error.code, message: error.message });
        }
        console.error("[liveInvigilation.createAdminSfuSession] error:", error);
        return res.status(500).json({ success: false, message: "Unable to initialize admin SFU monitoring session" });
    }
};

const issueAdminMonitorToken = createAdminSfuSession;

const sendAdminMessage = async (req, res) => {
    try {
        const { studentId, messageText, examId } = req.body || {};
        if (!isUuid(studentId)) return res.status(400).json({ success: false, message: "Valid studentId is required" });
        if (!isNonEmptyString(messageText) || messageText.trim().length > 1000) {
            return res.status(400).json({ success: false, message: "messageText must be between 1 and 1000 characters" });
        }

        const { data: candidate, error: candErr } = await supabase
            .from("exam_candidates")
            .select("id")
            .eq("id", studentId)
            .maybeSingle();
        if (candErr) throw candErr;
        if (!candidate) return res.status(404).json({ success: false, message: "Student not found" });

        const exam = await resolveExamRecord(examId || null);
        if (!exam) return res.status(404).json({ success: false, message: "No active exam found" });

        const { data: existing, error: existErr } = await supabase
            .from("live_proctoring_messages")
            .select("conversation_id")
            .eq("exam_id", exam.id)
            .eq("candidate_id", studentId)
            .order("created_at", { ascending: true })
            .limit(1)
            .maybeSingle();
        if (existErr) throw existErr;

        const conversationId = existing?.conversation_id || crypto.randomUUID();
        const { data: inserted, error: insErr } = await supabase
            .from("live_proctoring_messages")
            .insert({
                conversation_id: conversationId,
                exam_id: exam.id,
                candidate_id: studentId,
                admin_id: req.admin.id,
                sender_role: "ADMIN",
                message_text: messageText.trim(),
                delivery_status: "SENT"
            })
            .select("*")
            .single();
        if (insErr) throw insErr;

        await recordLiveEvent({
            examId: exam.id,
            candidateId: studentId,
            eventType: "ADMIN_SENT_MESSAGE",
            actorRole: "ADMIN",
            actorId: req.admin.id,
            details: { messageId: inserted.id, conversationId }
        });
        await recordLiveAdminAction({
            adminId: req.admin.id,
            candidateId: studentId,
            examId: exam.id,
            actionType: "SEND_MESSAGE",
            metadata: { messageId: inserted.id, conversationId }
        });

        return res.status(201).json({ success: true, message: inserted });
    } catch (error) {
        console.error("[liveInvigilation.sendAdminMessage] error:", error);
        return res.status(500).json({ success: false, message: "Unable to send message" });
    }
};

const getAdminMessages = async (req, res) => {
    try {
        const { studentId } = req.params;
        const exam = await resolveExamRecord(req.query.examId || null);
        if (!exam) return res.json({ success: true, messages: [] });

        const { data: messages, error } = await supabase
            .from("live_proctoring_messages")
            .select("*")
            .eq("exam_id", exam.id)
            .eq("candidate_id", studentId)
            .order("created_at", { ascending: true });
        if (error) throw error;

        const unreadIds = (messages || [])
            .filter((m) => m.sender_role === "STUDENT" && m.delivery_status !== "READ")
            .map((m) => m.id);
        const nowIso = new Date().toISOString();
        if (unreadIds.length) {
            await supabase
                .from("live_proctoring_messages")
                .update({ delivery_status: "READ", delivered_at: nowIso, read_at: nowIso })
                .in("id", unreadIds);
        }

        return res.json({
            success: true,
            examId: exam.id,
            conversationId: messages?.[0]?.conversation_id || null,
            messages: (messages || []).map((m) =>
                unreadIds.includes(m.id) ? { ...m, delivery_status: "READ", read_at: nowIso } : m
            )
        });
    } catch (error) {
        console.error("[liveInvigilation.getAdminMessages] error:", error);
        return res.status(500).json({ success: false, message: "Unable to load message history" });
    }
};

const requestAudioCall = async (req, res) => {
    try {
        if (!assertInvigilatorRole(req, res)) return;
        if (!ensureCloudflareConfigured(res)) return;
        const { studentId, examId, reason } = req.body || {};
        if (!isUuid(studentId)) return res.status(400).json({ success: false, message: "Valid studentId is required" });

        const { data: candidate, error: candErr } = await supabase
            .from("exam_candidates")
            .select("id, full_name, registration_id")
            .eq("id", studentId)
            .maybeSingle();
        if (candErr) throw candErr;
        if (!candidate) return res.status(404).json({ success: false, message: "Student not found" });

        const exam = await resolveExamRecord(examId || null);
        if (!exam) return res.status(404).json({ success: false, message: "Exam not found" });

        await expireStaleRequestedCalls(studentId);

        const { data: existingOpen, error: openErr } = await supabase
            .from("live_proctoring_calls")
            .select("id, call_status")
            .eq("candidate_id", studentId)
            .in("call_status", ["REQUESTED", "ACCEPTED", "ACTIVE"])
            .limit(1)
            .maybeSingle();
        if (openErr) throw openErr;
        if (existingOpen) {
            return res.status(409).json({
                success: false,
                code: "CALL_ALREADY_OPEN",
                message: "An audio call is already pending or active for this student."
            });
        }

        const { data: examSession } = await supabase
            .from("exam_sessions")
            .select("id")
            .eq("candidate_id", studentId)
            .eq("exam_id", exam.id)
            .maybeSingle();

        const callId = crypto.randomUUID();
        const audioRoomName = buildAudioRoomName(callId);

        const cfAdminAudio = await cloudflareRealtime.createSession({ correlationId: `call-adm:${callId}` });
        if (!cfAdminAudio?.sessionId) {
            throw new Error("Cloudflare SFU did not return an admin audio sessionId");
        }
        const adminTrackName = `admin-call-${callId.slice(0, 8)}`;

        const { data: call, error: insErr } = await supabase
            .from("live_proctoring_calls")
            .insert({
                id: callId,
                exam_id: exam.id,
                candidate_id: studentId,
                admin_id: req.admin.id,
                exam_session_id: examSession?.id || null,
                audio_room_name: audioRoomName,
                call_status: "REQUESTED"
            })
            .select("*")
            .single();
        if (insErr) throw insErr;

        const sessRow = await ensureStudentLiveSessionForExam({ candidateId: studentId, exam });
        const nowIso = new Date().toISOString();
        await applySerializedSessionPatch({
            sessionId: sessRow.id,
            buildPatch: (latestRow) => {
                const latestSfu = normalizeSfuState(latestRow.browser_info?.sfu);
                const nextSfu = {
                    ...latestSfu,
                    audioCalls: {
                        ...(latestSfu.audioCalls || {}),
                        [call.id]: {
                            ...(latestSfu.audioCalls?.[call.id] || {}),
                            callId: call.id,
                            adminId: req.admin.id,
                            adminSessionId: cfAdminAudio.sessionId,
                            adminTrackName,
                            adminTrackPublished: false,
                            studentSessionId: null,
                            studentTrackName: null,
                            studentTrackPublished: false,
                            status: "REQUESTED",
                            updatedAt: nowIso
                        }
                    },
                    updatedAt: nowIso
                };
                return {
                    browser_info: buildMergedBrowserInfo(latestRow.browser_info, null, nextSfu),
                    updated_at: nowIso
                };
            }
        });

        const iceServers = await cloudflareRealtime.getIceServersConfig({ customIdentifier: `call-adm-${req.admin.id.slice(0, 8)}` });

        await recordLiveEvent({
            examId: exam.id,
            candidateId: studentId,
            examSessionId: examSession?.id || null,
            eventType: "AUDIO_REQUESTED",
            actorRole: "ADMIN",
            actorId: req.admin.id,
            details: { callId: call.id, audioRoomName, sfuProvider: "cloudflare-realtime" }
        });
        await recordLiveAdminAction({
            adminId: req.admin.id,
            candidateId: studentId,
            examId: exam.id,
            actionType: "REQUEST_AUDIO_CALL",
            reason,
            metadata: { callId: call.id, sfuProvider: "cloudflare-realtime" }
        });

        emitToStudent(studentId, "proctoring:audio_call_requested", {
            call: {
                id: call.id,
                exam_id: call.exam_id,
                admin_id: call.admin_id,
                call_status: call.call_status,
                requested_at: call.requested_at
            },
            timestamp: nowIso
        });

        return res.status(201).json({
            success: true,
            call,
            audio: {
                sfuProvider: "cloudflare-realtime",
                sessionId: cfAdminAudio.sessionId,
                trackName: adminTrackName,
                callId: call.id,
                roomName: audioRoomName,
                identity: `admin:${req.admin.id}`,
                iceServers
            }
        });
    } catch (error) {
        if (error.code === "CLOUDFLARE_NOT_CONFIGURED") {
            return res.status(503).json({ success: false, code: error.code, message: error.message });
        }
        console.error("[liveInvigilation.requestAudioCall] error:", error);
        return res.status(500).json({ success: false, message: "Unable to request audio call" });
    }
};

const listCalls = async (req, res) => {
    try {
        const { page, limit, offset } = parsePagination(req.query, 20, 100);
        let query = supabase
            .from("live_proctoring_calls")
            .select("*", { count: "exact" })
            .order("requested_at", { ascending: false })
            .range(offset, offset + limit - 1);

        if (req.query.examId) {
            if (!isUuid(req.query.examId)) return res.status(400).json({ success: false, message: "Invalid examId" });
            query = query.eq("exam_id", req.query.examId);
        }
        if (req.query.studentId) {
            if (!isUuid(req.query.studentId)) return res.status(400).json({ success: false, message: "Invalid studentId" });
            query = query.eq("candidate_id", req.query.studentId);
        }
        if (req.query.status) {
            query = query.eq("call_status", String(req.query.status));
        }

        const { data: calls, error, count } = await query;
        if (error) throw error;

        return res.json({ success: true, page, limit, total: count || 0, calls: calls || [] });
    } catch (error) {
        console.error("[liveInvigilation.listCalls] error:", error);
        return res.status(500).json({ success: false, message: "Unable to load call history" });
    }
};

const getActivityHistory = async (req, res) => {
    try {
        const { page, limit, offset } = parsePagination(req.query, 25, 100);
        let actionsQuery = supabase
            .from("live_proctoring_admin_actions")
            .select("*", { count: "exact" })
            .order("created_at", { ascending: false })
            .range(offset, offset + limit - 1);

        if (req.query.examId) {
            if (!isUuid(req.query.examId)) return res.status(400).json({ success: false, message: "Invalid examId" });
            actionsQuery = actionsQuery.eq("exam_id", req.query.examId);
        }
        if (req.query.studentId) {
            if (!isUuid(req.query.studentId)) return res.status(400).json({ success: false, message: "Invalid studentId" });
            actionsQuery = actionsQuery.eq("candidate_id", req.query.studentId);
        }
        if (req.query.actionType) {
            actionsQuery = actionsQuery.eq("action_type", String(req.query.actionType));
        }

        const { data: actions, error, count } = await actionsQuery;
        if (error) throw error;

        const candidateIds = Array.from(new Set((actions || []).map((a) => a.candidate_id).filter(Boolean)));
        const adminIds = Array.from(new Set((actions || []).map((a) => a.admin_id).filter(Boolean)));

        const [candidates, admins] = await Promise.all([
            candidateIds.length
                ? selectInBatches(candidateIds, (b) => supabase.from("exam_candidates").select("id, full_name, registration_id, student_class").in("id", b))
                : [],
            adminIds.length
                ? selectInBatches(adminIds, (b) => supabase.from("admin_users").select("id, name, email").in("id", b))
                : []
        ]);

        const candidateMap = new Map(candidates.map((c) => [c.id, c]));
        const adminMap = new Map(admins.map((a) => [a.id, a]));

        return res.json({
            success: true,
            page,
            limit,
            total: count || 0,
            activities: (actions || []).map((action) => ({
                ...action,
                candidate: action.candidate_id ? candidateMap.get(action.candidate_id) || null : null,
                admin: action.admin_id ? adminMap.get(action.admin_id) || null : null
            }))
        });
    } catch (error) {
        console.error("[liveInvigilation.getActivityHistory] error:", error);
        return res.status(500).json({ success: false, message: "Unable to load invigilation activity" });
    }
};

// =====================================================
// LIVEKIT WEBHOOK HANDLER
// =====================================================

// Legacy LiveKit webhook disabled — Cloudflare Realtime SFU manages signaling synchronously via backend REST APIs.
const handleLiveKitWebhook = async (_req, res) => {
    return res.status(410).json({
        success: false,
        code: "LIVEKIT_DEPRECATED",
        message: "LiveKit transport has been replaced by Cloudflare Realtime SFU."
    });
};

/**
 * Student endpoint to log and synchronize LiveKit screen-sharing lifecycle
 * events, permission outcomes, and client device/browser metadata.
 */
const reportScreenShareEvent = async (req, res) => {
    try {
        const { candidateId } = req.student;
        const {
            liveSessionId,
            status,
            screenShareStatus,
            permissionStatus,
            stopReason,
            connectionQuality,
            monitoringPlatform,
            capabilities,
            deviceInfo,
            browserInfo,
            dedupeKey
        } = req.body || {};

        const requestedStatus = VALID_SCREEN_SHARE_STATUSES.has(status)
            ? status
            : VALID_SCREEN_SHARE_STATUSES.has(screenShareStatus)
                ? screenShareStatus
                : null;
        const requestedPermission = VALID_SCREEN_SHARE_PERMISSIONS.has(permissionStatus) ? permissionStatus : null;
        const requestedQuality = VALID_CONNECTION_QUALITIES.has(connectionQuality) ? connectionQuality : null;

        if (!requestedStatus && !requestedPermission && !requestedQuality) {
            return res.status(400).json({ success: false, message: "Valid screen-share status, permission, or quality is required" });
        }

        let query = supabase
            .from("live_proctoring_sessions")
            .select("*")
            .eq("candidate_id", candidateId);

        if (liveSessionId) {
            query = query.eq("id", liveSessionId);
        } else {
            query = query.order("updated_at", { ascending: false }).limit(1);
        }

        const { data: sessionRow, error: sessErr } = await query.maybeSingle();
        if (sessErr) throw sessErr;
        if (!sessionRow) {
            return res.status(404).json({ success: false, message: "Live invigilation session not found" });
        }

        let latestSession = sessionRow;
        if (requestedQuality) {
            const { data: qualUpdated, error: qualErr } = await supabase
                .from("live_proctoring_sessions")
                .update({ connection_quality: requestedQuality, updated_at: new Date().toISOString() })
                .eq("id", sessionRow.id)
                .select("*")
                .single();
            if (qualErr) throw qualErr;
            latestSession = qualUpdated || latestSession;
        }

        const { session, screenShareSession } = await applyScreenShareState({
            sessionRow: latestSession,
            nextStatus: requestedStatus,
            permissionStatus: requestedPermission,
            stopReason,
            monitoringPlatform,
            capabilities,
            deviceInfo,
            browserInfo,
            dedupeKey,
            actorRole: "STUDENT",
            actorId: candidateId
        });

        return res.json({ success: true, session, screenShareSession });
    } catch (error) {
        console.error("[reportScreenShareEvent] error:", error);
        return res.status(500).json({ success: false, message: "Failed to record screen share event" });
    }
};

/**
 * Admin endpoint to record an immutable viewing/access audit entry whenever an
 * authorized proctor opens or closes a student's screen-sharing feed.
 */
const auditAdminScreenView = async (req, res) => {
    try {
        const { liveSessionId, candidateId, examId, viewMode, action } = req.body || {};
        if (!liveSessionId && !candidateId) {
            return res.status(400).json({ success: false, message: "liveSessionId or candidateId is required" });
        }

        let query = supabase.from("live_proctoring_sessions").select("*");
        if (liveSessionId) {
            query = query.eq("id", liveSessionId);
        } else {
            query = query.eq("candidate_id", candidateId);
            if (examId) query = query.eq("exam_id", examId);
            query = query.order("updated_at", { ascending: false }).limit(1);
        }

        const { data: sessionRow, error: sessErr } = await query.maybeSingle();
        if (sessErr) throw sessErr;
        if (!sessionRow) {
            return res.status(404).json({ success: false, message: "Student live session not found" });
        }
        if ((candidateId && String(sessionRow.candidate_id) !== String(candidateId)) ||
            (examId && String(sessionRow.exam_id) !== String(examId))) {
            return res.status(400).json({ success: false, message: "Participant or exam identity mismatch" });
        }

        const cleanViewMode = ["SCREEN_ONLY", "CAMERA_AND_SCREEN", "CAMERA_ONLY"].includes(viewMode)
            ? viewMode
            : "CAMERA_AND_SCREEN";
        const cleanAction = ["OPENED", "CLOSED"].includes(action) ? action : "OPENED";

        await recordLiveEvent({
            examId: sessionRow.exam_id,
            candidateId: sessionRow.candidate_id,
            examSessionId: sessionRow.exam_session_id,
            liveSessionId: sessionRow.id,
            eventType: "ADMIN_VIEWED_SCREEN",
            actorRole: "ADMIN",
            actorId: req.admin.id,
            details: {
                adminName: req.admin.name || req.admin.email || "Admin",
                viewMode: cleanViewMode,
                action: cleanAction
            }
        });

        return res.json({ success: true });
    } catch (error) {
        console.error("[auditAdminScreenView] error:", error);
        return res.status(500).json({ success: false, message: "Failed to record admin view audit" });
    }
};

// =====================================================
// CLOUDFLARE REALTIME SFU SIGNALING & TRACK MANAGEMENT
// =====================================================

async function resolveOwnedStudentSfuContext({ candidateId, liveSessionId = null, callId = null, sessionId }) {
    if (!sessionId || typeof sessionId !== "string") {
        return { errorStatus: 400, message: "sessionId is required" };
    }
    if (liveSessionId && !isUuid(liveSessionId)) {
        return { errorStatus: 400, message: "Invalid liveSessionId" };
    }
    if (callId && !isUuid(callId)) {
        return { errorStatus: 400, message: "Invalid callId" };
    }

    if (callId) {
        const { data: call, error: callErr } = await supabase
            .from("live_proctoring_calls")
            .select("*")
            .eq("id", callId)
            .maybeSingle();
        if (callErr) throw callErr;
        if (!call) return { errorStatus: 404, message: "Audio call not found" };
        if (call.candidate_id !== candidateId) return { errorStatus: 403, message: "Forbidden" };

        const { data: sessRow } = await supabase
            .from("live_proctoring_sessions")
            .select("*")
            .eq("candidate_id", candidateId)
            .eq("exam_id", call.exam_id)
            .maybeSingle();
        if (!sessRow) return { errorStatus: 404, message: "Live invigilation session not found" };

        const sfu = normalizeSfuState(sessRow.browser_info?.sfu);
        const callMeta = sfu.audioCalls?.[call.id];
        if (!callMeta?.studentSessionId || callMeta.studentSessionId !== sessionId) {
            return { errorStatus: 403, message: "Forbidden: sessionId does not match authorized audio call session" };
        }
        return { sessionRow: sessRow, call, sfu, callMeta, isAudioCall: true };
    }

    let query = supabase.from("live_proctoring_sessions").select("*").eq("candidate_id", candidateId);
    if (liveSessionId) {
        query = query.eq("id", liveSessionId);
    } else {
        query = query.order("updated_at", { ascending: false }).limit(1);
    }
    const { data: sessRow, error } = await query.maybeSingle();
    if (error) throw error;
    if (!sessRow) return { errorStatus: 404, message: "Live invigilation session not found" };
    if (sessRow.candidate_id !== candidateId) return { errorStatus: 403, message: "Forbidden" };

    const sfu = normalizeSfuState(sessRow.browser_info?.sfu);
    if (sfu.studentSessionId && sfu.studentSessionId !== sessionId) {
        console.warn("[liveInvigilation.resolveOwnedStudentSfuContext] studentSessionId mismatch", {
            liveSessionId: sessRow.id,
            expected: sfu.studentSessionId,
            received: sessionId
        });
        return { errorStatus: 403, message: "Forbidden: sessionId does not match your authorized SFU session" };
    }
    return { sessionRow: sessRow, sfu, isAudioCall: false };
}

function buildCanonicalTrackName(kind, idSeed) {
    const shortId = String(idSeed || "").replace(/-/g, "").slice(0, 8) || "track";
    if (kind === "call_audio") return `student-call-${shortId}`;
    return `${kind}-${shortId}`;
}

const getStudentSfuStatus = async (req, res) => {
    try {
        if (!ensureCloudflareConfigured(res)) return;
        const { candidateId, studentClass } = req.student;
        const target = await resolveStudentTargetExam(candidateId, studentClass);
        if (!target.exam) {
            return res.status(404).json({ success: false, message: "No active exam found" });
        }
        const { data: sessRow, error } = await supabase
            .from("live_proctoring_sessions")
            .select("*")
            .eq("candidate_id", candidateId)
            .eq("exam_id", target.exam.id)
            .maybeSingle();
        if (error) throw error;
        if (!sessRow) {
            return res.json({ success: true, hasSession: false, sessionId: null, tracks: {} });
        }
        const sfu = normalizeSfuState(sessRow.browser_info?.sfu);
        return res.json({
            success: true,
            hasSession: Boolean(sfu.studentSessionId),
            liveSessionId: sessRow.id,
            sessionId: sfu.studentSessionId,
            tracks: buildPublicPublishedTracks(sessRow).tracks
        });
    } catch (error) {
        console.error("[liveInvigilation.getStudentSfuStatus] error:", error);
        return res.status(500).json({ success: false, message: "Unable to read SFU session status" });
    }
};

const publishStudentSfuTracks = async (req, res) => {
    try {
        if (!ensureCloudflareConfigured(res)) return;
        const { candidateId } = req.student;
        const { liveSessionId, callId, sessionId, sessionDescription, tracks } = req.body || {};

        if (!sessionDescription || sessionDescription.type !== "offer" || !isNonEmptyString(sessionDescription.sdp)) {
            return res.status(400).json({ success: false, message: "Valid SDP offer is required" });
        }
        if (!Array.isArray(tracks) || tracks.length === 0 || tracks.length > 6) {
            return res.status(400).json({ success: false, message: "Provide 1 to 6 track descriptors to publish" });
        }

        const ctx = await resolveOwnedStudentSfuContext({ candidateId, liveSessionId, callId, sessionId });
        if (ctx.errorStatus) {
            return res.status(ctx.errorStatus).json({ success: false, message: ctx.message });
        }

        const preparedTracks = [];
        for (const item of tracks) {
            const kind = String(item?.kind || "").trim().toLowerCase();
            const mid = item?.mid !== undefined && item?.mid !== null ? String(item.mid).trim() : "";
            if (!VALID_SFU_TRACK_KINDS.has(kind)) {
                return res.status(400).json({ success: false, message: `Unsupported track kind: ${kind || "unknown"}` });
            }
            if (!mid) {
                return res.status(400).json({ success: false, message: "Each track requires an SDP transceiver mid" });
            }
            const idSeed = kind === "call_audio" ? (ctx.call?.id || ctx.sessionRow.id) : ctx.sessionRow.id;
            preparedTracks.push({
                kind,
                mid,
                trackName: buildCanonicalTrackName(kind, idSeed)
            });
        }

        const cfRes = await cloudflareRealtime.publishLocalTracks({
            sessionId,
            sessionDescription,
            tracks: preparedTracks.map((t) => ({ mid: t.mid, trackName: t.trackName }))
        });

        const nowIso = new Date().toISOString();
        const updatedSession = await applySerializedSessionPatch({
            sessionId: ctx.sessionRow.id,
            selectLatest: true,
            buildPatch: (latestRow) => {
                const nextSfu = normalizeSfuState(latestRow.browser_info?.sfu);
                if (ctx.isAudioCall && ctx.call) {
                    const existingCall = nextSfu.audioCalls?.[ctx.call.id] || ctx.callMeta || {};
                    const audioTrack = preparedTracks.find((t) => t.kind === "call_audio") || preparedTracks[0];
                    nextSfu.audioCalls = {
                        ...(nextSfu.audioCalls || {}),
                        [ctx.call.id]: {
                            ...existingCall,
                            callId: ctx.call.id,
                            studentSessionId: sessionId,
                            studentTrackName: audioTrack.trackName,
                            studentTrackMid: audioTrack.mid,
                            studentTrackPublished: true,
                            updatedAt: nowIso
                        }
                    };
                } else {
                    if (!nextSfu.studentSessionId && sessionId) {
                        nextSfu.studentSessionId = sessionId;
                    }
                    nextSfu.tracks = { ...(nextSfu.tracks || {}) };
                    for (const t of preparedTracks) {
                        nextSfu.tracks[t.kind] = {
                            kind: t.kind,
                            trackName: t.trackName,
                            mid: t.mid,
                            active: true,
                            publishedAt: nowIso
                        };
                    }
                }
                nextSfu.updatedAt = nowIso;

                const patch = {
                    browser_info: buildMergedBrowserInfo(latestRow.browser_info, null, nextSfu),
                    last_heartbeat_at: nowIso,
                    updated_at: nowIso
                };
                if (!ctx.isAudioCall) {
                    if (preparedTracks.some((t) => t.kind === "camera")) {
                        patch.camera_status = "ACTIVE";
                    }
                    if (preparedTracks.some((t) => t.kind === "microphone")) {
                        patch.microphone_status = "ACTIVE";
                        patch.mic_permission_status = "GRANTED";
                    }
                }
                return patch;
            }
        });

        let latestSession = updatedSession;
        if (!ctx.isAudioCall && preparedTracks.some((t) => t.kind === "screen")) {
            const shareRes = await applyScreenShareState({
                sessionRow: updatedSession,
                nextStatus: "ACTIVE",
                permissionStatus: "GRANTED",
                dedupeKey: `sfu-ss:${ctx.sessionRow.id}:${Date.now()}`,
                actorRole: "STUDENT",
                actorId: candidateId
            });
            if (shareRes?.session) latestSession = shareRes.session;
        }

        const pubSyncSeq = nextSyncSeq();
        const publishedKinds = preparedTracks.map((t) => t.kind);
        const publicTracks = buildPublicPublishedTracks(latestSession).tracks;
        emitToExamAdmins(latestSession.exam_id, "proctoring:sfu_track_update", {
            candidateId,
            liveSessionId: latestSession.id,
            examId: latestSession.exam_id,
            isAudioCall: ctx.isAudioCall,
            callId: ctx.call?.id || null,
            publishedKinds,
            tracks: publicTracks,
            syncSeq: pubSyncSeq,
            timestamp: nowIso
        });
        if (!ctx.isAudioCall) {
            if (publishedKinds.includes("camera")) {
                emitAdminInvigilationEvent(latestSession.exam_id, "invigilation:camera-updated", {
                    syncSeq: pubSyncSeq,
                    candidateId,
                    liveSessionId: latestSession.id,
                    cameraStatus: "ACTIVE",
                    tracks: publicTracks,
                    timestamp: nowIso
                });
            }
            emitAdminInvigilationEvent(latestSession.exam_id, "invigilation:student-status-updated", {
                syncSeq: pubSyncSeq,
                candidateId,
                liveSessionId: latestSession.id,
                connectionStatus: latestSession.connection_status,
                cameraStatus: latestSession.camera_status,
                microphoneStatus: latestSession.microphone_status || "UNKNOWN",
                screenShareStatus: latestSession.screen_share_status || "INACTIVE",
                publishedTracks: publicTracks,
                lastHeartbeatAt: nowIso,
                timestamp: nowIso
            });
            if (["RECONNECTING", "DISCONNECTED", "FAILED"].includes(ctx.sessionRow.connection_status)) {
                emitAdminInvigilationEvent(latestSession.exam_id, "invigilation:media-reconnected", {
                    syncSeq: pubSyncSeq,
                    candidateId,
                    liveSessionId: latestSession.id,
                    connectionStatus: latestSession.connection_status,
                    cameraStatus: latestSession.camera_status,
                    publishedTracks: publicTracks,
                    timestamp: nowIso
                });
            }
        }

        if (!ctx.isAudioCall && String(process.env.RECORDING_ENABLED || "false") === "true") {
            try {
                const { getRecordingRuntime } = require("../modules/recording/recording.service");
                void getRecordingRuntime().worker.notifyStudentPublished(latestSession).catch(() => {});
            } catch {
                // Non-blocking: live invigilation continues cleanly
            }
        }

        return res.json({
            success: true,
            sessionId,
            sessionDescription: cfRes?.sessionDescription || null,
            requiresImmediateRenegotiation: Boolean(cfRes?.requiresImmediateRenegotiation),
            tracks: (cfRes?.tracks && Array.isArray(cfRes.tracks) ? cfRes.tracks : preparedTracks).map((tr, idx) => ({
                ...tr,
                kind: preparedTracks[idx]?.kind || tr.kind,
                trackName: preparedTracks[idx]?.trackName || tr.trackName,
                mid: tr.mid ?? preparedTracks[idx]?.mid
            }))
        });
    } catch (error) {
        if (error.code === "CLOUDFLARE_NOT_CONFIGURED") {
            return res.status(503).json({ success: false, code: error.code, message: error.message });
        }
        if (error.code === "CLOUDFLARE_API_ERROR" || error.code === "CLOUDFLARE_TIMEOUT") {
            return res.status(error.status || 502).json({ success: false, code: error.code, message: error.message });
        }
        console.error("[liveInvigilation.publishStudentSfuTracks] error:", error);
        return res.status(500).json({ success: false, message: "Unable to publish SFU tracks" });
    }
};

const renegotiateStudentSfu = async (req, res) => {
    try {
        if (!ensureCloudflareConfigured(res)) return;
        const { candidateId } = req.student;
        const { liveSessionId, callId, sessionId, sessionDescription } = req.body || {};
        if (!sessionDescription || !isNonEmptyString(sessionDescription.sdp)) {
            return res.status(400).json({ success: false, message: "Valid sessionDescription is required" });
        }

        const ctx = await resolveOwnedStudentSfuContext({ candidateId, liveSessionId, callId, sessionId });
        if (ctx.errorStatus) {
            return res.status(ctx.errorStatus).json({ success: false, message: ctx.message });
        }

        const cfRes = await cloudflareRealtime.renegotiateSession({ sessionId, sessionDescription });
        return res.json({
            success: true,
            sessionDescription: cfRes?.sessionDescription || null,
            requiresImmediateRenegotiation: Boolean(cfRes?.requiresImmediateRenegotiation)
        });
    } catch (error) {
        if (error.code === "CLOUDFLARE_NOT_CONFIGURED") {
            return res.status(503).json({ success: false, code: error.code, message: error.message });
        }
        if (error.code === "CLOUDFLARE_API_ERROR" || error.code === "CLOUDFLARE_TIMEOUT" || error.status) {
            return res.status(error.status || 502).json({ success: false, code: error.code || "CLOUDFLARE_API_ERROR", message: error.message });
        }
        console.error("[liveInvigilation.renegotiateStudentSfu] error:", error);
        return res.status(500).json({ success: false, message: "Unable to renegotiate SFU session" });
    }
};

const closeStudentSfuTracks = async (req, res) => {
    try {
        if (!ensureCloudflareConfigured(res)) return;
        const { candidateId } = req.student;
        const { liveSessionId, callId, sessionId, kinds = [], mids = [], sessionDescription = null, force = true, stopReason = null } = req.body || {};

        const ctx = await resolveOwnedStudentSfuContext({ candidateId, liveSessionId, callId, sessionId });
        if (ctx.errorStatus) {
            return res.status(ctx.errorStatus).json({ success: false, message: ctx.message });
        }

        const nextSfu = normalizeSfuState(ctx.sessionRow.browser_info?.sfu);
        const requestedMids = new Set(Array.isArray(mids) ? mids.map((m) => String(m)) : []);
        const requestedKinds = new Set(Array.isArray(kinds) ? kinds.map((k) => String(k).toLowerCase()) : []);

        const tracksToClose = [];
        if (!ctx.isAudioCall) {
            for (const [k, info] of Object.entries(nextSfu.tracks || {})) {
                if ((requestedKinds.has(k) || (info?.mid && requestedMids.has(String(info.mid)))) && info?.mid) {
                    tracksToClose.push({ mid: String(info.mid) });
                }
            }
        }
        for (const midVal of requestedMids) {
            if (!tracksToClose.some((t) => t.mid === midVal)) {
                tracksToClose.push({ mid: midVal });
            }
        }

        const cfRes = await cloudflareRealtime.closeSessionTracks({
            sessionId,
            tracks: tracksToClose,
            sessionDescription,
            force: Boolean(force)
        });

        const nowIso = new Date().toISOString();
        const updatedSession = await applySerializedSessionPatch({
            sessionId: ctx.sessionRow.id,
            selectLatest: true,
            buildPatch: (latestRow) => {
                const nextSfu = normalizeSfuState(latestRow.browser_info?.sfu);
                if (!ctx.isAudioCall) {
                    nextSfu.tracks = { ...(nextSfu.tracks || {}) };
                    for (const [k, info] of Object.entries(nextSfu.tracks)) {
                        if (requestedKinds.size === 0 && requestedMids.size === 0) {
                            nextSfu.tracks[k] = { ...info, active: false, closedAt: nowIso };
                        } else if (requestedKinds.has(k) || (info?.mid && requestedMids.has(String(info.mid)))) {
                            nextSfu.tracks[k] = { ...info, active: false, closedAt: nowIso };
                        }
                    }
                }
                nextSfu.updatedAt = nowIso;

                const patch = {
                    browser_info: buildMergedBrowserInfo(latestRow.browser_info, null, nextSfu),
                    updated_at: nowIso
                };
                if (requestedKinds.has("camera")) patch.camera_status = "DISABLED";
                return patch;
            }
        });

        let latestSession = updatedSession;
        if (requestedKinds.has("screen")) {
            const shareRes = await applyScreenShareState({
                sessionRow: updatedSession,
                nextStatus: "STOPPED",
                stopReason: stopReason || "student_stopped",
                dedupeKey: `sfu-close:${ctx.sessionRow.id}:${Date.now()}`,
                actorRole: "STUDENT",
                actorId: candidateId
            });
            if (shareRes?.session) latestSession = shareRes.session;
        }

        const closeSyncSeq = nextSyncSeq();
        const closedKindsList = Array.from(requestedKinds);
        const publicTracksAfterClose = buildPublicPublishedTracks(latestSession).tracks;
        emitToExamAdmins(latestSession.exam_id, "proctoring:sfu_track_update", {
            candidateId,
            liveSessionId: latestSession.id,
            examId: latestSession.exam_id,
            closedKinds: closedKindsList,
            tracks: publicTracksAfterClose,
            syncSeq: closeSyncSeq,
            timestamp: nowIso
        });
        if (!ctx.isAudioCall && closedKindsList.includes("camera")) {
            emitAdminInvigilationEvent(latestSession.exam_id, "invigilation:camera-updated", {
                syncSeq: closeSyncSeq,
                candidateId,
                liveSessionId: latestSession.id,
                cameraStatus: "DISABLED",
                tracks: publicTracksAfterClose,
                timestamp: nowIso
            });
        }

        if (!ctx.isAudioCall && String(process.env.RECORDING_ENABLED || "false") === "true") {
            try {
                const { getRecordingRuntime } = require("../modules/recording/recording.service");
                void getRecordingRuntime().worker.notifyStudentPublished(latestSession).catch(() => {});
            } catch {
                // Non-blocking
            }
        }

        return res.json({
            success: true,
            closed: true,
            sessionDescription: cfRes?.sessionDescription || null,
            requiresImmediateRenegotiation: Boolean(cfRes?.requiresImmediateRenegotiation)
        });
    } catch (error) {
        if (error.code === "CLOUDFLARE_NOT_CONFIGURED") {
            return res.status(503).json({ success: false, code: error.code, message: error.message });
        }
        console.error("[liveInvigilation.closeStudentSfuTracks] error:", error);
        return res.status(500).json({ success: false, message: "Unable to close SFU tracks" });
    }
};

const subscribeStudentAudioCallSfu = async (req, res) => {
    try {
        if (!ensureCloudflareConfigured(res)) return;
        const { candidateId } = req.student;
        const { callId, sessionId } = req.body || {};
        if (!isUuid(callId)) return res.status(400).json({ success: false, message: "Valid callId is required" });

        const ctx = await resolveOwnedStudentSfuContext({ candidateId, callId, sessionId });
        if (ctx.errorStatus) {
            return res.status(ctx.errorStatus).json({ success: false, message: ctx.message });
        }
        if (ctx.call.call_status !== "ACTIVE") {
            return res.status(409).json({ success: false, message: "Audio call must be active before subscribing" });
        }

        const { adminSessionId, adminTrackName, adminTrackPublished } = ctx.callMeta || {};
        if (!adminSessionId || !adminTrackName || !adminTrackPublished) {
            return res.json({ success: true, waitingForAdmin: true, tracks: [] });
        }

        const cfRes = await cloudflareRealtime.subscribeRemoteTracks({
            sessionId,
            tracks: [{ location: "remote", sessionId: adminSessionId, trackName: adminTrackName }]
        });

        return res.json({
            success: true,
            waitingForAdmin: false,
            requiresImmediateRenegotiation: Boolean(cfRes?.requiresImmediateRenegotiation),
            sessionDescription: cfRes?.sessionDescription || null,
            tracks: (cfRes?.tracks || []).map((t) => ({
                mid: t.mid,
                trackName: t.trackName,
                role: "admin",
                kind: "call_audio"
            }))
        });
    } catch (error) {
        if (error.code === "CLOUDFLARE_NOT_CONFIGURED") {
            return res.status(503).json({ success: false, code: error.code, message: error.message });
        }
        console.error("[liveInvigilation.subscribeStudentAudioCallSfu] error:", error);
        return res.status(500).json({ success: false, message: "Unable to subscribe to invigilator audio track" });
    }
};

async function reconcileStaleSessionTracks(sessionRow) {
    const sfu = normalizeSfuState(sessionRow?.browser_info?.sfu);
    if (!sfu.studentSessionId) return [];
    const activeEntries = Object.entries(sfu.tracks || {}).filter(([, t]) => t?.active && t?.trackName);
    if (activeEntries.length === 0) return [];

    const cleared = [];
    try {
        const info = await cloudflareRealtime.getSessionInfo({ sessionId: sfu.studentSessionId });
        const liveTrackNames = new Set(
            Array.isArray(info?.tracks)
                ? info.tracks.filter((t) => t?.status !== "closed" && t?.trackName).map((t) => String(t.trackName))
                : []
        );
        let changed = false;
        const nextTracks = { ...(sfu.tracks || {}) };
        const nowIso = new Date().toISOString();
        for (const [k, t] of activeEntries) {
            if (!liveTrackNames.has(String(t.trackName))) {
                nextTracks[k] = { ...t, active: false, closedAt: nowIso };
                changed = true;
                cleared.push({ studentId: sessionRow.candidate_id, kind: k, trackName: t.trackName, reason: "missing_in_cf_session" });
            }
        }
        if (changed) {
            sfu.tracks = nextTracks;
            sfu.updatedAt = nowIso;
            const nextBrowser = buildMergedBrowserInfo(sessionRow.browser_info, null, sfu);
            sessionRow.browser_info = nextBrowser;
            try {
                await supabase
                    .from("live_proctoring_sessions")
                    .update({ browser_info: nextBrowser, updated_at: nowIso })
                    .eq("id", sessionRow.id);
            } catch {
                // Non-blocking cleanup
            }
        }
    } catch (err) {
        if (err.status === 404 || err.status === 410) {
            const nowIso = new Date().toISOString();
            const closedTracks = { ...(sfu.tracks || {}) };
            for (const [k, t] of activeEntries) {
                closedTracks[k] = { ...t, active: false, closedAt: nowIso };
                cleared.push({ studentId: sessionRow.candidate_id, kind: k, trackName: t.trackName, reason: "cf_session_expired" });
            }
            sfu.tracks = closedTracks;
            sfu.studentSessionId = null;
            sfu.updatedAt = nowIso;
            const nextBrowser = buildMergedBrowserInfo(sessionRow.browser_info, null, sfu);
            sessionRow.browser_info = nextBrowser;
            try {
                await supabase
                    .from("live_proctoring_sessions")
                    .update({ browser_info: nextBrowser, updated_at: nowIso })
                    .eq("id", sessionRow.id);
            } catch {
                // Non-blocking cleanup
            }
        }
    }
    return cleared;
}

const discoverAdminSfuTracks = async (req, res) => {
    try {
        if (!assertInvigilatorRole(req, res)) return;
        if (!ensureCloudflareConfigured(res)) return;
        const exam = await resolveExamRecord(req.query.examId || null);
        if (!exam) return res.json({ success: true, examId: null, students: [] });

        let query = supabase
            .from("live_proctoring_sessions")
            .select("id, candidate_id, exam_id, connection_status, camera_status, microphone_status, screen_share_status, browser_info, updated_at")
            .eq("exam_id", exam.id);
        if (req.query.studentId) {
            if (!isUuid(req.query.studentId)) return res.status(400).json({ success: false, message: "Invalid studentId" });
            query = query.eq("candidate_id", req.query.studentId);
        }

        const verifySfu = String(req.query.verifySfu || "").trim().toLowerCase() === "true";
        const { data: rows, error } = await query;
        if (error) throw error;

        const staleCleared = [];
        const resolvedRows = rows || [];
        if (verifySfu && resolvedRows.length > 0) {
            const perRow = await Promise.all(
                resolvedRows.slice(0, 24).map((r) => reconcileStaleSessionTracks(r))
            );
            for (const items of perRow) {
                staleCleared.push(...items);
            }
        }

        return res.json({
            success: true,
            examId: exam.id,
            syncSeq: nextSyncSeq(),
            staleCleared,
            students: resolvedRows.map((r) => ({
                candidateId: r.candidate_id,
                liveSessionId: r.id,
                connectionStatus: r.connection_status,
                cameraStatus: r.camera_status,
                microphoneStatus: r.microphone_status || "UNKNOWN",
                screenShareStatus: r.screen_share_status || "INACTIVE",
                published: buildPublicPublishedTracks(r)
            }))
        });
    } catch (error) {
        if (error.code === "CLOUDFLARE_NOT_CONFIGURED") {
            return res.status(503).json({ success: false, code: error.code, message: error.message });
        }
        console.error("[liveInvigilation.discoverAdminSfuTracks] error:", error);
        return res.status(500).json({ success: false, message: "Unable to discover student SFU tracks" });
    }
};

const subscribeAdminSfuTracks = async (req, res) => {
    try {
        if (!assertInvigilatorRole(req, res)) return;
        if (!ensureCloudflareConfigured(res)) return;
        const { adminSessionId, examId, subscriptions, auditIndividual = false } = req.body || {};

        if (!adminSessionId || typeof adminSessionId !== "string") {
            return res.status(400).json({ success: false, message: "adminSessionId is required" });
        }
        if (examId !== undefined && !isUuid(examId)) {
            return res.status(400).json({ success: false, message: "Invalid examId" });
        }
        if (!Array.isArray(subscriptions) || subscriptions.length === 0 || subscriptions.length > 24) {
            return res.status(400).json({ success: false, message: "Provide 1 to 24 student subscription entries" });
        }

        const authSess = await resolveAuthorizedAdminSfuSession({
            adminSessionId,
            adminId: req.admin.id,
            examId: examId || null
        });
        if (!authSess) {
            return res.status(404).json({ success: false, message: "Authorized admin monitoring session not found" });
        }
        if (authSess.forbidden) {
            return res.status(403).json({ success: false, message: "Forbidden: admin session belongs to another invigilator" });
        }
        if (authSess.examMismatch) {
            return res.status(403).json({ success: false, message: "Forbidden: admin session does not belong to requested exam" });
        }

        const studentIds = [];
        const requestedKindsByStudent = new Map();
        for (const item of subscriptions) {
            const sid = String(item?.studentId || "").trim();
            if (!isUuid(sid)) {
                return res.status(400).json({ success: false, message: "Every subscription entry requires a valid studentId" });
            }
            const rawKinds = Array.isArray(item?.kinds) && item.kinds.length > 0 ? item.kinds : ["camera", "screen"];
            const filteredKinds = rawKinds
                .map((k) => String(k).trim().toLowerCase())
                .filter((k) => k === "camera" || k === "screen" || k === "microphone");
            if (!filteredKinds.length) continue;
            if (!requestedKindsByStudent.has(sid)) studentIds.push(sid);
            requestedKindsByStudent.set(sid, Array.from(new Set(filteredKinds)));
        }

        if (!studentIds.length) {
            return res.status(400).json({ success: false, message: "No valid track kinds requested" });
        }

        const { data: studentSessions, error: sessErr } = await supabase
            .from("live_proctoring_sessions")
            .select("*")
            .eq("exam_id", authSess.examId)
            .in("candidate_id", studentIds);
        if (sessErr) throw sessErr;

        const sessionByCandidate = new Map((studentSessions || []).map((r) => [r.candidate_id, r]));

        // Enforce strict exam ownership: reject if ANY requested student does not have a session in this exam
        const unauthorizedIds = studentIds.filter((sid) => !sessionByCandidate.has(sid));
        if (unauthorizedIds.length > 0) {
            return res.status(403).json({
                success: false,
                code: "UNAUTHORIZED_STUDENT_SUBSCRIPTION",
                message: "One or more requested students do not belong to the authorized examination"
            });
        }

        const cfPullTracks = [];
        const requestMetaLookup = new Map();
        const skippedStudents = [];

        for (const sid of studentIds) {
            const row = sessionByCandidate.get(sid);
            const sfu = normalizeSfuState(row?.browser_info?.sfu);
            if (!sfu.studentSessionId) {
                skippedStudents.push({ studentId: sid, reason: "no_active_sfu_session" });
                continue;
            }
            const kinds = requestedKindsByStudent.get(sid) || [];
            let matchedForStudent = 0;
            for (const kind of kinds) {
                const pub = sfu.tracks?.[kind];
                if (pub?.active && pub?.trackName) {
                    cfPullTracks.push({
                        location: "remote",
                        sessionId: sfu.studentSessionId,
                        trackName: pub.trackName
                    });
                    requestMetaLookup.set(`${sfu.studentSessionId}:${pub.trackName}`, {
                        studentId: sid,
                        kind,
                        liveSessionId: row.id,
                        trackName: pub.trackName,
                        publisherSessionId: sfu.studentSessionId
                    });
                    matchedForStudent += 1;
                }
            }
            if (matchedForStudent === 0) {
                skippedStudents.push({ studentId: sid, reason: "no_active_tracks" });
            }
        }

        if (cfPullTracks.length === 0) {
            return res.json({
                success: true,
                requiresImmediateRenegotiation: false,
                sessionDescription: null,
                tracks: [],
                resolvedTracks: [],
                skippedStudents
            });
        }

        let cfRes;
        const failedStudents = [];
        let activePullTracks = cfPullTracks;
        try {
            cfRes = await cloudflareRealtime.subscribeRemoteTracks({
                sessionId: adminSessionId,
                tracks: activePullTracks
            });
        } catch (batchErr) {
            if (studentIds.length <= 1 || batchErr.code === "CLOUDFLARE_NOT_CONFIGURED") {
                throw batchErr;
            }
            // Check whether the admin session itself expired vs specific student tracks inside the batch
            let adminSessionDead = false;
            try {
                await cloudflareRealtime.getSessionInfo({ sessionId: adminSessionId });
            } catch (adminErr) {
                if (adminErr.status === 404 || adminErr.status === 410 || adminErr.code === "session_not_found") {
                    adminSessionDead = true;
                }
            }
            if (adminSessionDead) {
                throw batchErr;
            }

            // Reconcile each student session via read-only GET /sessions/:id, drop stale tracks, and issue ONE clean pull offer
            const clearedLists = await Promise.all(
                studentIds.map((sid) => {
                    const row = sessionByCandidate.get(sid);
                    return row ? reconcileStaleSessionTracks(row) : Promise.resolve([]);
                })
            );
            for (const items of clearedLists) {
                for (const item of items) {
                    failedStudents.push({
                        studentId: item.studentId,
                        kind: item.kind,
                        code: "STALE_PUBLICATION",
                        message: `Stale track cleaned (${item.reason})`
                    });
                }
            }

            activePullTracks = [];
            for (const sid of studentIds) {
                const row = sessionByCandidate.get(sid);
                const refreshedSfu = normalizeSfuState(row?.browser_info?.sfu);
                if (!refreshedSfu.studentSessionId) continue;
                const kinds = requestedKindsByStudent.get(sid) || [];
                for (const kind of kinds) {
                    const pub = refreshedSfu.tracks?.[kind];
                    if (pub?.active && pub?.trackName) {
                        activePullTracks.push({
                            location: "remote",
                            sessionId: refreshedSfu.studentSessionId,
                            trackName: pub.trackName
                        });
                    }
                }
            }

            if (activePullTracks.length === 0) {
                cfRes = { tracks: [], sessionDescription: null, requiresImmediateRenegotiation: false };
            } else {
                cfRes = await cloudflareRealtime.subscribeRemoteTracks({
                    sessionId: adminSessionId,
                    tracks: activePullTracks
                });
            }
        }

        const cfTracks = Array.isArray(cfRes?.tracks) ? cfRes.tracks : [];
        const resolvedTracks = cfTracks.map((t, idx) => {
            const key = `${t.sessionId || activePullTracks[idx]?.sessionId}:${t.trackName || activePullTracks[idx]?.trackName}`;
            const meta = requestMetaLookup.get(key) || {};
            if (t.errorCode && meta.studentId && !failedStudents.some((f) => f.studentId === meta.studentId)) {
                failedStudents.push({
                    studentId: meta.studentId,
                    kind: meta.kind || null,
                    code: t.errorCode,
                    message: t.errorDescription || "Track unavailable in Cloudflare SFU"
                });
            }
            return {
                mid: t.mid !== undefined && t.mid !== null ? String(t.mid) : null,
                trackName: t.trackName || meta.trackName || null,
                studentId: meta.studentId || null,
                kind: meta.kind || null,
                liveSessionId: meta.liveSessionId || null,
                errorCode: t.errorCode || null,
                errorDescription: t.errorDescription || null
            };
        });

        if (auditIndividual && studentIds.length === 1) {
            const focusRow = sessionByCandidate.get(studentIds[0]);
            await recordLiveEvent({
                examId: authSess.examId,
                candidateId: studentIds[0],
                examSessionId: focusRow?.exam_session_id || null,
                liveSessionId: focusRow?.id || null,
                eventType: "ADMIN_VIEWED_SCREEN",
                actorRole: "ADMIN",
                actorId: req.admin.id,
                details: { adminName: req.admin.name || "Invigilator", action: "SUBSCRIBED", kinds: requestedKindsByStudent.get(studentIds[0]) }
            });
        }

        return res.json({
            success: true,
            requiresImmediateRenegotiation: Boolean(cfRes?.requiresImmediateRenegotiation),
            sessionDescription: cfRes?.sessionDescription || null,
            tracks: resolvedTracks,
            resolvedTracks,
            skippedStudents,
            failedStudents
        });
    } catch (error) {
        if (error.code === "CLOUDFLARE_NOT_CONFIGURED") {
            return res.status(503).json({ success: false, code: error.code, message: error.message });
        }
        if (error.code === "CLOUDFLARE_API_ERROR" || error.code === "CLOUDFLARE_TIMEOUT") {
            return res.status(error.status || 502).json({ success: false, code: error.code, message: error.message });
        }
        console.error("[liveInvigilation.subscribeAdminSfuTracks] error:", error);
        return res.status(500).json({ success: false, message: "Unable to subscribe to student SFU tracks" });
    }
};

async function resolveAdminOwnedSessionOrCall({ adminId, adminSessionId, callId = null }) {
    if (callId) {
        if (!isUuid(callId)) return { errorStatus: 400, message: "Invalid callId" };
        const { data: call, error: callErr } = await supabase
            .from("live_proctoring_calls")
            .select("*")
            .eq("id", callId)
            .maybeSingle();
        if (callErr) throw callErr;
        if (!call) return { errorStatus: 404, message: "Audio call not found" };
        if (call.admin_id && call.admin_id !== adminId) return { errorStatus: 403, message: "Forbidden: call belongs to another admin" };

        const { data: sessRow } = await supabase
            .from("live_proctoring_sessions")
            .select("*")
            .eq("candidate_id", call.candidate_id)
            .eq("exam_id", call.exam_id)
            .maybeSingle();
        const sfu = normalizeSfuState(sessRow?.browser_info?.sfu);
        const callMeta = sfu.audioCalls?.[call.id];
        if (!callMeta?.adminSessionId || callMeta.adminSessionId !== adminSessionId) {
            return { errorStatus: 403, message: "Forbidden: adminSessionId does not match audio call" };
        }
        return { call, sessRow, sfu, callMeta, isAudioCall: true };
    }

    const authSess = await resolveAuthorizedAdminSfuSession({ adminSessionId, adminId });
    if (!authSess) return { errorStatus: 404, message: "Authorized admin monitoring session not found" };
    if (authSess.forbidden) return { errorStatus: 403, message: "Forbidden: session belongs to another invigilator" };
    return { authSess, isAudioCall: false };
}

const renegotiateAdminSfu = async (req, res) => {
    try {
        if (!assertInvigilatorRole(req, res)) return;
        if (!ensureCloudflareConfigured(res)) return;
        const { adminSessionId, sessionId, callId, sessionDescription } = req.body || {};
        const targetSessionId = adminSessionId || sessionId;
        if (!targetSessionId || !sessionDescription || !isNonEmptyString(sessionDescription.sdp)) {
            return res.status(400).json({ success: false, message: "Valid adminSessionId and sessionDescription are required" });
        }

        const resolved = await resolveAdminOwnedSessionOrCall({
            adminId: req.admin.id,
            adminSessionId: targetSessionId,
            callId: callId || null
        });
        if (resolved.errorStatus) {
            return res.status(resolved.errorStatus).json({ success: false, message: resolved.message });
        }

        const cfRes = await cloudflareRealtime.renegotiateSession({
            sessionId: targetSessionId,
            sessionDescription
        });
        return res.json({
            success: true,
            sessionDescription: cfRes?.sessionDescription || null,
            requiresImmediateRenegotiation: Boolean(cfRes?.requiresImmediateRenegotiation)
        });
    } catch (error) {
        if (error.code === "CLOUDFLARE_NOT_CONFIGURED") {
            return res.status(503).json({ success: false, code: error.code, message: error.message });
        }
        if (error.code === "CLOUDFLARE_API_ERROR" || error.code === "CLOUDFLARE_TIMEOUT" || error.status) {
            return res.status(error.status || 502).json({
                success: false,
                code: error.code || "CLOUDFLARE_API_ERROR",
                message: error.message || "Unable to renegotiate admin SFU session"
            });
        }
        console.error("[liveInvigilation.renegotiateAdminSfu] error:", error);
        return res.status(500).json({ success: false, message: "Unable to renegotiate admin SFU session" });
    }
};

const closeAdminSfuTracks = async (req, res) => {
    try {
        if (!assertInvigilatorRole(req, res)) return;
        if (!ensureCloudflareConfigured(res)) return;
        const { adminSessionId, sessionId, callId, tracks = [], sessionDescription = null, force = true } = req.body || {};
        const targetSessionId = adminSessionId || sessionId;
        if (!targetSessionId) {
            return res.status(400).json({ success: false, message: "adminSessionId is required" });
        }

        const resolved = await resolveAdminOwnedSessionOrCall({
            adminId: req.admin.id,
            adminSessionId: targetSessionId,
            callId: callId || null
        });
        if (resolved.errorStatus) {
            return res.status(resolved.errorStatus).json({ success: false, message: resolved.message });
        }

        const cfRes = await cloudflareRealtime.closeSessionTracks({
            sessionId: targetSessionId,
            tracks,
            sessionDescription,
            force: Boolean(force)
        });

        return res.json({
            success: true,
            closed: true,
            sessionDescription: cfRes?.sessionDescription || null,
            requiresImmediateRenegotiation: Boolean(cfRes?.requiresImmediateRenegotiation)
        });
    } catch (error) {
        if (error.code === "CLOUDFLARE_NOT_CONFIGURED") {
            return res.status(503).json({ success: false, code: error.code, message: error.message });
        }
        if (error.code === "CLOUDFLARE_API_ERROR" || error.code === "CLOUDFLARE_TIMEOUT" || error.status) {
            return res.status(error.status || 502).json({
                success: false,
                code: error.code || "CLOUDFLARE_API_ERROR",
                message: error.message || "Unable to close admin SFU tracks"
            });
        }
        console.error("[liveInvigilation.closeAdminSfuTracks] error:", error);
        return res.status(500).json({ success: false, message: "Unable to close admin SFU tracks" });
    }
};

const disconnectAdminSfuSession = async (req, res) => {
    try {
        if (!assertInvigilatorRole(req, res)) return;
        const { adminSessionId, sessionId } = req.body || {};
        const targetSessionId = adminSessionId || sessionId;
        if (!targetSessionId) return res.json({ success: true, disconnected: false });

        const resolved = await resolveAdminOwnedSessionOrCall({
            adminId: req.admin.id,
            adminSessionId: targetSessionId
        });
        if (resolved.errorStatus === 403) {
            return res.status(403).json({ success: false, message: resolved.message });
        }

        if (cloudflareRealtime.isCloudflareConfigured()) {
            await cloudflareRealtime.closeSessionTracks({ sessionId: targetSessionId, force: true }).catch(() => { });
        }
        adminSfuSessionStore.delete(targetSessionId);
        return res.json({ success: true, disconnected: true });
    } catch (error) {
        console.error("[liveInvigilation.disconnectAdminSfuSession] error:", error);
        return res.status(500).json({ success: false, message: "Unable to disconnect admin SFU session" });
    }
};

const publishAdminAudioCallSfu = async (req, res) => {
    try {
        if (!assertInvigilatorRole(req, res)) return;
        if (!ensureCloudflareConfigured(res)) return;
        const { callId, adminSessionId, sessionId, mid, sessionDescription } = req.body || {};
        const targetSessionId = adminSessionId || sessionId;
        if (!isUuid(callId) || !targetSessionId || !sessionDescription || sessionDescription.type !== "offer" || !isNonEmptyString(sessionDescription.sdp)) {
            return res.status(400).json({ success: false, message: "Valid callId, sessionId, and SDP offer are required" });
        }

        const resolved = await resolveAdminOwnedSessionOrCall({
            adminId: req.admin.id,
            adminSessionId: targetSessionId,
            callId
        });
        if (resolved.errorStatus) {
            return res.status(resolved.errorStatus).json({ success: false, message: resolved.message });
        }
        if (["ENDED", "DECLINED", "MISSED", "CANCELLED"].includes(resolved.call.call_status)) {
            return res.status(409).json({ success: false, message: "Call is no longer active" });
        }

        const adminTrackName = resolved.callMeta.adminTrackName || `admin-call-${callId.slice(0, 8)}`;
        const cfRes = await cloudflareRealtime.publishLocalTracks({
            sessionId: targetSessionId,
            sessionDescription,
            tracks: [{ mid: String(mid ?? "0"), trackName: adminTrackName }]
        });

        const nowIso = new Date().toISOString();
        await applySerializedSessionPatch({
            sessionId: resolved.sessRow.id,
            buildPatch: (latestRow) => {
                const nextSfu = normalizeSfuState(latestRow.browser_info?.sfu);
                nextSfu.audioCalls = {
                    ...(nextSfu.audioCalls || {}),
                    [callId]: {
                        ...(nextSfu.audioCalls?.[callId] || resolved.callMeta),
                        adminTrackName,
                        adminTrackMid: String(mid ?? "0"),
                        adminTrackPublished: true,
                        updatedAt: nowIso
                    }
                };
                nextSfu.updatedAt = nowIso;
                return {
                    browser_info: buildMergedBrowserInfo(latestRow.browser_info, null, nextSfu),
                    updated_at: nowIso
                };
            }
        });

        emitToStudent(resolved.call.candidate_id, "proctoring:audio_call_admin_ready", {
            callId,
            timestamp: nowIso
        });

        return res.json({
            success: true,
            trackName: adminTrackName,
            sessionDescription: cfRes?.sessionDescription || null,
            requiresImmediateRenegotiation: Boolean(cfRes?.requiresImmediateRenegotiation)
        });
    } catch (error) {
        if (error.code === "CLOUDFLARE_NOT_CONFIGURED") {
            return res.status(503).json({ success: false, code: error.code, message: error.message });
        }
        console.error("[liveInvigilation.publishAdminAudioCallSfu] error:", error);
        return res.status(500).json({ success: false, message: "Unable to publish admin audio track" });
    }
};

const subscribeAdminAudioCallSfu = async (req, res) => {
    try {
        if (!assertInvigilatorRole(req, res)) return;
        if (!ensureCloudflareConfigured(res)) return;
        const { callId, adminSessionId, sessionId } = req.body || {};
        const targetSessionId = adminSessionId || sessionId;
        if (!isUuid(callId) || !targetSessionId) {
            return res.status(400).json({ success: false, message: "Valid callId and sessionId are required" });
        }

        const resolved = await resolveAdminOwnedSessionOrCall({
            adminId: req.admin.id,
            adminSessionId: targetSessionId,
            callId
        });
        if (resolved.errorStatus) {
            return res.status(resolved.errorStatus).json({ success: false, message: resolved.message });
        }
        if (resolved.call.call_status !== "ACTIVE") {
            return res.json({ success: true, waitingForStudent: true, tracks: [] });
        }

        const { studentSessionId, studentTrackName, studentTrackPublished } = resolved.callMeta || {};
        if (!studentSessionId || !studentTrackName || !studentTrackPublished) {
            return res.json({ success: true, waitingForStudent: true, tracks: [] });
        }

        const cfRes = await cloudflareRealtime.subscribeRemoteTracks({
            sessionId: targetSessionId,
            tracks: [{ location: "remote", sessionId: studentSessionId, trackName: studentTrackName }]
        });

        return res.json({
            success: true,
            waitingForStudent: false,
            requiresImmediateRenegotiation: Boolean(cfRes?.requiresImmediateRenegotiation),
            sessionDescription: cfRes?.sessionDescription || null,
            tracks: (cfRes?.tracks || []).map((t) => ({
                mid: t.mid,
                trackName: t.trackName,
                role: "student",
                kind: "call_audio"
            }))
        });
    } catch (error) {
        if (error.code === "CLOUDFLARE_NOT_CONFIGURED") {
            return res.status(503).json({ success: false, code: error.code, message: error.message });
        }
        console.error("[liveInvigilation.subscribeAdminAudioCallSfu] error:", error);
        return res.status(500).json({ success: false, message: "Unable to subscribe to student audio track" });
    }
};

const listLiveSessionSnapshots = async (candidateIds) => {
    if (!Array.isArray(candidateIds) || !candidateIds.length) return [];
    await ensureLiveTablesMode();
    const { data, error } = await supabase
        .from("live_proctoring_sessions")
        .select("candidate_id, exam_id, connection_status, camera_status, microphone_status, screen_share_status, connection_quality, updated_at")
        .in("candidate_id", candidateIds);
    if (error) throw error;
    return data || [];
};

module.exports = {
    requireLiveInvigilationEnabled,
    getConfig,
    issueStudentToken,
    joinStudentSession,
    updateStudentSessionStatus,
    leaveStudentSession,
    reportScreenShareEvent,
    auditAdminScreenView,
    getStudentInbox,
    replyToAdminMessage,
    acceptAudioCall,
    declineAudioCall,
    endAudioCall,
    listInvigilationExams,
    getDashboardStats,
    listStudents,
    getStudentDetail,
    getStudentEvents,
    issueAdminMonitorToken,
    sendAdminMessage,
    getAdminMessages,
    requestAudioCall,
    listCalls,
    getActivityHistory,
    handleLiveKitWebhook,
    getStudentSfuStatus,
    publishStudentSfuTracks,
    renegotiateStudentSfu,
    closeStudentSfuTracks,
    subscribeStudentAudioCallSfu,
    createAdminSfuSession,
    discoverAdminSfuTracks,
    subscribeAdminSfuTracks,
    renegotiateAdminSfu,
    closeAdminSfuTracks,
    disconnectAdminSfuSession,
    publishAdminAudioCallSfu,
    subscribeAdminAudioCallSfu,
    listLiveSessionSnapshots
};
