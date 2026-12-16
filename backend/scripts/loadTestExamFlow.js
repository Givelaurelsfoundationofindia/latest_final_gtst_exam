/**
 * Stage 9: Concurrent Exam Flow Load Benchmark Harness
 *
 * Tests realistic read/write/answer/submit/readiness endpoints across
 * 100 / 250 / 500 / 750 / 1000 virtual students without hardcoding claims.
 *
 * Usage:
 *   BASE_URL=https://13.235.49.247.sslip.io \
 *   STUDENT_JWT_SECRET=<test-secret> \
 *   node scripts/loadTestExamFlow.js --users=100 --questions=5
 */

const crypto = require("crypto");
const jwt = require("jsonwebtoken");

function parseArgs() {
    const out = { users: 100, questions: 3, staggerMs: 25 };
    for (const arg of process.argv.slice(2)) {
        const [k, v] = arg.split("=");
        if (k === "--users") out.users = Number(v) || 100;
        if (k === "--questions") out.questions = Number(v) || 3;
        if (k === "--stagger-ms") out.staggerMs = Number(v) || 0;
    }
    return out;
}

function percentile(sorted, p) {
    if (!sorted.length) return 0;
    const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
    return sorted[idx];
}

function summarizeLatencies(samples) {
    const sorted = [...samples].sort((a, b) => a - b);
    const total = sorted.reduce((acc, v) => acc + v, 0);
    return {
        count: sorted.length,
        avgMs: sorted.length ? Math.round((total / sorted.length) * 100) / 100 : 0,
        p50Ms: percentile(sorted, 50),
        p95Ms: percentile(sorted, 95),
        p99Ms: percentile(sorted, 99),
        maxMs: sorted.length ? sorted[sorted.length - 1] : 0
    };
}

async function timedFetch(url, options) {
    const start = performance.now();
    try {
        const res = await fetch(url, options);
        const body = await res.json().catch(() => ({}));
        return { ok: res.ok, status: res.status, ms: Math.round(performance.now() - start), body };
    } catch (err) {
        return { ok: false, status: 0, ms: Math.round(performance.now() - start), error: err.message };
    }
}

async function simulateHealthOnlyUser(baseUrl, stats) {
    const r1 = await timedFetch(`${baseUrl}/api/exam/branding`);
    stats.all.push(r1.ms);
    if (!r1.ok) stats.errors.push(`branding:${r1.status}`);
    const r2 = await timedFetch(`${baseUrl}/api/ready`);
    stats.all.push(r2.ms);
    if (!r2.ok) stats.errors.push(`ready:${r2.status}`);
}

