/**
 * Recording Subsystem Health, Capacity & Quota Summary Provider.
 */
async function buildRecordingHealthReport({ repository, s3Staging, pikpakClient, metrics, worker }) {
    const [queueDepth, stagingBytes, diskHealth] = await Promise.all([
        repository.getQueueDepthSummary().catch(() => ({})),
        s3Staging.measureLocalStagingBytes().catch(() => 0),
        typeof s3Staging.checkDiskHealth === "function"
            ? s3Staging.checkDiskHealth().catch(() => null)
            : Promise.resolve(null)
    ]);

    const quota = pikpakClient.getQuotaStatus();
    const ephemeralTelemetry = {
        ...s3Staging.getTelemetry(),
        measuredLocalStagingBytes: stagingBytes,
        ...(diskHealth ? { diskFreeBytes: diskHealth.freeBytes, diskPressureActive: diskHealth.diskPressureActive } : {})
    };

    const alerts = [];
    if (quota.warningTriggered) {
        alerts.push({
            level: quota.exceeded ? "CRITICAL" : "WARNING",
            code: quota.exceeded ? "PIKPAK_QUOTA_EXCEEDED" : "PIKPAK_QUOTA_NEAR_THRESHOLD",
            message: quota.exceeded
                ? "PikPak monthly upload safety ceiling reached; holding encrypted segments in EC2 ephemeral staging"
                : "PikPak monthly upload quota is approaching configured safety limit"
        });
    }
    if (quota.writeSupported === false) {
        alerts.push({
            level: "CRITICAL",
            code: "PIKPAK_UPLOAD_BLOCKED",
            message: "Configured PikPak WebDAV endpoint rejected write operations; unarchived segments remain protected on EC2 ephemeral disk"
        });
    }
    if (ephemeralTelemetry.diskPressureActive) {
        alerts.push({
            level: "CRITICAL",
            code: "EPHEMERAL_DISK_PRESSURE",
            message: "EC2 ephemeral staging disk-pressure protection active; unarchived segments are preserved and new staging is paused"
        });
    }
    if (ephemeralTelemetry.stagingGrowthAlert) {
        alerts.push({
            level: "WARNING",
            code: "EPHEMERAL_STORAGE_GROWTH",
            message: "EC2 ephemeral staging storage exceeded warning threshold"
        });
    }

    return {
        status: alerts.some((a) => a.level === "CRITICAL") ? "DEGRADED" : "HEALTHY",
        checkedAt: new Date().toISOString(),
        worker: worker ? worker.getStatus() : { running: false, workerId: null },
        queueDepth,
        ephemeralStaging: ephemeralTelemetry,
        s3Staging: ephemeralTelemetry,
        pikpak: pikpakClient.getSanitizedStatus(),
        metrics: metrics.snapshot(),
        alerts
    };
}

module.exports = { buildRecordingHealthReport };
