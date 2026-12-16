/**
 * Recording Telemetry & Capacity Metrics Collector.
 */
class RecordingMetricsCollector {
    constructor() {
        this.startedAt = new Date().toISOString();
        this.activePipelines = 0;
        this.activeSfuSubscribers = 0;
        this.segmentsCaptured = 0;
        this.segmentsStaged = 0;
        this.segmentsArchived = 0;
        this.archiveFailures = 0;
        this.failuresByCode = {};
        this.totalCapturedBytes = 0;
        this.totalArchivedBytes = 0;
        this.uploadLatenciesMs = [];
        this.workerRestartsRecovered = 0;
        this.cpuSamplePrev = process.cpuUsage();
        this.cpuSampleTime = Date.now();
    }

    setPipelineCounts({ activePipelines, activeSfuSubscribers }) {
        if (typeof activePipelines === "number") this.activePipelines = activePipelines;
        if (typeof activeSfuSubscribers === "number") this.activeSfuSubscribers = activeSfuSubscribers;
    }

    recordSegmentCaptured(bytes, durationMs = 0) {
        this.segmentsCaptured += 1;
        this.totalCapturedBytes += Number(bytes || 0);
        void durationMs;
    }

    recordSegmentStaged(bytes) {
        this.segmentsStaged += 1;
        void bytes;
    }

    recordSegmentArchived(bytes, latencyMs) {
        this.segmentsArchived += 1;
        this.totalArchivedBytes += Number(bytes || 0);
        if (typeof latencyMs === "number") {
            this.uploadLatenciesMs.push(latencyMs);
            if (this.uploadLatenciesMs.length > 200) this.uploadLatenciesMs.shift();
        }
    }

    recordArchiveFailure(code) {
        this.archiveFailures += 1;
        const k = String(code || "UNKNOWN");
        this.failuresByCode[k] = (this.failuresByCode[k] || 0) + 1;
    }

    sampleProcessResources() {
        const now = Date.now();
        const elapsedMs = Math.max(1, now - this.cpuSampleTime);
        const curCpu = process.cpuUsage(this.cpuSamplePrev);
        this.cpuSamplePrev = process.cpuUsage();
        this.cpuSampleTime = now;
        const cpuPct = Number((((curCpu.user + curCpu.system) / 1000 / elapsedMs) * 100).toFixed(1));
        const mem = process.memoryUsage();
        return {
            rssMb: Number((mem.rss / 1048576).toFixed(1)),
            heapUsedMb: Number((mem.heapUsed / 1048576).toFixed(1)),
            cpuPct
        };
    }

    snapshot() {
        const avgUploadLatencyMs = this.uploadLatenciesMs.length
            ? Math.round(this.uploadLatenciesMs.reduce((a, b) => a + b, 0) / this.uploadLatenciesMs.length)
            : 0;
        return {
            startedAt: this.startedAt,
            activePipelines: this.activePipelines,
            activeSfuSubscribers: this.activeSfuSubscribers,
            segmentsCaptured: this.segmentsCaptured,
            segmentsStaged: this.segmentsStaged,
            segmentsArchived: this.segmentsArchived,
            archiveFailures: this.archiveFailures,
            failuresByCode: { ...this.failuresByCode },
            totalCapturedBytes: this.totalCapturedBytes,
            totalArchivedBytes: this.totalArchivedBytes,
            avgUploadLatencyMs,
            workerRestartsRecovered: this.workerRestartsRecovered,
            resources: this.sampleProcessResources()
        };
    }
}

module.exports = { RecordingMetricsCollector };
