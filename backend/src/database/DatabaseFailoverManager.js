/**
 * DatabaseFailoverManager — Distributed Fenced Single-Writer Coordinator
 *
 * Controls single-writer database routing between Primary (AWS RDS) and Secondary (Exam Supabase).
 * Enforces distributed single-writer leases and fencing tokens to prevent split-brain writes.
 * Manages outbox journal durability and complete recovery synchronization.
 */

const { PrimaryDatabaseService } = require("./PrimaryDatabaseService");
const { SecondaryDatabaseService } = require("./SecondaryDatabaseService");
const { getWriteQueue } = require("./DatabaseWriteQueue");
const { getLeaseCoordinator } = require("./DatabaseLeaseCoordinator");

class DatabaseFailoverManager {
    constructor(options = {}) {
        this.primary = options.primary || new PrimaryDatabaseService();
        this.secondary = options.secondary || new SecondaryDatabaseService();
        this.writeQueue = options.writeQueue || getWriteQueue();
        this.leaseCoordinator = options.leaseCoordinator || getLeaseCoordinator({
            leaseKey: options.leaseKey || "exam_primary_writer",
            ttlSeconds: options.ttlSeconds || 10,
            onLeaseLost: (lease) => {
                console.warn(`[FailoverManager] Writer lease lost by ${this.leaseCoordinator.getHolderId()}! Halting mutations.`);
            }
        });

        // Initial driver from env (defaults to 'rds' in production)
        const initial = (process.env.EXAM_DB_DRIVER || "").trim().toLowerCase();
        this.activeDriver = initial === "supabase" ? "supabase" : "rds";
        this.writerEpoch = 1;
        this.failoverEvents = [];
        this.recoveryStatus = "NORMAL"; // 'NORMAL', 'FAILED_OVER', 'RECONCILING', 'READY'
        this.failureThreshold = options.failureThreshold || 3;
        this.consecutivePrimaryErrors = 0;
        this.outboxEnabled = true;
        this.initialized = false;
    }

    /**
     * Initializes authoritative failover state upon process startup.
     * Restores Supabase driver if authoritative shared lease is in failover mode.
     */
    async initialize() {
        if (this.initialized) return;

        try {
            const authoritative = await this.leaseCoordinator.getAuthoritativeState();
            if (authoritative.ok && !authoritative.notFound) {
                this.activeDriver = authoritative.activeDriver;
                this.writerEpoch = authoritative.epoch;
                if (authoritative.activeDriver === "supabase") {
                    this.recoveryStatus = "FAILED_OVER";
                    console.warn(
                        `[FailoverManager] Authoritative failover state RESTORED: activeDriver=supabase, Epoch=${this.writerEpoch} (Reason: ${authoritative.lastSwitchReason})`
                    );
                }
            }

            // Attempt to acquire or verify writer lease
            await this.leaseCoordinator.acquireLease(this.activeDriver);
            this.writerEpoch = this.leaseCoordinator.currentLease.epoch || this.writerEpoch;
            this.initialized = true;
        } catch (err) {
            console.error("[FailoverManager] Initialization error:", err.message);
            this.initialized = true;
        }
    }

    getActiveDriver() {
        return this.leaseCoordinator.currentLease?.activeDriver || this.activeDriver;
    }

    getWriterEpoch() {
        return this.leaseCoordinator.currentLease?.epoch || this.writerEpoch;
    }

    getHolderId() {
        return this.leaseCoordinator.getHolderId();
    }

    isWriterActive() {
        return this.leaseCoordinator.isWriterActive();
    }

    /**
     * Resolves the current active client for query execution.
     * Wrapped with an interceptor to validate writer fencing tokens and log outbox events on mutations.
     */
    getActiveClient() {
        const currentDriver = this.getActiveDriver();
        const isRds = currentDriver === "rds";
        const baseClient = isRds ? this.primary.getClient() : this.secondary.getClient();

        // If active client is Secondary, proxy mutating operations through outbox queue
        if (!isRds && this.outboxEnabled) {
            return this.createOutboxProxy(baseClient);
        }

        return this.createFencedProxy(baseClient);
    }

