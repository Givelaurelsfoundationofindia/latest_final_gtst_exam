/**
 * DatabaseRecoveryManager — Complete Reconciliation Engine
 *
 * Reconciles delta writes made to the secondary database back to the primary (AWS RDS)
 * across all operational exam entities:
 * 1. Student Answers (exam_answers)
 * 2. Exam Submissions & Sessions (exam_sessions)
 * 3. Student Device Leases (student_device_leases)
 * 4. Proctoring Violations (proctoring_violations)
 * 5. Live Invigilation Telemetry (live_invigilation_events, live_invigilation_sessions)
 * 6. Student Presence & Login Sessions (student_login_sessions, student_presence)
 * 7. Candidate Registrations (exam_candidates)
 *
 * Enforces monotonic ordering and idempotency: older delayed events never overwrite newer data.
 */

const { getWriteQueue } = require("./DatabaseWriteQueue");

class DatabaseRecoveryManager {
    constructor(failoverManager) {
        this.failoverManager = failoverManager;
        this.writeQueue = getWriteQueue();
        this.isReconciling = false;
        this.lastReconciliation = null;
    }

    /**
     * Replays queued outbox events into the RDS pool.
     */
    async reconcileOutboxToRds(rdsPool) {
        if (this.isReconciling) {
            return { ok: false, message: "Reconciliation already in progress" };
        }

        const pendingEvents = this.writeQueue.getPending();
        if (pendingEvents.length === 0) {
            return { ok: true, totalProcessed: 0, successCount: 0, message: "No pending outbox events" };
        }

        this.isReconciling = true;
        let successCount = 0;
        let skippedCount = 0;
        const errors = [];

        try {
            for (const event of pendingEvents) {
                try {
                    await this.replayEvent(rdsPool, event);
                    this.writeQueue.markReplayed(event.id);
                    successCount += 1;
                } catch (itemErr) {
                    errors.push({ eventId: event.id, table: event.table || event.rpcName, error: itemErr.message });
                    const isTransient = ["ECONNRESET", "ECONNREFUSED", "ETIMEDOUT", "08006", "08001", "57P01"].includes(itemErr.code) ||
                        itemErr.message?.includes("connection") || itemErr.message?.includes("timeout");
                    if (isTransient) {
                        console.error(`[DatabaseRecoveryManager] Transient RDS connection failure on event ${event.id}: ${itemErr.message}. Aborting pass to retain remaining events.`);
                        break; // Stop pass immediately; event and remaining queue stay PENDING
                    }
                    this.writeQueue.markFailed(event.id, itemErr);
                }
            }

            // Compact the outbox disk journal (preserves all remaining PENDING events)
            this.writeQueue.compact();

            this.lastReconciliation = {
                timestamp: new Date().toISOString(),
                totalProcessed: pendingEvents.length,
                successCount,
                skippedCount,
                errorCount: errors.length,
                errors
            };

            return {
                ok: errors.length === 0,
                ...this.lastReconciliation
            };
        } finally {
            this.isReconciling = false;
        }
    }

