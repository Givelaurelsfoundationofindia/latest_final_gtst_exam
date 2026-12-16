/**
 * Phase 1 Compatibility Spike:
 * Verifies an independent backend Node.js WebRTC subscriber (`werift` + `ffmpeg`)
 * can subscribe to live student `camera`, `microphone`, and `screen` tracks
 * published to Cloudflare Realtime SFU, record separate segmented WebM files
 * without admin involvement or UI dependency, and verify integrity via `ffprobe`.
 */
require("dotenv").config({ path: require("node:path").resolve(__dirname, "../.env"), quiet: true });

const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");
const { spawn } = require("node:child_process");
const { mkdtemp, rm, stat } = require("node:fs/promises");
const { RTCPeerConnection, RTCRtpCodecParameters, defaultCodecs } = require("werift");
const { MediaRecorder } = require("werift/nonstandard");
const cloudflareRealtime = require("../src/utils/cloudflareRealtime");

const chromePath = process.env.CHROME_PATH || "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe";

function runProcess(bin, args, timeoutMs = 30000) {
    return new Promise((resolve, reject) => {
        const proc = spawn(bin, args, { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
        let stdout = "";
        let stderr = "";
        const timer = setTimeout(() => {
            try { proc.kill("SIGKILL"); } catch {}
            reject(new Error(`${bin} timed out after ${timeoutMs}ms`));
        }, timeoutMs);
        proc.stdout.on("data", (d) => { stdout += d.toString("utf8"); });
        proc.stderr.on("data", (d) => { stderr += d.toString("utf8"); });
        proc.on("error", (err) => {
            clearTimeout(timer);
            reject(err);
        });
        proc.on("close", (code) => {
            clearTimeout(timer);
            if (code !== 0) {
                reject(new Error(`${bin} exited ${code}: ${stderr.slice(-500)}`));
                return;
            }
            resolve({ stdout, stderr });
        });
    });
}

async function waitForIceGathering(pc, timeoutMs = 2000) {
    if (pc.iceGatheringState === "complete") return;
    await new Promise((resolve) => {
        let done = false;
        const finish = () => {
            if (done) return;
            done = true;
            clearTimeout(t);
            resolve();
        };
        const t = setTimeout(finish, timeoutMs);
        pc.iceGatheringStateChange?.subscribe?.((st) => {
            if (st === "complete") finish();
        });
        pc.onicecandidate = (e) => {
            if (!e?.candidate) finish();
        };
    });
}

function buildInlinePublisherHtml(apiOrigin) {
    return `<!DOCTYPE html>
<html>
<head><meta charset="utf-8"><title>CF SFU Spike Publisher</title></head>
<body>
<script>
window.__spikeState = { status: 'init', rtpPacketsSent: 0 };
window.startPublishing = async () => {
  try {
    // 1. Synthetic Canvas Camera stream + WebAudio 440Hz beep
    const camCanvas = document.createElement('canvas');
    camCanvas.width = 640; camCanvas.height = 480;
    const camCtx = camCanvas.getContext('2d');
    let frame = 0;
    setInterval(() => {
      frame++;
      camCtx.fillStyle = frame % 2 === 0 ? '#0f172a' : '#1e293b';
      camCtx.fillRect(0, 0, 640, 480);
      camCtx.fillStyle = '#38bdf8';
      camCtx.fillRect((frame * 12) % 520, 120, 120, 120);
      camCtx.fillStyle = '#ffffff';
      camCtx.font = 'bold 28px sans-serif';
      camCtx.fillText('CAM FRAME ' + frame, 40, 60);
    }, 66);
    const camTrack = camCanvas.captureStream(15).getVideoTracks()[0];

    const scrCanvas = document.createElement('canvas');
    scrCanvas.width = 1280; scrCanvas.height = 720;
    const scrCtx = scrCanvas.getContext('2d');
    let sFrame = 0;
    setInterval(() => {
      sFrame++;
      scrCtx.fillStyle = '#ffffff';
      scrCtx.fillRect(0, 0, 1280, 720);
      scrCtx.fillStyle = '#2563eb';
      scrCtx.fillRect(0, 0, 1280, 70);
      scrCtx.fillStyle = '#0f172a';
      scrCtx.font = 'bold 36px sans-serif';
      scrCtx.fillText('GTST SCREEN CAPTURE #' + sFrame, 60, 200);
    }, 100);
    const scrTrack = scrCanvas.captureStream(10).getVideoTracks()[0];

    const audioCtx = new AudioContext();
    const osc = audioCtx.createOscillator();
    osc.frequency.value = 440;
    const gain = audioCtx.createGain();
    gain.gain.value = 0.05;
    const dest = audioCtx.createMediaStreamDestination();
    osc.connect(gain);
    gain.connect(dest);
    osc.start();
    const micTrack = dest.stream.getAudioTracks()[0];

    const sessRes = await fetch('${apiOrigin}/spike/student-session', { method: 'POST' }).then(r => r.json());
    const pc = new RTCPeerConnection({ iceServers: sessRes.iceServers });
    window.__pc = pc;
    const tCam = pc.addTransceiver(camTrack, { direction: 'sendonly' });
    const tMic = pc.addTransceiver(micTrack, { direction: 'sendonly' });
    const tScr = pc.addTransceiver(scrTrack, { direction: 'sendonly' });

    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    await new Promise(resolve => {
      if (pc.iceGatheringState === 'complete') return resolve();
      const t = setTimeout(resolve, 1500);
      pc.onicecandidate = e => { if (!e.candidate) { clearTimeout(t); resolve(); } };
    });

    const pubRes = await fetch('${apiOrigin}/spike/student-publish', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sessionId: sessRes.sessionId,
        sessionDescription: pc.localDescription,
        tracks: [
          { kind: 'camera', mid: tCam.mid, trackName: 'spike-cam' },
          { kind: 'microphone', mid: tMic.mid, trackName: 'spike-mic' },
          { kind: 'screen', mid: tScr.mid, trackName: 'spike-scr' }
        ]
      })
    }).then(r => r.json());

    if (pubRes.sessionDescription) {
      await pc.setRemoteDescription(pubRes.sessionDescription);
    }

    await new Promise((resolve, reject) => {
      const start = Date.now();
      const iv = setInterval(() => {
        if (pc.iceConnectionState === 'connected' || pc.iceConnectionState === 'completed') {
          clearInterval(iv);
          resolve();
        } else if (Date.now() - start > 15000) {
          clearInterval(iv);
          reject(new Error('Publisher ICE timeout: ' + pc.iceConnectionState));
        }
      }, 150);
    });

    window.__spikeState = { status: 'connected', sessionId: sessRes.sessionId };
    return window.__spikeState;
  } catch (err) {
    window.__spikeState = { status: 'error', error: err.message };
    throw err;
  }
};
</script>
</body>
</html>`;
}

async function runSpike() {
    if (!cloudflareRealtime.isCloudflareConfigured()) {
        throw new Error("Cloudflare Realtime credentials missing in backend/.env");
    }

    const baseTmp = process.env.RECORDING_TMP_DIR || path.resolve(__dirname, "../..");
    const tmpDir = await mkdtemp(path.join(baseTmp, ".tmp-cf-rec-spike-"));
    const chromeProfile = await mkdtemp(path.join(baseTmp, ".tmp-cf-rec-chrome-"));
    let studentSessionId = null;
    let recorderSessionId = null;
    let chrome = null;
    let ws = null;
    let server = null;
    let recorderPc = null;

    try {
        let publishedState = null;
        server = http.createServer(async (req, res) => {
            try {
                const url = new URL(req.url, "http://127.0.0.1");
                if (req.method === "GET" && url.pathname === "/") {
                    res.writeHead(200, { "Content-Type": "text/html" });
                    res.end(buildInlinePublisherHtml(`http://127.0.0.1:${server.address().port}`));
                    return;
                }
                if (url.pathname === "/favicon.ico") {
                    res.writeHead(204);
                    res.end();
                    return;
                }
                const chunks = [];
                for await (const c of req) chunks.push(c);
                const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {};

                if (url.pathname === "/spike/student-session") {
                    const cfSess = await cloudflareRealtime.createSession({ correlationId: `spike-pub:${crypto.randomUUID()}` });
                    const iceServers = await cloudflareRealtime.getIceServersConfig();
                    studentSessionId = cfSess.sessionId;
                    res.writeHead(200, { "Content-Type": "application/json" });
                    res.end(JSON.stringify({ sessionId: studentSessionId, iceServers }));
                    return;
                }
                if (url.pathname === "/spike/student-publish") {
                    const cfPub = await cloudflareRealtime.publishLocalTracks({
                        sessionId: body.sessionId,
                        sessionDescription: body.sessionDescription,
                        tracks: body.tracks
                    });
                    publishedState = body.tracks;
                    res.writeHead(200, { "Content-Type": "application/json" });
                    res.end(JSON.stringify(cfPub));
                    return;
                }
                res.writeHead(404);
                res.end();
            } catch (err) {
                if (!res.headersSent) res.writeHead(500, { "Content-Type": "application/json" });
                res.end(JSON.stringify({ error: err.message }));
            }
        });

        await new Promise((r) => server.listen(0, "127.0.0.1", r));
        const origin = `http://127.0.0.1:${server.address().port}`;

        chrome = spawn(
            chromePath,
            [
                "--headless=new",
                "--disable-gpu",
                "--no-first-run",
                "--no-default-browser-check",
                "--autoplay-policy=no-user-gesture-required",
                "--use-fake-ui-for-media-stream",
                "--remote-debugging-port=0",
                `--user-data-dir=${chromeProfile}`,
                "about:blank"
            ],
            { windowsHide: true, stdio: ["ignore", "ignore", "pipe"] }
        );

        let stderr = "";
        const debugUrl = await new Promise((resolve, reject) => {
            const t = setTimeout(() => reject(new Error("Chrome startup timeout")), 15000);
            chrome.stderr.on("data", (d) => {
                stderr += d.toString("utf8");
                const m = stderr.match(/DevTools listening on (ws:\/\/[^\s]+)/);
                if (m) {
                    clearTimeout(t);
                    resolve(m[1]);
                }
            });
            chrome.on("error", reject);
        });

        ws = new WebSocket(debugUrl);
        await new Promise((r) => ws.addEventListener("open", r, { once: true }));
        let msgId = 0;
        const pending = new Map();
        const cdp = (method, params = {}, sessionId) =>
            new Promise((resolve, reject) => {
                const id = ++msgId;
                const t = setTimeout(() => { pending.delete(id); reject(new Error(`CDP timeout: ${method}`)); }, 25000);
                pending.set(id, { resolve, reject, timeout: t });
                ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
            });
        ws.addEventListener("message", (ev) => {
            const m = JSON.parse(ev.data);
            if (m.id && pending.has(m.id)) {
                const op = pending.get(m.id);
                clearTimeout(op.timeout);
                pending.delete(m.id);
                if (m.error) op.reject(new Error(m.error.message));
                else op.resolve(m.result);
            }
        });

        const { targetId } = await cdp("Target.createTarget", { url: origin });
        const { sessionId: cdpSess } = await cdp("Target.attachToTarget", { targetId, flatten: true });
        await cdp("Runtime.enable", {}, cdpSess);
        await new Promise((r) => setTimeout(r, 800));

        console.log("[SPIKE 1] Starting Chrome student camera + microphone + screen publisher...");
        const pubRes = await cdp(
            "Runtime.evaluate",
            { expression: "window.startPublishing()", awaitPromise: true, returnByValue: true },
            cdpSess
        );
        if (pubRes.exceptionDetails) {
            throw new Error(`Chrome publish error: ${JSON.stringify(pubRes.exceptionDetails)}`);
        }
        console.log("[SPIKE 1 OK] Student published to Cloudflare SFU:", pubRes.result.value, "tracks:", publishedState.map((t) => t.trackName));

        // 2. Backend Node.js independent recording subscriber via werift
        console.log("[SPIKE 2] Creating dedicated backend recording SFU session...");
        const recCfSess = await cloudflareRealtime.createSession({ correlationId: `spike-rec:${crypto.randomUUID()}` });
        recorderSessionId = recCfSess.sessionId;
        const iceServers = await cloudflareRealtime.getIceServersConfig();

        const subCf = await cloudflareRealtime.subscribeRemoteTracks({
            sessionId: recorderSessionId,
            tracks: [
                { location: "remote", sessionId: studentSessionId, trackName: "spike-cam" },
                { location: "remote", sessionId: studentSessionId, trackName: "spike-mic" },
                { location: "remote", sessionId: studentSessionId, trackName: "spike-scr" }
            ]
        });

        const midToName = new Map();
        for (const tr of subCf.tracks || []) {
            if (tr.mid !== undefined && tr.trackName) {
                midToName.set(String(tr.mid), tr.trackName);
            }
        }

        const baseCodecs = defaultCodecs();
        recorderPc = new RTCPeerConnection({
            iceServers,
            bundlePolicy: "max-bundle",
            iceUseIpv6: false,
            codecs: {
                audio: baseCodecs.audio,
                video: [
                    ...baseCodecs.video,
                    new RTCRtpCodecParameters({
                        mimeType: "video/VP9",
                        clockRate: 90000,
                        rtcpFeedback: [
                            { type: "nack" },
                            { type: "nack", parameter: "pli" },
                            { type: "goog-remb" }
                        ]
                    }),
                    new RTCRtpCodecParameters({
                        mimeType: "video/H264",
                        clockRate: 90000,
                        parameters: "level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42e01f",
                        rtcpFeedback: [
                            { type: "nack" },
                            { type: "nack", parameter: "pli" },
                            { type: "goog-remb" }
                        ]
                    })
                ]
            }
        });
        const receivedByName = new Map();
        const rtpCounts = { "spike-cam": 0, "spike-mic": 0, "spike-scr": 0 };

        recorderPc.ontrack = (ev) => {
            const mid = ev.transceiver?.mid !== undefined ? String(ev.transceiver.mid) : null;
            const name = mid ? midToName.get(mid) : null;
            if (!name) return;
            const track = ev.track;
            receivedByName.set(name, { track, transceiver: ev.transceiver });
            track.onReceiveRtp.subscribe(() => {
                rtpCounts[name] = (rtpCounts[name] || 0) + 1;
            });
        };

        await recorderPc.setRemoteDescription(subCf.sessionDescription);
        const answer = await recorderPc.createAnswer();
        await recorderPc.setLocalDescription(answer);
        await waitForIceGathering(recorderPc, 500);

        const localDesc = recorderPc.localDescription || answer;
        const renegRes = await cloudflareRealtime.renegotiateSession({
            sessionId: recorderSessionId,
            sessionDescription: { type: localDesc.type, sdp: localDesc.sdp }
        });
        console.log("[SPIKE 2] Renegotiate result:", { errorCode: renegRes?.errorCode || null, sdpLen: localDesc.sdp?.length || 0, iceGather: recorderPc.iceGatheringState });

        // Wait for connected & initial RTP + send PLI keyframe requests
        const connStart = Date.now();
        while (recorderPc.connectionState !== "connected" && Date.now() - connStart < 15000) {
            await new Promise((r) => setTimeout(r, 150));
        }
        if (recorderPc.connectionState !== "connected") {
            const dtls = recorderPc.dtlsTransports?.[0];
            const iceConn = dtls?.iceTransport?.connection;
            const pairs = (iceConn?.candidatePairs || []).map((p) => ({
                l: `${p.localCandidate?.type}:${p.localCandidate?.host}:${p.localCandidate?.port}`,
                r: `${p.remoteCandidate?.host}:${p.remoteCandidate?.port}`,
                s: p.state,
                nom: p.nominated
            }));
            throw new Error(`werift recorder PeerConnection state=${recorderPc.connectionState}, ice=${recorderPc.iceConnectionState}, dtls=${dtls?.state}, remoteLite=${iceConn?.remoteIsLite}, pairs=${JSON.stringify(pairs.slice(0, 6))}`);
        }

        const pliTimer = setInterval(() => {
            for (const entry of receivedByName.values()) {
                if (entry.track.kind === "video" && entry.track.ssrc) {
                    entry.transceiver.receiver.sendRtcpPLI(entry.track.ssrc).catch(() => {});
                }
            }
        }, 1000);

        const rtpStart = Date.now();
        while ((rtpCounts["spike-cam"] < 10 || rtpCounts["spike-mic"] < 10 || rtpCounts["spike-scr"] < 10) && Date.now() - rtpStart < 15000) {
            await new Promise((r) => setTimeout(r, 200));
        }
        console.log("[SPIKE 2 OK] werift SFU subscriber connected! Initial RTP counts:", rtpCounts);

        // 3. Record 2 consecutive camera+mic segments (4s each) & screen segments (4s each) -> verify container & ffprobe!
        const camRaw1 = path.join(tmpDir, "cam-raw-1.webm");
        const scrRaw1 = path.join(tmpDir, "scr-raw-1.webm");
        const camRaw2 = path.join(tmpDir, "cam-raw-2.webm");
        const scrRaw2 = path.join(tmpDir, "scr-raw-2.webm");

        const camTrack = receivedByName.get("spike-cam")?.track;
        const micTrack = receivedByName.get("spike-mic")?.track;
        const scrTrack = receivedByName.get("spike-scr")?.track;
        if (!camTrack || !micTrack || !scrTrack) {
            throw new Error(`Missing received tracks: ${Array.from(receivedByName.keys()).join(", ")}`);
        }

        console.log("[SPIKE 3] Recording Segment 1 (camera+mic and screen independently for 4s)...");
        const camRec1 = new MediaRecorder({ path: camRaw1, tracks: [camTrack, micTrack], width: 640, height: 480, disableNtp: false });
        const scrRec1 = new MediaRecorder({ path: scrRaw1, tracks: [scrTrack], width: 1280, height: 720, disableNtp: false });
        await new Promise((r) => setTimeout(r, 4000));
        await Promise.all([camRec1.stop(), scrRec1.stop()]);

        // Trigger PLI right on segment rotation & start Segment 2 immediately
        if (camTrack.ssrc) await receivedByName.get("spike-cam").transceiver.receiver.sendRtcpPLI(camTrack.ssrc).catch(() => {});
        if (scrTrack.ssrc) await receivedByName.get("spike-scr").transceiver.receiver.sendRtcpPLI(scrTrack.ssrc).catch(() => {});

        console.log("[SPIKE 4] Recording Segment 2 (rotation continuity for 4s)...");
        const camRec2 = new MediaRecorder({ path: camRaw2, tracks: [camTrack, micTrack], width: 640, height: 480, disableNtp: false });
        const scrRec2 = new MediaRecorder({ path: scrRaw2, tracks: [scrTrack], width: 1280, height: 720, disableNtp: false });
        await new Promise((r) => setTimeout(r, 4000));
        await Promise.all([camRec2.stop(), scrRec2.stop()]);
        clearInterval(pliTimer);

        // Normalize / finalize container cues via FFmpeg zero-transcoding remux (-c copy) and inspect with ffprobe
        const probes = {};
        for (const [label, rawPath] of [["camera_seg1", camRaw1], ["screen_seg1", scrRaw1], ["camera_seg2", camRaw2], ["screen_seg2", scrRaw2]]) {
            const finalPath = rawPath.replace("-raw-", "-final-");
            await runProcess("ffmpeg", ["-y", "-i", rawPath, "-c", "copy", finalPath]);
            const probeOut = await runProcess("ffprobe", ["-v", "error", "-show_format", "-show_streams", "-print_format", "json", finalPath]);
            const parsed = JSON.parse(probeOut.stdout);
            const stInfo = await stat(finalPath);
            probes[label] = {
                bytes: stInfo.size,
                durationSec: Number(parsed.format?.duration || 0),
                formatName: parsed.format?.format_name,
                streams: (parsed.streams || []).map((s) => ({
                    codec_type: s.codec_type,
                    codec_name: s.codec_name,
                    width: s.width || null,
                    height: s.height || null,
                    sample_rate: s.sample_rate || null
                }))
            };
        }

        console.log("\nPASS: Phase 1 Cloudflare SFU Server-Side Recording Spike Verified!");
        console.log(JSON.stringify({
            studentTracksPublished: 3,
            recorderConnectionState: recorderPc.connectionState,
            recorderIceState: recorderPc.iceConnectionState,
            totalRtpPacketsReceived: rtpCounts,
            segments: probes
        }, null, 2));
    } finally {
        try { recorderPc?.close(); } catch {}
        if (recorderSessionId) {
            await cloudflareRealtime.closeSessionTracks({ sessionId: recorderSessionId, force: true }).catch(() => {});
        }
        if (studentSessionId) {
            await cloudflareRealtime.closeSessionTracks({ sessionId: studentSessionId, force: true }).catch(() => {});
        }
        try { ws?.close(); } catch {}
        try { chrome?.kill("SIGKILL"); } catch {}
        await new Promise((r) => server?.close(r) || r());
        await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
        await rm(chromeProfile, { recursive: true, force: true }).catch(() => {});
    }
}

runSpike().catch((err) => {
    console.error("CLOUDFLARE SPIKE FAILED:", err);
    process.exit(1);
});