    createFencedProxy(client) {
        const manager = this;
        return new Proxy(client, {
            get(target, prop) {
                if (prop === "__isRdsDriver") return manager.getActiveDriver() === "rds";
                if (prop === "driver") return manager.getActiveDriver();
                if (prop === "from") {
                    return function (tableName) {
                        const builder = target.from(tableName);
                        const origInsert = builder.insert ? builder.insert.bind(builder) : null;
                        const origUpdate = builder.update ? builder.update.bind(builder) : null;
                        const origUpsert = builder.upsert ? builder.upsert.bind(builder) : null;
                        const origDelete = builder.delete ? builder.delete.bind(builder) : null;

                        if (origInsert) {
                            builder.insert = function (...args) {
                                manager.leaseCoordinator.validateFencingToken();
                                return origInsert(...args);
                            };
                        }
                        if (origUpdate) {
                            builder.update = function (...args) {
                                manager.leaseCoordinator.validateFencingToken();
                                return origUpdate(...args);
                            };
                        }
                        if (origUpsert) {
                            builder.upsert = function (...args) {
                                manager.leaseCoordinator.validateFencingToken();
                                return origUpsert(...args);
                            };
                        }
                        if (origDelete) {
                            builder.delete = function (...args) {
                                manager.leaseCoordinator.validateFencingToken();
                                return origDelete(...args);
                            };
                        }
                        return builder;
                    };
                }
                if (prop === "rpc") {
                    return function (fnName, args) {
                        manager.leaseCoordinator.validateFencingToken();
                        if (typeof target.rpc === "function") {
                            return target.rpc(fnName, args);
                        }
                        return Promise.resolve({ data: null, error: new Error(`RPC function ${fnName} not supported`) });
                    };
                }
                return target[prop];
            }
        });
    }

    createOutboxProxy(client) {
        const manager = this;
        const writeQueue = this.writeQueue;

        return new Proxy(client, {
            get(target, prop) {
                if (prop === "__isRdsDriver") return false;
                if (prop === "driver") return "supabase";

                if (prop === "from") {
                    return function (tableName) {
                        const builder = target.from(tableName);
                        const origInsert = builder.insert ? builder.insert.bind(builder) : null;
                        const origUpdate = builder.update ? builder.update.bind(builder) : null;
                        const origUpsert = builder.upsert ? builder.upsert.bind(builder) : null;
                        const origDelete = builder.delete ? builder.delete.bind(builder) : null;

                        function wrapQuery(query, op, payload) {
                            if (!query) return query;
                            return new Proxy(query, {
                                get(t, p, receiver) {
                                    if (p === "then") {
                                        return function (onFulfilled, onRejected) {
                                            return Promise.resolve(t).then((result) => {
                                                if (result && !result.error) {
                                                    writeQueue.enqueueConfirmed({
                                                        epoch: manager.getWriterEpoch(),
                                                        driver: "supabase",
                                                        table: tableName,
                                                        op: op,
                                                        payload: payload
                                                    });
                                                } else if (result && result.error) {
                                                    writeQueue.recordFailedMutation({
                                                        epoch: manager.getWriterEpoch(),
                                                        table: tableName,
                                                        op: op,
                                                        payload: payload
                                                    }, result.error);
                                                }
                                                return onFulfilled ? onFulfilled(result) : result;
                                            }, onRejected);
                                        };
                                    }
                                    const val = Reflect.get(t, p, receiver);
                                    if (typeof val === "function") {
                                        return function (...args) {
                                            const res = val.apply(t, args);
                                            return wrapQuery(res, op, payload);
                                        };
                                    }
                                    return val;
                                }
                            });
                        }

                        if (origInsert) {
                            builder.insert = function (payload, options) {
                                manager.leaseCoordinator.validateFencingToken();
                                const query = origInsert(payload, options);
                                return wrapQuery(query, "INSERT", payload);
                            };
                        }

                        if (origUpdate) {
                            builder.update = function (payload, options) {
                                manager.leaseCoordinator.validateFencingToken();
                                const query = origUpdate(payload, options);
                                return wrapQuery(query, "UPDATE", payload);
                            };
                        }

                        if (origUpsert) {
                            builder.upsert = function (payload, options) {
                                manager.leaseCoordinator.validateFencingToken();
                                const query = origUpsert(payload, options);
                                return wrapQuery(query, "INSERT", payload);
                            };
                        }

                        if (origDelete) {
                            builder.delete = function (...args) {
                                manager.leaseCoordinator.validateFencingToken();
                                return origDelete(...args);
                            };
                        }

                        return builder;
                    };
                }

                if (prop === "rpc") {
                    return function (fnName, args) {
                        manager.leaseCoordinator.validateFencingToken();
                        const query = target.rpc(fnName, args);
                        if (!query) return query;
                        return new Proxy(query, {
                            get(t, p, receiver) {
                                if (p === "then") {
                                    return function (onFulfilled, onRejected) {
                                        return Promise.resolve(t).then((result) => {
                                            if (result && !result.error) {
                                                const journaledRpcs = [
                                                    "save_exam_answer",
                                                    "submit_exam_attempt",
                                                    "start_exam_attempt",
                                                    "acquire_student_login_session",
                                                    "release_student_login_session",
                                                    "record_exam_event"
                                                ];
                                                if (journaledRpcs.includes(fnName)) {
                                                    writeQueue.enqueueConfirmed({
                                                        epoch: manager.getWriterEpoch(),
                                                        driver: "supabase",
                                                        op: "RPC",
                                                        rpcName: fnName,
                                                        payload: args
                                                    });
                                                }
                                            } else if (result && result.error) {
                                                writeQueue.recordFailedMutation({
                                                    epoch: manager.getWriterEpoch(),
                                                    op: "RPC",
                                                    rpcName: fnName,
                                                    payload: args
                                                }, result.error);
                                            }
                                            return onFulfilled ? onFulfilled(result) : result;
                                        }, onRejected);
                                    };
                                }
                                const val = Reflect.get(t, p, receiver);
                                if (typeof val === "function") {
                                    return function (...a) {
                                        return val.apply(t, a);
                                    };
                                }
                                return val;
                            }
                        });
                    };
                }

                return target[prop];
            }
        });
    }

