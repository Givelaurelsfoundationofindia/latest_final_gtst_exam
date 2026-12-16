const { Server } = require("socket.io");
const jwt = require("jsonwebtoken");
const examSupabase = require("../config/examSupabase");
const { isUuid } = require("../utils/validation");

let ioInstance = null;
const activeEmitters = new Set();

function extractBearerToken(raw) {
    if (!raw || typeof raw !== "string") return null;
    const parts = raw.trim().split(/\s+/);
    if (parts.length === 2 && parts[0].toLowerCase() === "bearer") return parts[1];
    return raw.trim() || null;
}

function defaultCorsAllow(origin, callback) {
    if (!origin) return callback(null, true);
    const IS_PRODUCTION = process.env.NODE_ENV === "production";
    const ALLOWED_ORIGIN_PATTERN = /^https?:\/\/(localhost|127\.0\.0\.1|10(\.\d{1,3}){3}|172\.(1[6-9]|2\d|3[01])(\.\d{1,3}){2}|192\.168(\.\d{1,3}){2}):5173$/;
    const ADMIN_ALLOWED_ORIGINS = (process.env.ADMIN_ALLOWED_ORIGINS || "").split(",").map((s) => s.trim()).filter(Boolean);
    const STUDENT_ALLOWED_ORIGINS = (process.env.STUDENT_ALLOWED_ORIGINS || "").split(",").map((s) => s.trim()).filter(Boolean);
    if (
        (!IS_PRODUCTION && ALLOWED_ORIGIN_PATTERN.test(origin)) ||
        ADMIN_ALLOWED_ORIGINS.includes(origin) ||
        STUDENT_ALLOWED_ORIGINS.includes(origin)
    ) {
        return callback(null, true);
    }
    return callback(new Error("Not allowed by CORS"));
}

async function authenticateSocket(socket, next) {
    try {
        const rawAuth = socket.handshake.auth?.token || socket.handshake.headers?.authorization;
        const token = extractBearerToken(rawAuth);
        if (!token) return next(new Error("Authentication required"));

        const decodedUnverified = jwt.decode(token);
        const explicitRole = socket.handshake.auth?.role;
        const looksAdmin = explicitRole === "admin"
            || decodedUnverified?.typ === "admin"
            || decodedUnverified?.type === "admin"
            || isUuid(decodedUnverified?.adminId);

        if (looksAdmin) {
            const payload = jwt.verify(token, process.env.ADMIN_JWT_SECRET, { algorithms: ["HS256"] });
            const resolvedAdminId = payload?.adminId || payload?.id;
            const validTyp = (payload?.typ === undefined || payload?.typ === "admin")
                && (payload?.type === undefined || payload?.type === "admin");
            if (!validTyp || payload?.candidateId !== undefined || !isUuid(resolvedAdminId)) {
                return next(new Error("Invalid admin session"));
            }
            const { data: admin, error } = await examSupabase
                .from("admin_users")
                .select("id, name, email, role, is_active")
                .eq("id", resolvedAdminId)
                .maybeSingle();
            if (error || !admin || !admin.is_active) {
                return next(new Error("Admin account inactive"));
            }
            socket.data = {
                role: "admin",
                adminId: admin.id,
                adminName: admin.name || admin.email || "Admin",
                email: admin.email
            };
            return next();
        }

        const payload = jwt.verify(token, process.env.STUDENT_JWT_SECRET, { algorithms: ["HS256"] });
        if (
            (payload?.typ !== undefined && payload?.typ !== "student")
            || payload?.adminId !== undefined
            || !isUuid(payload?.candidateId)
            || !isUuid(payload?.loginSessionId)
        ) {
            return next(new Error("Invalid student session"));
        }
        const { data: active, error } = await examSupabase.rpc("assert_exam_login_session", {
            p_candidate_id: payload.candidateId,
            p_login_session_id: payload.loginSessionId
        });
        if (error || active !== true) {
            return next(new Error("Student session expired or replaced"));
        }

        socket.data = {
            role: "student",
            candidateId: payload.candidateId,
            loginSessionId: payload.loginSessionId,
            registrationId: payload.registrationId || null,
            studentClass: payload.studentClass || null,
            tabId: typeof socket.handshake.auth?.tabId === "string"
                ? socket.handshake.auth.tabId.slice(0, 64)
                : null
        };
        return next();
    } catch {
        return next(new Error("Invalid authentication token"));
    }
}

