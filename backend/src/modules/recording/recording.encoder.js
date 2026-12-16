/**
 * Media Segmentation & Container Finalization Engine (`werift` + `ffmpeg` / `ffprobe`).
 *
 * Uses `werift/nonstandard` `MediaRecorder` to capture RTP streams into short
 * segmented WebM files (60-120s in production, configurable shorter windows
 * in automated tests), triggers PLI keyframes cleanly on rotation, and
 * normalizes container timestamps/cues via zero-transcoding `ffmpeg -c copy`.
 */
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");
const { mkdtemp, unlink, rm, stat } = require("node:fs/promises");
const { MediaRecorder } = require("werift/nonstandard");

function resolveRecordingTmpBase() {
    if (process.env.RECORDING_TMP_DIR) {
        return path.resolve(process.env.RECORDING_TMP_DIR);
    }
    if (process.platform === "win32" && __dirname.toLowerCase().startsWith("d:")) {
        return path.resolve(__dirname, "../../../../.tmp-gtst-rec-work");
    }
    return path.join(os.tmpdir(), "gtst-rec-work");
}

function execMediaCli(bin, args, timeoutMs = 45000) {
    return new Promise((resolve, reject) => {
        const proc = spawn(bin, args, { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
        let stdout = "";
        let stderr = "";
        const timer = setTimeout(() => {
            try { proc.kill("SIGKILL"); } catch {}
            reject(new Error(`${bin} timed out after ${timeoutMs}ms`));
        }, timeoutMs);
        proc.stdout.on("data", (c) => { stdout += c.toString("utf8"); });
        proc.stderr.on("data", (c) => { stderr += c.toString("utf8"); });
        proc.on("error", (err) => {
            clearTimeout(timer);
            reject(err);
        });
        proc.on("close", (code) => {
            clearTimeout(timer);
            if (code !== 0) {
                reject(new Error(`${bin} exited ${code}: ${stderr.slice(-400)}`));
                return;
            }
            resolve({ stdout, stderr });
        });
    });
}

async function finalizeWebmWithFfmpeg(rawPath, finalPath) {
    await execMediaCli("ffmpeg", ["-y", "-i", rawPath, "-c", "copy", finalPath], 45000);
    const probe = await execMediaCli(
        "ffprobe",
        ["-v", "error", "-show_format", "-show_streams", "-print_format", "json", finalPath],
        20000
    );
    const parsed = JSON.parse(probe.stdout || "{}");
    const st = await stat(finalPath);
    const durationSec = Number(parsed.format?.duration || 0);
    return {
        filePath: finalPath,
        fileSizeBytes: st.size,
        durationMs: Math.max(0, Math.round(durationSec * 1000)),
        codecInfo: {
            format: parsed.format?.format_name || "webm",
            streams: (parsed.streams || []).map((s) => ({
                codecType: s.codec_type,
                codecName: s.codec_name,
                width: s.width || null,
                height: s.height || null,
                sampleRate: s.sample_rate ? Number(s.sample_rate) : null
            }))
        }
    };
}

class TrackSegmentRecorder {
    /**
     * Manages continuous segmented WebM recording for a single logical track pipeline
     * (`camera` optionally muxed with `microphone`, or standalone `screen`).
     */
    constructor({
        recordingId,
        trackType,
        tracks,
        transceivers = [],
        width = 640,
        height = 480,
        segmentDurationMs = Number(process.env.RECORDING_SEGMENT_DURATION_MS || 60000),
        initialSequence = 1,
        onSegmentReady,
        onGapOrError
    }) {
        this.recordingId = recordingId;
        this.trackType = trackType;
        this.tracks = tracks.filter(Boolean);
        this.transceivers = transceivers.filter(Boolean);
        this.width = width;
        this.height = height;
        this.segmentDurationMs = Math.max(2500, Math.min(180000, segmentDurationMs));
        this.fileSeq = Math.max(1, initialSequence);
        this.emitSequence = Math.max(1, initialSequence);
        this.onSegmentReady = onSegmentReady;
        this.onGapOrError = onGapOrError;

        this.workDir = null;
        this.currentRecorder = null;
        this.currentRawPath = null;
        this.currentStartedAt = null;
        this.currentSequence = this.sequence;
        this.rotateTimer = null;
        this.pliTimer = null;
        this.stopped = false;
        this.rotating = false;
        this.finalizeChain = Promise.resolve();
    }

    requestKeyframes() {
        for (const tr of this.transceivers) {
            const track = tr?.receiver?.track || this.tracks.find((t) => t.kind === "video");
            const ssrc = track?.ssrc || tr?.receiver?.ssrc || null;
            if (track?.kind === "video" && ssrc && typeof tr?.receiver?.sendRtcpPLI === "function") {
                tr.receiver.sendRtcpPLI(ssrc).catch(() => {});
            }
        }
    }

    async start() {
        const base = resolveRecordingTmpBase();
        await require("node:fs/promises").mkdir(base, { recursive: true });
        this.workDir = await mkdtemp(path.join(base, `${this.recordingId.slice(0, 8)}-${this.trackType}-`));
        await this.openNextSegment();
        this.requestKeyframes();

        // Send two quick follow-up PLIs during initial track warm-up so MediaRecorder gets an immediate IDR frame
        for (const delayMs of [600, 1500]) {
            const t = setTimeout(() => {
                if (!this.stopped) this.requestKeyframes();
            }, delayMs);
            if (typeof t.unref === "function") t.unref();
        }

        this.pliTimer = setInterval(() => {
            if (!this.stopped) this.requestKeyframes();
        }, 4000);
        if (typeof this.pliTimer.unref === "function") this.pliTimer.unref();

        this.rotateTimer = setInterval(() => {
            void this.rotateSegment();
        }, this.segmentDurationMs);
        if (typeof this.rotateTimer.unref === "function") this.rotateTimer.unref();
    }

    async openNextSegment() {
        if (this.stopped || !this.workDir) return;
        const seq = this.fileSeq++;
        const rawPath = path.join(this.workDir, `raw-${String(seq).padStart(6, "0")}.webm`);
        const recorder = new MediaRecorder({
            path: rawPath,
            tracks: this.tracks,
            width: this.width,
            height: this.height,
            disableNtp: false,
            lipsync: { startTimeout: 2500 }
        });
        recorder.onError?.subscribe?.((err) => {
            this.onGapOrError?.(err, { trackType: this.trackType, sequence: seq });
        });
        this.currentRecorder = recorder;
        this.currentRawPath = rawPath;
        this.currentSequence = seq;
        this.currentStartedAt = new Date().toISOString();
    }

    async rotateSegment() {
        if (this.stopped || this.rotating || !this.currentRecorder) return;
        this.rotating = true;
        try {
            const oldRecorder = this.currentRecorder;
            const oldRawPath = this.currentRawPath;
            const oldStartedAt = this.currentStartedAt;
            const oldSeq = this.currentSequence;

            // Open the next segment immediately and trigger PLI so rotation gap stays minimal
            await this.openNextSegment();
            this.requestKeyframes();

            const endedAt = new Date().toISOString();
            await oldRecorder.stop().catch(() => {});
            this.scheduleFinalize(oldRawPath, oldStartedAt, endedAt, oldSeq);
        } catch (err) {
            this.onGapOrError?.(err, { trackType: this.trackType, phase: "rotate" });
        } finally {
            this.rotating = false;
        }
    }

    scheduleFinalize(rawPath, startedAt, endedAt, sequence) {
        this.finalizeChain = this.finalizeChain
            .catch(() => {})
            .then(async () => {
                const rawStat = await stat(rawPath).catch(() => null);
                if (!rawStat || rawStat.size < 256) {
                    await unlink(rawPath).catch(() => {});
                    return;
                }
                const finalPath = rawPath.replace("raw-", "final-");
                try {
                    const meta = await finalizeWebmWithFfmpeg(rawPath, finalPath);
                    if (!meta || (meta.fileSizeBytes < 512 && meta.durationMs === 0)) {
                        return;
                    }
                    const assignedSequence = this.emitSequence++;
                    await this.onSegmentReady?.({
                        recordingId: this.recordingId,
                        trackType: this.trackType,
                        segmentSequence: assignedSequence,
                        startedAt,
                        endedAt,
                        ...meta
                    });
                } finally {
                    await unlink(rawPath).catch(() => {});
                    await unlink(finalPath).catch(() => {});
                }
            })
            .catch((err) => {
                this.onGapOrError?.(err, { trackType: this.trackType, sequence, phase: "finalize" });
            });
    }

    async stop() {
        if (this.stopped) {
            await this.finalizeChain;
            return;
        }
        this.stopped = true;
        if (this.rotateTimer) clearInterval(this.rotateTimer);
        if (this.pliTimer) clearInterval(this.pliTimer);
        this.rotateTimer = null;
        this.pliTimer = null;

        if (this.currentRecorder) {
            const oldRecorder = this.currentRecorder;
            const oldRawPath = this.currentRawPath;
            const oldStartedAt = this.currentStartedAt;
            const oldSeq = this.currentSequence;
            this.currentRecorder = null;
            await oldRecorder.stop().catch(() => {});
            this.scheduleFinalize(oldRawPath, oldStartedAt, new Date().toISOString(), oldSeq);
        }

        await this.finalizeChain;
        if (this.workDir) {
            await rm(this.workDir, { recursive: true, force: true }).catch(() => {});
        }
    }
}

module.exports = {
    TrackSegmentRecorder,
    finalizeWebmWithFfmpeg,
    execMediaCli,
    resolveRecordingTmpBase
};