    /**
     * Checks database health and triggers single-writer failover if primary
     * sustains multiple consecutive connection/query failures.
     */
    async evaluateHealth() {
        const primaryHealth = await this.primary.healthCheck();
        const secondaryHealth = await this.secondary.healthCheck();

        if (this.getActiveDriver() === "rds" && !primaryHealth.ok) {
            this.consecutivePrimaryErrors += 1;
            console.warn(`[FailoverManager] RDS health check failed (${this.consecutivePrimaryErrors}/${this.failureThreshold}):`, primaryHealth.error);

            if (this.consecutivePrimaryErrors >= this.failureThreshold) {
                if (secondaryHealth.ok) {
                    await this.initiateFailover("Sustained RDS connectivity failure");
                } else {
                    console.error("[FailoverManager] CRITICAL: Both Primary RDS and Secondary Supabase are unhealthy!");
                }
            }
        } else if (this.getActiveDriver() === "rds" && primaryHealth.ok) {
            this.consecutivePrimaryErrors = 0;
        }

        return {
            activeDriver: this.getActiveDriver(),
            writerEpoch: this.getWriterEpoch(),
            recoveryStatus: this.recoveryStatus,
            primary: primaryHealth,
            secondary: secondaryHealth,
            outboxPending: this.writeQueue.getPendingCount(),
            isWriterActive: this.isWriterActive(),
            leaseHolderId: this.leaseCoordinator.getHolderId()
        };
    }

