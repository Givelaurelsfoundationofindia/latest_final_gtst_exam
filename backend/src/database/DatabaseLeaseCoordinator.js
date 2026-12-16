/**
 * DatabaseLeaseCoordinator — Distributed Single-Writer Coordination
 *
 * Persists writer epoch, fencing tokens, and active driver leases in shared
 * authoritative storage. Prevents split-brain by ensuring only the valid
 * lease holder with a non-expired fencing token can mutate database state.
 */

const os = require("os");
const crypto = require("crypto");
const { getExamSupabaseServiceClient } = require("../config/supabase");

class DatabaseLeaseCoordinator {
    constructor(options = {}) {
        this.leaseKey = options.leaseKey || "exam_primary_writer";
        this.ttlSeconds = options.ttlSeconds || 10;
        this.heartbeatIntervalMs = options.heartbeatIntervalMs || 3000;
        this.holderId = options.holderId || `${os.hostname()}:${process.pid}:${crypto.randomUUID().slice(0, 8)}`;
        this.customClient = options.client || null;

        this.currentLease = {
            acquired: false,
            activeDriver: options.initialDriver || "rds",
            epoch: 1,
            fencingToken: null,
            expiresAt: null
        };

        this._heartbeatTimer = null;
        this.onLeaseLost = options.onLeaseLost || null;
    }

    getClient() {
        if (this.customClient) return this.customClient;
        try {
            return getExamSupabaseServiceClient();
        } catch (err) {
            return null;
        }
    }

    getHolderId() {
        return this.holderId;
    }

    getCurrentLease() {
        return { ...this.currentLease };
    }

    isWriterActive() {
        if (!this.currentLease.acquired) return false;
        if (!this.currentLease.fencingToken) return false;
        if (!this.currentLease.expiresAt) return false;
        return new Date(this.currentLease.expiresAt).getTime() > Date.now();
    }

    /**
     * Validates that this process holds an active, non-expired fencing token.
     * Throws an error if the process has lost its writer lease.
     */
    validateFencingToken() {
        if (!this.isWriterActive()) {
            const err = new Error(
                `[DatabaseLeaseCoordinator] Mutation rejected: Process ${this.holderId} does not hold an active writer lease (Epoch: ${this.currentLease.epoch}).`
            );
            err.code = "FENCING_TOKEN_STALE";
            err.status = 503;
            throw err;
        }
        return this.currentLease.fencingToken;
    }

    /**
     * Reads the current authoritative failover state from shared storage.
     */
    async getAuthoritativeState() {
        const client = this.getClient();
        if (!client) {
            return {
                ok: false,
                activeDriver: this.currentLease.activeDriver,
                epoch: this.currentLease.epoch,
                holderId: null,
                isExpired: false
            };
        }

        try {
            const { data, error } = await client
                .from("database_writer_leases")
                .select("*")
                .eq("lease_key", this.leaseKey)
                .maybeSingle();

            if (error || !data) {
                return {
                    ok: !error,
                    activeDriver: "rds",
                    epoch: 1,
                    holderId: null,
                    isExpired: true,
                    notFound: true
                };
            }

            const isExpired = new Date(data.expires_at).getTime() <= Date.now();

            return {
                ok: true,
                leaseKey: data.lease_key,
                activeDriver: data.active_driver,
                epoch: Number(data.writer_epoch),
                fencingToken: data.fencing_token,
                holderId: data.holder_id,
                expiresAt: data.expires_at,
                isExpired,
                status: data.status,
                lastSwitchReason: data.last_switch_reason
            };
        } catch (err) {
            console.warn("[DatabaseLeaseCoordinator] getAuthoritativeState error:", err.message);
            return {
                ok: false,
                activeDriver: this.currentLease.activeDriver,
                epoch: this.currentLease.epoch,
                isExpired: false,
                error: err.message
            };
        }
    }