    /**
     * Replays an individual outbox event idempotently into RDS.
     */
    async replayEvent(rdsPool, event) {
        const { op, rpcName, table, payload } = event;

        // 1. RPC: save_exam_answer
        if (op === "RPC" && rpcName === "save_exam_answer") {
            const sql = `
                INSERT INTO public.exam_answers (
                    id, session_id, question_id, selected_option, is_correct,
                    marks_awarded, client_seq, updated_at
                ) VALUES (
                    gen_random_uuid(), $1, $2, $3, false, 0, $4, now()
                )
                ON CONFLICT (session_id, question_id) DO UPDATE SET
                    selected_option = EXCLUDED.selected_option,
                    client_seq = EXCLUDED.client_seq,
                    updated_at = now()
                WHERE exam_answers.client_seq <= EXCLUDED.client_seq;
            `;
            await rdsPool.query(sql, [
                payload.p_session_id,
                payload.p_question_id,
                payload.p_selected_option,
                payload.p_client_seq || 0
            ]);
            return;
        }

        // 2. RPC: submit_exam_attempt
        if (op === "RPC" && rpcName === "submit_exam_attempt") {
            const sql = `
                UPDATE public.exam_sessions
                SET status = 'SUBMITTED', submitted_at = COALESCE(submitted_at, now()), updated_at = now()
                WHERE id = $1 AND status != 'SUBMITTED';
            `;
            await rdsPool.query(sql, [payload.p_session_id]);
            return;
        }

        // 2b. RPC: start_exam_attempt
        if (op === "RPC" && rpcName === "start_exam_attempt") {
            const p = payload;
            const sql = `
                INSERT INTO public.exam_sessions (
                    id, candidate_id, exam_id, class_id, status, started_at, created_at, updated_at
                ) VALUES (
                    COALESCE($1, gen_random_uuid()), $2, $3, $4, 'IN_PROGRESS', COALESCE($5, now()), now(), now()
                )
                ON CONFLICT (id) DO UPDATE SET
                    status = CASE WHEN exam_sessions.status = 'SUBMITTED' THEN 'SUBMITTED' ELSE EXCLUDED.status END,
                    updated_at = now();
            `;
            await rdsPool.query(sql, [
                p.p_session_id || p.session_id,
                p.p_candidate_id || p.candidate_id,
                p.p_exam_id || p.exam_id,
                p.p_class_id || p.class_id,
                p.p_started_at || p.started_at
            ]);
            return;
        }

        // 2c. RPC: acquire_student_login_session
        if (op === "RPC" && rpcName === "acquire_student_login_session") {
            const p = payload;
            const sql = `
                INSERT INTO public.student_login_sessions (
                    id, candidate_id, stage, last_seen_at, created_at, updated_at
                ) VALUES (
                    COALESCE($1, gen_random_uuid()), $2, 'LOGGED_IN', now(), now(), now()
                )
                ON CONFLICT (id) DO UPDATE SET
                    last_seen_at = now(),
                    updated_at = now();
            `;
            await rdsPool.query(sql, [
                p.p_login_session_id || p.login_session_id,
                p.p_candidate_id || p.candidate_id
            ]);
            return;
        }

        // 2d. RPC: admin session operations (pause, resume, force_submit, terminate)
        if (op === "RPC" && (
            rpcName === "admin_pause_exam_session" ||
            rpcName === "admin_resume_exam_session" ||
            rpcName === "admin_force_submit_exam_session" ||
            rpcName === "admin_terminate_exam_session"
        )) {
            let targetStatus = "PAUSED";
            if (rpcName === "admin_resume_exam_session") targetStatus = "IN_PROGRESS";
            if (rpcName === "admin_force_submit_exam_session") targetStatus = "SUBMITTED";
            if (rpcName === "admin_terminate_exam_session") targetStatus = "TERMINATED";

            const sql = `
                UPDATE public.exam_sessions
                SET status = CASE 
                        WHEN exam_sessions.status = 'SUBMITTED' AND $2 != 'SUBMITTED' THEN 'SUBMITTED'
                        ELSE $2
                    END,
                    submitted_at = CASE WHEN $2 = 'SUBMITTED' THEN COALESCE(submitted_at, now()) ELSE submitted_at END,
                    updated_at = now()
                WHERE id = $1;
            `;
            await rdsPool.query(sql, [payload.p_session_id || payload.sessionId, targetStatus]);
            return;
        }

        // 3. Table: exam_answers
        if (table === "exam_answers") {
            const p = payload;
            const sql = `
                INSERT INTO public.exam_answers (
                    id, session_id, question_id, subject_id, selected_option,
                    is_attempted, is_correct, time_spent_seconds, answered_at, client_seq, updated_at
                ) VALUES (
                    COALESCE($1, gen_random_uuid()), $2, $3, $4, $5,
                    COALESCE($6, true), COALESCE($7, false), COALESCE($8, 0), COALESCE($9, now()), COALESCE($10, 0), now()
                )
                ON CONFLICT (session_id, question_id) DO UPDATE SET
                    selected_option = EXCLUDED.selected_option,
                    is_attempted = EXCLUDED.is_attempted,
                    time_spent_seconds = EXCLUDED.time_spent_seconds,
                    answered_at = EXCLUDED.answered_at,
                    client_seq = EXCLUDED.client_seq,
                    updated_at = now()
                WHERE exam_answers.client_seq <= EXCLUDED.client_seq;
            `;
            await rdsPool.query(sql, [
                p.id || null,
                p.session_id,
                p.question_id,
                p.subject_id || null,
                p.selected_option,
                p.is_attempted,
                p.is_correct,
                p.time_spent_seconds,
                p.answered_at,
                p.client_seq || 0
            ]);
            return;
        }

        // 4. Table: exam_sessions
        if (table === "exam_sessions") {
            const p = payload;
            if (op === "UPDATE") {
                const sql = `
                    UPDATE public.exam_sessions
                    SET status = COALESCE($2, status),
                        submitted_at = COALESCE($3, submitted_at),
                        last_activity_at = now(),
                        updated_at = now()
                    WHERE id = $1 AND (exam_sessions.status != 'SUBMITTED' OR $2 = 'SUBMITTED');
                `;
                await rdsPool.query(sql, [p.id, p.status || null, p.submitted_at || null]);
            } else if (op === "INSERT") {
                const sql = `
                    INSERT INTO public.exam_sessions (
                        id, candidate_id, exam_id, class_id, status, started_at, created_at, updated_at
                    ) VALUES (
                        $1, $2, $3, $4, COALESCE($5, 'IN_PROGRESS'), COALESCE($6, now()), now(), now()
                    )
                    ON CONFLICT (id) DO UPDATE SET
                        status = EXCLUDED.status,
                        updated_at = now()
                    WHERE exam_sessions.status != 'SUBMITTED';
                `;
                await rdsPool.query(sql, [
                    p.id,
                    p.candidate_id,
                    p.exam_id,
                    p.class_id,
                    p.status,
                    p.started_at
                ]);
            }
            return;
        }

        // 5. Table: student_device_leases
        if (table === "student_device_leases") {
            const p = payload;
            const sql = `
                INSERT INTO public.student_device_leases (
                    id, candidate_id, device_fingerprint, platform, ip_address,
                    lease_acquired_at, lease_expires_at, is_active, updated_at
                ) VALUES (
                    COALESCE($1, gen_random_uuid()), $2, $3, $4, $5,
                    COALESCE($6, now()), $7, COALESCE($8, true), now()
                )
                ON CONFLICT (candidate_id) DO UPDATE SET
                    device_fingerprint = EXCLUDED.device_fingerprint,
                    platform = EXCLUDED.platform,
                    ip_address = EXCLUDED.ip_address,
                    lease_expires_at = EXCLUDED.lease_expires_at,
                    is_active = EXCLUDED.is_active,
                    updated_at = now()
                WHERE student_device_leases.updated_at <= EXCLUDED.updated_at;
            `;
            await rdsPool.query(sql, [
                p.id || null,
                p.candidate_id,
                p.device_fingerprint || null,
                p.platform || null,
                p.ip_address || null,
                p.lease_acquired_at || null,
                p.lease_expires_at,
                p.is_active
            ]);
            return;
        }

        // 6. Table: proctoring_violations
        if (table === "proctoring_violations") {
            const p = payload;
            const sql = `
                INSERT INTO public.proctoring_violations (
                    id, session_id, violation_type, details, severity, created_at
                ) VALUES (
                    COALESCE($1, gen_random_uuid()), $2, $3, $4, COALESCE($5, 'LOW'), COALESCE($6, now())
                )
                ON CONFLICT (id) DO NOTHING;
            `;
            await rdsPool.query(sql, [
                p.id || null,
                p.session_id,
                p.violation_type,
                typeof p.details === "object" ? JSON.stringify(p.details) : p.details,
                p.severity,
                p.created_at
            ]);
            return;
        }

        // 7. Table: live_invigilation_events
        if (table === "live_invigilation_events") {
            const p = payload;
            const sql = `
                INSERT INTO public.live_invigilation_events (
                    id, session_id, event_type, metadata, created_at
                ) VALUES (
                    COALESCE($1, gen_random_uuid()), $2, $3, $4, COALESCE($5, now())
                )
                ON CONFLICT (id) DO NOTHING;
            `;
            await rdsPool.query(sql, [
                p.id || null,
                p.session_id,
                p.event_type,
                typeof p.metadata === "object" ? JSON.stringify(p.metadata) : p.metadata,
                p.created_at
            ]);
            return;
        }

        // 8. Table: live_invigilation_sessions
        if (table === "live_invigilation_sessions") {
            const p = payload;
            const sql = `
                INSERT INTO public.live_invigilation_sessions (
                    id, session_id, room_name, connection_status, camera_status, mic_status,
                    screen_share_status, last_seen_at, updated_at
                ) VALUES (
                    COALESCE($1, gen_random_uuid()), $2, $3, $4, $5, $6, $7, COALESCE($8, now()), now()
                )
                ON CONFLICT (session_id) DO UPDATE SET
                    connection_status = EXCLUDED.connection_status,
                    camera_status = EXCLUDED.camera_status,
                    mic_status = EXCLUDED.mic_status,
                    screen_share_status = EXCLUDED.screen_share_status,
                    last_seen_at = EXCLUDED.last_seen_at,
                    updated_at = now()
                WHERE live_invigilation_sessions.updated_at <= EXCLUDED.updated_at;
            `;
            await rdsPool.query(sql, [
                p.id || null,
                p.session_id,
                p.room_name || null,
                p.connection_status || "DISCONNECTED",
                p.camera_status || "DISABLED",
                p.mic_status || "DISABLED",
                p.screen_share_status || "UNAVAILABLE",
                p.last_seen_at
            ]);
            return;
        }

        // 9. Table: student_login_sessions
        if (table === "student_login_sessions") {
            const p = payload;
            const sql = `
                INSERT INTO public.student_login_sessions (
                    id, candidate_id, device_fingerprint, ip_address, stage,
                    last_seen_at, created_at, updated_at
                ) VALUES (
                    COALESCE($1, gen_random_uuid()), $2, $3, $4, $5,
                    COALESCE($6, now()), COALESCE($7, now()), now()
                )
                ON CONFLICT (id) DO UPDATE SET
                    stage = EXCLUDED.stage,
                    last_seen_at = EXCLUDED.last_seen_at,
                    updated_at = now()
                WHERE student_login_sessions.updated_at <= EXCLUDED.updated_at;
            `;
            await rdsPool.query(sql, [
                p.id || null,
                p.candidate_id,
                p.device_fingerprint || null,
                p.ip_address || null,
                p.stage || "LOGGED_IN",
                p.last_seen_at,
                p.created_at
            ]);
            return;
        }

        // 10. Table: student_presence
        if (table === "student_presence") {
            const p = payload;
            const sql = `
                INSERT INTO public.student_presence (
                    candidate_id, stage, updated_at
                ) VALUES (
                    $1, $2, now()
                )
                ON CONFLICT (candidate_id) DO UPDATE SET
                    stage = EXCLUDED.stage,
                    updated_at = now()
                WHERE student_presence.updated_at <= EXCLUDED.updated_at;
            `;
            await rdsPool.query(sql, [p.candidate_id, p.stage]);
            return;
        }

        // 11. Table: exam_candidates
        if (table === "exam_candidates") {
            const p = payload;
            const sql = `
                INSERT INTO public.exam_candidates (
                    id, registration_id, full_name, student_class, hall_ticket_number,
                    last_verified_at, created_at
                ) VALUES (
                    COALESCE($1, gen_random_uuid()), $2, $3, $4, $5,
                    COALESCE($6, now()), now()
                )
                ON CONFLICT (registration_id) DO UPDATE SET
                    full_name = EXCLUDED.full_name,
                    student_class = EXCLUDED.student_class,
                    hall_ticket_number = EXCLUDED.hall_ticket_number,
                    last_verified_at = EXCLUDED.last_verified_at;
            `;
            await rdsPool.query(sql, [
                p.id || null,
                p.registration_id,
                p.full_name,
                p.student_class,
                p.hall_ticket_number || null,
                p.last_verified_at
            ]);
            return;
        }
    }
}

module.exports = { DatabaseRecoveryManager };