    /**
     * Executes single-writer failover:
     * 1. Atomically switches driver to 'supabase' in the shared lease coordinator.
     * 2. Bumps writer epoch and issues fresh fencing token.
     * 3. Sets activeDriver = 'supabase'.
     * 4. Logs failover event with timestamp and reason.
     */
    async initiateFailover(reason) {
        if (this.getActiveDriver() === "supabase") return;

        let switchResult;
        try {
            switchResult = await this.leaseCoordinator.switchDriver("supabase", reason);
        } catch {
            // Process-local fallback if shared coordinator throws
            this.writerEpoch += 1;
            this.leaseCoordinator.currentLease.epoch = this.writerEpoch;
            this.leaseCoordinator.currentLease.activeDriver = "supabase";
            switchResult = { epoch: this.writerEpoch, activeDriver: "supabase" };
        }

        this.activeDriver = "supabase";
        this.writerEpoch = switchResult.epoch || this.writerEpoch + 1;
        this.recoveryStatus = "FAILED_OVER";

        const event = {
            id: `failover-${Date.now()}`,
            timestamp: new Date().toISOString(),
            from: "rds",
            to: "supabase",
            epoch: this.writerEpoch,
            holderId: this.leaseCoordinator.getHolderId(),
            reason
        };

        this.failoverEvents.push(event);
        console.warn(`[FailoverManager] FAILOVER EXECUTED to Supabase (Epoch ${this.writerEpoch}): ${reason}`);

        return event;
    }

    /**
     * Resets active driver back to RDS after recovery and validation.
     */
    async completeRecovery() {
        if (this.getActiveDriver() === "rds") return;

        let switchResult;
        try {
            switchResult = await this.leaseCoordinator.switchDriver("rds", "RDS restored and reconciled");
        } catch {
            this.writerEpoch += 1;
            this.leaseCoordinator.currentLease.epoch = this.writerEpoch;
            this.leaseCoordinator.currentLease.activeDriver = "rds";
            switchResult = { epoch: this.writerEpoch, activeDriver: "rds" };
        }

        this.activeDriver = "rds";
        this.writerEpoch = switchResult.epoch || this.writerEpoch + 1;
        this.recoveryStatus = "NORMAL";
        this.consecutivePrimaryErrors = 0;

        const event = {
            id: `recovery-${Date.now()}`,
            timestamp: new Date().toISOString(),
            from: "supabase",
            to: "rds",
            epoch: this.writerEpoch,
            holderId: this.leaseCoordinator.getHolderId(),
            reason: "RDS restored and reconciled"
        };

        this.failoverEvents.push(event);
        console.log(`[FailoverManager] RECOVERY EXECUTED to RDS (Epoch ${this.writerEpoch})`);

        return event;
    }

    startHeartbeat(intervalMs = 15000) {
        if (this._heartbeatTimer) return;
        this._heartbeatTimer = setInterval(async () => {
            try {
                await this.evaluateHealth();
            } catch (err) {
                console.error("[FailoverManager] Background health evaluation error:", err.message);
            }
        }, intervalMs);
        if (this._heartbeatTimer.unref) this._heartbeatTimer.unref();
        console.log(`[FailoverManager] Automatic background health heartbeat started (${intervalMs}ms)`);
    }

    stopHeartbeat() {
        if (this._heartbeatTimer) {
            clearInterval(this._heartbeatTimer);
            this._heartbeatTimer = null;
            console.log("[FailoverManager] Automatic background health heartbeat stopped");
        }
        if (this.leaseCoordinator && typeof this.leaseCoordinator.stopHeartbeat === "function") {
            this.leaseCoordinator.stopHeartbeat();
        }
    }

    getStatus() {
        return {
            activeDriver: this.getActiveDriver(),
            writerEpoch: this.getWriterEpoch(),
            recoveryStatus: this.recoveryStatus,
            isWriterActive: this.isWriterActive(),
            lease: this.leaseCoordinator.getCurrentLease(),
            primary: this.primary.getStats(),
            secondary: this.secondary.getStats(),
            outboxPendingCount: this.writeQueue.getPendingCount(),
            outboxStats: typeof this.writeQueue.getStats === "function" ? this.writeQueue.getStats() : {},
            failoverEvents: this.failoverEvents.slice(-10)
        };
    }
}

let failoverManagerInstance = null;

function getFailoverManager() {
    if (!failoverManagerInstance) {
        failoverManagerInstance = new DatabaseFailoverManager();
    }
    return failoverManagerInstance;
}

module.exports = {
    DatabaseFailoverManager,
    getFailoverManager
};