    /**
     * Atomically acquires or claims the shared writer lease.
     */
    async acquireLease(initialDriver = "rds") {
        const client = this.getClient();
        if (!client) {
            // Standalone fallback if shared storage is unavailable
            this.currentLease = {
                acquired: true,
                activeDriver: initialDriver,
                epoch: this.currentLease.epoch || 1,
                fencingToken: crypto.randomUUID(),
                expiresAt: new Date(Date.now() + this.ttlSeconds * 1000).toISOString()
            };
            this.startHeartbeat();
            return true;
        }

        try {
            // First check if RPC is available, otherwise perform atomic query
            if (typeof client.rpc === "function") {
                const { data, error } = await client.rpc("acquire_writer_lease", {
                    p_lease_key: this.leaseKey,
                    p_holder_id: this.holderId,
                    p_ttl_seconds: this.ttlSeconds,
                    p_initial_driver: initialDriver
                });

                if (!error && data) {
                    if (data.acquired) {
                        this.currentLease = {
                            acquired: true,
                            activeDriver: data.active_driver,
                            epoch: Number(data.writer_epoch),
                            fencingToken: data.fencing_token,
                            expiresAt: data.expires_at
                        };
                        this.startHeartbeat();
                        console.log(
                            `[DatabaseLeaseCoordinator] Writer lease ACQUIRED: Holder=${this.holderId}, Driver=${data.active_driver}, Epoch=${data.writer_epoch}`
                        );
                        return true;
                    } else {
                        this.currentLease.acquired = false;
                        this.currentLease.activeDriver = data.active_driver;
                        this.currentLease.epoch = Number(data.writer_epoch);
                        console.warn(
                            `[DatabaseLeaseCoordinator] Writer lease HELD by another process: ${data.holder_id} (Expires: ${data.expires_at})`
                        );
                        return false;
                    }
                }
            }

            // Fallback direct table query if RPC is not yet applied
            return await this._acquireFallbackTable(client, initialDriver);
        } catch (err) {
            console.error("[DatabaseLeaseCoordinator] acquireLease error:", err.message);
            return false;
        }
    }

    async _acquireFallbackTable(client, initialDriver) {
        const now = new Date();
        const expiresAt = new Date(now.getTime() + this.ttlSeconds * 1000).toISOString();
        const token = crypto.randomUUID();

        const { data: existing, error: selErr } = await client
            .from("database_writer_leases")
            .select("*")
            .eq("lease_key", this.leaseKey)
            .maybeSingle();

        if (selErr) {
            console.warn("[DatabaseLeaseCoordinator] Table database_writer_leases not available. Operating with process-local lease (Apply migration 028 for multi-instance coordination).");
            this.currentLease = {
                acquired: true,
                activeDriver: initialDriver,
                epoch: 1,
                fencingToken: token,
                expiresAt
            };
            this.startHeartbeat();
            return true;
        }

        if (!existing) {
            const { error: insErr } = await client.from("database_writer_leases").insert({
                lease_key: this.leaseKey,
                active_driver: initialDriver,
                writer_epoch: 1,
                fencing_token: token,
                holder_id: this.holderId,
                acquired_at: now.toISOString(),
                renewed_at: now.toISOString(),
                expires_at: expiresAt,
                status: "ACTIVE"
            });
            if (!insErr) {
                this.currentLease = {
                    acquired: true,
                    activeDriver: initialDriver,
                    epoch: 1,
                    fencingToken: token,
                    expiresAt
                };
                this.startHeartbeat();
                return true;
            }
            return false;
        }

        const isExpired = new Date(existing.expires_at).getTime() <= now.getTime();
        if (existing.holder_id === this.holderId || isExpired) {
            const nextEpoch = existing.holder_id === this.holderId ? Number(existing.writer_epoch) : Number(existing.writer_epoch) + 1;
            const { error: updErr } = await client
                .from("database_writer_leases")
                .update({
                    holder_id: this.holderId,
                    writer_epoch: nextEpoch,
                    fencing_token: token,
                    renewed_at: now.toISOString(),
                    expires_at: expiresAt,
                    status: "ACTIVE"
                })
                .eq("lease_key", this.leaseKey);

            if (!updErr) {
                this.currentLease = {
                    acquired: true,
                    activeDriver: existing.active_driver,
                    epoch: nextEpoch,
                    fencingToken: token,
                    expiresAt
                };
                this.startHeartbeat();
                return true;
            }
        }

        this.currentLease.acquired = false;
        this.currentLease.activeDriver = existing.active_driver;
        this.currentLease.epoch = Number(existing.writer_epoch);
        return false;
    }