async function simulateStudentExamUser({ baseUrl, candidate, token, questions, stats }) {
    const headers = {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`
    };

    const startRes = await timedFetch(`${baseUrl}/api/exam/session/start`, {
        method: "POST",
        headers
    });
    stats.all.push(startRes.ms);
    stats.questionLoad.push(startRes.ms);
    if (!startRes.ok || !startRes.body?.session?.id) {
        stats.errors.push(`start:${candidate.id}:${startRes.status}:${startRes.body?.message || ""}`);
        return;
    }

    const sessionId = startRes.body.session.id;
    let currentQ = await timedFetch(`${baseUrl}/api/exam/current-question`, { headers });
    stats.all.push(currentQ.ms);
    stats.questionLoad.push(currentQ.ms);
    if (!currentQ.ok) {
        stats.errors.push(`current:${candidate.id}:${currentQ.status}`);
        return;
    }

    let question = currentQ.body?.question;
    for (let i = 0; i < questions && question; i += 1) {
        const draftRes = await timedFetch(`${baseUrl}/api/exam/answers/draft`, {
            method: "POST",
            headers,
            body: JSON.stringify({
                sessionId,
                questionId: question.id,
                selectedOption: "B",
                clientSeq: i * 2 + 1
            })
        });
        stats.all.push(draftRes.ms);
        stats.answerSave.push(draftRes.ms);
        if (!draftRes.ok) stats.errors.push(`draft:${candidate.id}:${draftRes.status}`);

        const saveRes = await timedFetch(`${baseUrl}/api/exam/answers`, {
            method: "POST",
            headers,
            body: JSON.stringify({
                sessionId,
                questionId: question.id,
                selectedOption: "B",
                timeSpentSeconds: 3,
                clientMutationId: crypto.randomUUID()
            })
        });
        stats.all.push(saveRes.ms);
        stats.answerSave.push(saveRes.ms);
        if (!saveRes.ok) {
            stats.errors.push(`answer:${candidate.id}:${saveRes.status}`);
            break;
        }
        stats.answersCommitted += 1;
        if (saveRes.body?.examComplete) break;
        question = saveRes.body?.nextQuestion || null;
    }

    const submitRes = await timedFetch(`${baseUrl}/api/exam/session/submit`, {
        method: "POST",
        headers,
        body: JSON.stringify({ sessionId })
    });
    stats.all.push(submitRes.ms);
    if (!submitRes.ok && submitRes.status !== 403) {
        stats.errors.push(`submit:${candidate.id}:${submitRes.status}`);
    }
}

async function main() {
    const opts = parseArgs();
    const baseUrl = (process.env.BASE_URL || "http://127.0.0.1:5000").replace(/\/+$/, "");
    const studentsFile = process.env.LOAD_TEST_USERS_JSON;
    const jwtSecret = process.env.STUDENT_JWT_SECRET;

    const stats = {
        all: [],
        questionLoad: [],
        answerSave: [],
        answersCommitted: 0,
        errors: []
    };

    let tasks = [];
    if (studentsFile && jwtSecret) {
        const fixtures = JSON.parse(require("fs").readFileSync(studentsFile, "utf8"));
        const slice = Array.from({ length: opts.users }, (_, idx) => fixtures[idx % fixtures.length]);
        tasks = slice.map((item, idx) => async () => {
            if (opts.staggerMs) await new Promise((r) => setTimeout(r, idx * opts.staggerMs));
            const token = jwt.sign(
                {
                    candidateId: item.candidateId,
                    registrationId: item.registrationId,
                    studentClass: item.studentClass,
                    loginSessionId: item.loginSessionId,
                    typ: "student"
                },
                jwtSecret,
                { algorithm: "HS256", expiresIn: "1h" }
            );
            await simulateStudentExamUser({
                baseUrl,
                candidate: item,
                token,
                questions: opts.questions,
                stats
            });
        });
    } else {
        tasks = Array.from({ length: opts.users }, (_, idx) => async () => {
            if (opts.staggerMs) await new Promise((r) => setTimeout(r, idx * Math.min(opts.staggerMs, 5)));
            await simulateHealthOnlyUser(baseUrl, stats);
        });
    }

    const wallStart = Date.now();
    await Promise.all(tasks.map((fn) => fn()));
    const durationMs = Date.now() - wallStart;

    const totalRequests = stats.all.length;
    const errorCount = stats.errors.length;
    const result = {
        targetUrl: baseUrl,
        mode: studentsFile && jwtSecret ? "FULL_EXAM_FLOW" : "PUBLIC_READINESS_SMOKE",
        virtualUsers: opts.users,
        wallDurationMs: durationMs,
        totalRequests,
        errorCount,
        errorRatePercent: totalRequests ? Math.round((errorCount / totalRequests) * 10000) / 100 : 0,
        answersCommitted: stats.answersCommitted,
        overallLatency: summarizeLatencies(stats.all),
        questionLoadLatency: summarizeLatencies(stats.questionLoad),
        answerSaveLatency: summarizeLatencies(stats.answerSave),
        sampleErrors: stats.errors.slice(0, 10)
    };

    console.log(JSON.stringify(result, null, 2));
}

main().catch((err) => {
    console.error("LOAD_TEST_FAILED:", err);
    process.exit(1);
});