function initSocketServer(httpServer, { corsOrigin = defaultCorsAllow } = {}) {
    if (ioInstance) return ioInstance;

    const io = new Server(httpServer, {
        path: "/socket.io",
        cors: {
            origin: corsOrigin,
            methods: ["GET", "POST"],
            credentials: true
        },
        pingInterval: 25000,
        pingTimeout: 20000
    });

    const proctoringNs = io.of("/proctoring");
    proctoringNs.use(authenticateSocket);

    proctoringNs.on("connection", async (socket) => {
        if (socket.data.role === "admin") {
            socket.join("admins:all");

            socket.on("admin:watch_exam", (payload = {}, ack) => {
                if (socket.data.role !== "admin") {
                    ack?.({ ok: false, message: "Forbidden" });
                    return;
                }
                const examId = payload?.examId;
                if (examId === "all") {
                    socket.join("exam:all:admins");
                    ack?.({ ok: true, room: "exam:all:admins" });
                    return;
                }
                if (!isUuid(examId)) {
                    ack?.({ ok: false, message: "Valid examId required" });
                    return;
                }
                const room = `exam:${examId}:admins`;
                socket.join(room);
                ack?.({ ok: true, room });
            });

            socket.on("admin:unwatch_exam", (payload = {}) => {
                if (socket.data.role !== "admin") return;
                if (isUuid(payload?.examId)) socket.leave(`exam:${payload.examId}:admins`);
            });
            return;
        }

        // Student connection: join personal candidate room & detect multiple concurrent sockets
        const studentRoom = `student:${socket.data.candidateId}`;
        try {
            const peers = await proctoringNs.in(studentRoom).fetchSockets();
            const conflictingPeers = peers.filter((p) => {
                if (p.id === socket.id) return false;
                if (!socket.data.tabId || !p.data?.tabId) return true;
                return p.data.tabId !== socket.data.tabId || p.data.loginSessionId !== socket.data.loginSessionId;
            });
            if (conflictingPeers.length > 0) {
                const conflictPayload = {
                    candidateId: socket.data.candidateId,
                    detectedAt: new Date().toISOString(),
                    activeConnections: conflictingPeers.length + 1
                };
                for (const peer of conflictingPeers) {
                    peer.emit("exam:session_conflict", conflictPayload);
                }
                emitToExamAdmins("all", "proctoring:multiple_session", conflictPayload);
            }
        } catch {
            // Non-blocking
        }

        socket.join(studentRoom);

        socket.on("admin:watch_exam", (_payload, ack) => {
            if (typeof ack === "function") ack({ ok: false, message: "Forbidden" });
        });

        socket.on("student:bind_session", async (payload = {}, ack) => {
            if (socket.data.role !== "student") return;
            const sessionId = payload?.sessionId;
            if (!isUuid(sessionId)) {
                ack?.({ ok: false, message: "Invalid sessionId" });
                return;
            }
            const { data: sessionRow } = await examSupabase
                .from("exam_sessions")
                .select("id, candidate_id, exam_id")
                .eq("id", sessionId)
                .maybeSingle();
            if (!sessionRow || sessionRow.candidate_id !== socket.data.candidateId) {
                ack?.({ ok: false, message: "Forbidden" });
                return;
            }
            socket.data.sessionId = sessionRow.id;
            socket.data.examId = sessionRow.exam_id;
            socket.join(`session:${sessionRow.id}`);
            ack?.({ ok: true });
        });
    });

    ioInstance = io;
    return io;
}

function recordInternalEmit(channel, room, event, payload) {
    for (const listener of activeEmitters) {
        try {
            listener({ channel, room, event, payload });
        } catch {
            // Ignore observer errors
        }
    }
}

function emitToStudent(candidateId, event, payload) {
    if (!candidateId) return;
    const room = `student:${candidateId}`;
    recordInternalEmit("student", room, event, payload);
    if (ioInstance) {
        ioInstance.of("/proctoring").to(room).emit(event, payload);
    }
}

function emitToExamAdmins(examId, event, payload) {
    const targetRooms = ["admins:all"];
    if (examId && examId !== "all" && isUuid(examId)) {
        targetRooms.push(`exam:${examId}:admins`);
    }
    recordInternalEmit("admin", targetRooms.join(","), event, payload);
    if (ioInstance) {
        const ns = ioInstance.of("/proctoring");
        for (const room of targetRooms) {
            ns.to(room).emit(event, payload);
        }
    }
}

function onRealtimeEmit(listener) {
    activeEmitters.add(listener);
    return () => activeEmitters.delete(listener);
}

async function closeSocketServer() {
    if (!ioInstance) return;
    const current = ioInstance;
    ioInstance = null;
    await new Promise((resolve) => current.close(() => resolve()));
}

module.exports = {
    initSocketServer,
    emitToStudent,
    emitToExamAdmins,
    onRealtimeEmit,
    closeSocketServer
};