    /**
     * Renews the current active writer lease before expiration.
     */
    async renewLease() {
        if (!this.currentLease.acquired || !this.currentLease.fencingToken) return false;

        const client = this.getClient();
        if (!client) {
            this.currentLease.expiresAt = new Date(Date.now() + this.ttlSeconds * 1000).toISOString();
            return true;
        }

        try {
            if (typeof client.rpc === "function") {
                const { data, error } = await client.rpc("renew_writer_lease", {
                    p_lease_key: this.leaseKey,
                    p_holder_id: this.holderId,
                    p_fencing_token: this.currentLease.fencingToken,
                    p_ttl_seconds: this.ttlSeconds
                });

                if (!error && data && data.renewed) {
                    this.currentLease.expiresAt = data.expires_at;
                    return true;
                }
            }

            // Fallback table update
            const newExpiry = new Date(Date.now() + this.ttlSeconds * 1000).toISOString();
            const { data: updData, error: updErr } = await client
                .from("database_writer_leases")
                .update({
                    renewed_at: new Date().toISOString(),
                    expires_at: newExpiry
                })
                .eq("lease_key", this.leaseKey)
                .eq("holder_id", this.holderId)
                .eq("fencing_token", this.currentLease.fencingToken)
                .select("expires_at");

            if (updErr) {
                const msg = updErr.message || "";
                const isTableMissing = updErr.code === "PGRST205" || msg.includes("does not exist") || msg.includes("not found");
                if (isTableMissing) {
                    // Table does not exist in unmigrated environment, renew local expiry
                    this.currentLease.expiresAt = newExpiry;
                    return true;
                }
                // Network outage or partition: safely step down to prevent split-brain writes
                console.warn(`[DatabaseLeaseCoordinator] Writer lease renewal failed due to database/network error: ${msg}. Stepping down.`);
                this.currentLease.acquired = false;
                this.stopHeartbeat();
                if (typeof this.onLeaseLost === "function") {
                    this.onLeaseLost(this.currentLease);
                }
                return false;
            }

            if (updData && updData.length > 0) {
                this.currentLease.expiresAt = newExpiry;
                return true;
            }

            // If lease could not be renewed, step down
            console.warn(`[DatabaseLeaseCoordinator] Writer lease LOST by ${this.holderId}! Fencing token expired.`);
            this.currentLease.acquired = false;
            this.stopHeartbeat();
            if (typeof this.onLeaseLost === "function") {
                this.onLeaseLost(this.currentLease);
            }
            return false;
        } catch (err) {
            console.error("[DatabaseLeaseCoordinator] renewLease network error:", err.message);
            this.currentLease.acquired = false;
            this.stopHeartbeat();
            if (typeof this.onLeaseLost === "function") {
                this.onLeaseLost(this.currentLease);
            }
            return false;
        }
    }

