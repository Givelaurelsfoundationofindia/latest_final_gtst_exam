/**
 * Startup & Crash Recovery Coordinator for Recording Worker & Staging Queue.
 */
const path = require("node:path");
const { readdir, rm, stat } = require("node:fs/promises");
const { resolveRecordingTmpBase } = require("./recording.encoder");
const { runWithDbActor } = require("../../database/dbActorContext");

async function runStartupRecovery({ repository, queue, workerId, staleTmpMaxAgeMs = 3600_000 }) {
    return runWithDbActor({ role: "RECOVERY", actorId: workerId || "recording-recovery" }, async () => {
        const recoveredJobs = await repository.recoverStaleJobs().catch(() => 0);

        // Mark active recording sessions abandoned by crashed workers as RECONNECTING so
        // reconciliation picks them back up without blocking new worker ownership.
        let recoveredSessions = 0;
        try {
            const { data: openRecs } = await repository.db
                .from("exam_recording_sessions")
                .select("id, worker_id, updated_at, exam_id, candidate_id")
                .eq("status", "RECORDING");

            const cutoffMs = Date.now() - 90_000;
            for (const rec of openRecs || []) {
                if (rec.worker_id !== workerId && (!rec.updated_at || new Date(rec.updated_at).getTime() < cutoffMs)) {
                    await repository.updateRecordingSession(rec.id, {
                        status: "RECONNECTING",
                        last_error: `Previous worker ${rec.worker_id} heartbeat stale; recovering`
                    });
                    await repository.writeAuditLog({
                        recordingId: rec.id,
                        examId: rec.exam_id,
                        candidateId: rec.candidate_id,
                        actorRole: "SYSTEM",
                        actorId: workerId,
                        actionType: "WORKER_RECOVERY_RESUMED",
                        details: { previousWorkerId: rec.worker_id }
                    });
                    recoveredSessions += 1;
                }
            }
        } catch {
            // Non-blocking startup check
        }

        // Prune orphaned raw temp directories older than staleTmpMaxAgeMs
        let prunedDirs = 0;
        try {
            const tmpBase = resolveRecordingTmpBase();
            const entries = await readdir(tmpBase, { withFileTypes: true }).catch(() => []);
            const cutoffMs = Date.now() - staleTmpMaxAgeMs;
            for (const entry of entries) {
                if (!entry.isDirectory()) continue;
                const full = path.join(tmpBase, entry.name);
                const st = await stat(full).catch(() => null);
                if (st && st.mtimeMs < cutoffMs) {
                    await rm(full, { recursive: true, force: true }).catch(() => {});
                    prunedDirs += 1;
                }
            }
        } catch {
            // Ignore temp cleanup errors
        }

        if (queue && recoveredJobs > 0) {
            void queue.processPendingBatch();
        }

        return { recoveredJobs, recoveredSessions, prunedDirs };
    });
}

module.exports = { runStartupRecovery };