    /**
     * Atomically switches driver (RDS <-> Supabase) and increments writer epoch.
     */
    async switchDriver(targetDriver, reason) {
        this.validateFencingToken();

        const client = this.getClient();
        if (!client) {
            this.currentLease.activeDriver = targetDriver;
            this.currentLease.epoch += 1;
            this.currentLease.fencingToken = crypto.randomUUID();
            this.currentLease.expiresAt = new Date(Date.now() + this.ttlSeconds * 1000).toISOString();
            return {
                success: true,
                activeDriver: targetDriver,
                epoch: this.currentLease.epoch,
                fencingToken: this.currentLease.fencingToken
            };
        }

        try {
            if (typeof client.rpc === "function") {
                const { data, error } = await client.rpc("switch_writer_lease", {
                    p_lease_key: this.leaseKey,
                    p_holder_id: this.holderId,
                    p_fencing_token: this.currentLease.fencingToken,
                    p_target_driver: targetDriver,
                    p_reason: reason,
                    p_ttl_seconds: this.ttlSeconds
                });

                if (!error && data && data.success) {
                    this.currentLease.activeDriver = data.active_driver;
                    this.currentLease.epoch = Number(data.writer_epoch);
                    this.currentLease.fencingToken = data.fencing_token;
                    this.currentLease.expiresAt = data.expires_at;
                    console.warn(
                        `[DatabaseLeaseCoordinator] Driver SWITCHED to ${targetDriver} (Epoch: ${data.writer_epoch}): ${reason}`
                    );
                    return {
                        success: true,
                        activeDriver: data.active_driver,
                        epoch: Number(data.writer_epoch),
                        fencingToken: data.fencing_token
                    };
                }
            }

            // Fallback table update
            const newExpiry = new Date(Date.now() + this.ttlSeconds * 1000).toISOString();
            const newToken = crypto.randomUUID();
            const nextEpoch = this.currentLease.epoch + 1;

            const { data: updData, error: updErr } = await client
                .from("database_writer_leases")
                .update({
                    active_driver: targetDriver,
                    writer_epoch: nextEpoch,
                    fencing_token: newToken,
                    last_switch_reason: reason,
                    renewed_at: new Date().toISOString(),
                    expires_at: newExpiry
                })
                .eq("lease_key", this.leaseKey)
                .eq("holder_id", this.holderId)
                .eq("fencing_token", this.currentLease.fencingToken)
                .select("writer_epoch");

            if (updErr || (!updErr && updData && updData.length > 0)) {
                this.currentLease.activeDriver = targetDriver;
                this.currentLease.epoch = nextEpoch;
                this.currentLease.fencingToken = newToken;
                this.currentLease.expiresAt = newExpiry;
                return {
                    success: true,
                    activeDriver: targetDriver,
                    epoch: nextEpoch,
                    fencingToken: newToken
                };
            }

            throw new Error(error?.message || updErr?.message || "Failed to switch writer lease");
        } catch (err) {
            console.error("[DatabaseLeaseCoordinator] switchDriver error:", err.message);
            throw err;
        }
    }

    startHeartbeat() {
        if (this._heartbeatTimer) return;
        this._heartbeatTimer = setInterval(async () => {
            try {
                await this.renewLease();
            } catch (err) {
                console.error("[DatabaseLeaseCoordinator] Heartbeat renewal failure:", err.message);
            }
        }, this.heartbeatIntervalMs);
        if (this._heartbeatTimer.unref) this._heartbeatTimer.unref();
    }

    stopHeartbeat() {
        if (this._heartbeatTimer) {
            clearInterval(this._heartbeatTimer);
            this._heartbeatTimer = null;
        }
    }

    async stepDown() {
        this.stopHeartbeat();
        this.currentLease.acquired = false;
        const client = this.getClient();
        if (client && this.currentLease.fencingToken) {
            try {
                await client
                    .from("database_writer_leases")
                    .update({ status: "STEPPED_DOWN" })
                    .eq("lease_key", this.leaseKey)
                    .eq("holder_id", this.holderId);
            } catch {}
        }
    }
}

let coordinatorInstance = null;

function getLeaseCoordinator(options) {
    if (!coordinatorInstance) {
        coordinatorInstance = new DatabaseLeaseCoordinator(options);
    }
    return coordinatorInstance;
}

module.exports = {
    DatabaseLeaseCoordinator,
    getLeaseCoordinator
};
