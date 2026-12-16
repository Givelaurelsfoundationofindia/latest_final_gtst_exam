import { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Clock,
  Download,
  Film,
  HardDrive,
  Monitor,
  Play,
  RefreshCw,
  RotateCcw,
  ShieldAlert,
  Video
} from 'lucide-react';
import { PageContainer } from '../components/ui/PageHeader';
import { Card, CardBody, CardHeader } from '../components/ui/Card';
import { Badge, type Tone } from '../components/ui/Badge';
import { Button } from '../components/ui/Button';
import { SearchInput, Select } from '../components/ui/Form';
import { EmptyState, LoadingState } from '../components/ui/States';
import { formatDate, formatFileSize } from '../lib/format';
import { fetchInvigilationExams } from '../../services/liveInvigilation';
import {
  downloadRecordingSegment,
  fetchRecordingDetail,
  fetchRecordingHealth,
  fetchRecordings,
  fetchSegmentPlayableObjectUrl,
  retryRecordingUploadJob,
  type RecordingHealthSummary,
  type RecordingSegmentItem,
  type RecordingSessionItem,
  type RecordingTrackItem,
  type RecordingUploadJobItem
} from '../../services/recordings';

function formatDurationMs(ms: number): string {
  const totalSec = Math.max(0, Math.round(ms / 1000));
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  if (h > 0) return `${h}h ${m}m ${s}s`;
  if (m > 0) return `${m}m ${s}s`;
  return `${s}s`;
}

function statusTone(status: string): Tone {
  const s = String(status || '').toUpperCase();
  if (s === 'RECORDING' || s === 'ARCHIVED' || s === 'HEALTHY') return 'success';
  if (s === 'STAGED' || s === 'UPLOADING' || s === 'VERIFYING' || s === 'COMPLETED') return 'brand';
  if (s === 'RECONNECTING' || s === 'RETRY_WAIT' || s === 'PENDING') return 'warning';
  if (s === 'FAILED' || s === 'REQUIRES_REVIEW' || s === 'DEGRADED') return 'danger';
  return 'neutral';
}

export function RecordingsPage() {
  const [exams, setExams] = useState<Array<{ id: string; exam_name: string }>>([]);
  const [examId, setExamId] = useState('');
  const [statusFilter, setStatusFilter] = useState('');
  const [search, setSearch] = useState('');
  const [items, setItems] = useState<RecordingSessionItem[]>([]);
  const [total, setTotal] = useState(0);
  const [health, setHealth] = useState<RecordingHealthSummary | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detail, setDetail] = useState<{
    recording: RecordingSessionItem;
    tracks: RecordingTrackItem[];
    segments: RecordingSegmentItem[];
    jobs: RecordingUploadJobItem[];
  } | null>(null);

  const [camPlayerUrl, setCamPlayerUrl] = useState<string | null>(null);
  const [camSegPlaying, setCamSegPlaying] = useState<RecordingSegmentItem | null>(null);
  const [scrPlayerUrl, setScrPlayerUrl] = useState<string | null>(null);
  const [scrSegPlaying, setScrSegPlaying] = useState<RecordingSegmentItem | null>(null);
  const [playbackError, setPlaybackError] = useState('');
  const [busyAction, setBusyAction] = useState('');

  const camUrlRef = useRef<string | null>(null);
  const scrUrlRef = useRef<string | null>(null);

  useEffect(() => {
    return () => {
      if (camUrlRef.current) URL.revokeObjectURL(camUrlRef.current);
      if (scrUrlRef.current) URL.revokeObjectURL(scrUrlRef.current);
    };
  }, []);

  const loadData = useCallback(async (showSpinner = false) => {
    if (showSpinner) setLoading(true);
    try {
      const [recRes, healthRes, examsRes] = await Promise.all([
        fetchRecordings({ examId: examId || undefined, status: statusFilter || undefined, search: search || undefined, pageSize: 50 }),
        fetchRecordingHealth(),
        fetchInvigilationExams().catch(() => ({ exams: [] }))
      ]);
      setItems(recRes.items || []);
      setTotal(recRes.total || 0);
      setHealth(healthRes);
      if (Array.isArray(examsRes?.exams)) setExams(examsRes.exams);
      setError('');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to load exam recordings');
    } finally {
      setLoading(false);
    }
  }, [examId, search, statusFilter]);

  useEffect(() => {
    let active = true;
    void Promise.resolve().then(async () => {
      if (!active) return;
      await loadData(true);
    });
    const timer = setInterval(() => {
      if (active) void loadData(false);
    }, 15000);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, [loadData]);

  const openDetail = useCallback(async (recordingId: string) => {
    setSelectedId(recordingId);
    setDetailLoading(true);
    setPlaybackError('');
    try {
      const res = await fetchRecordingDetail(recordingId);
      setDetail({
        recording: res.recording,
        tracks: res.tracks || [],
        segments: res.segments || [],
        jobs: res.jobs || []
      });
    } catch (err) {
      setPlaybackError(err instanceof Error ? err.message : 'Unable to load recording segments');
    } finally {
      setDetailLoading(false);
    }
  }, []);

  const playSegment = useCallback(async (seg: RecordingSegmentItem) => {
    setPlaybackError('');
    setBusyAction(`play:${seg.id}`);
    try {
      const objUrl = await fetchSegmentPlayableObjectUrl(seg.id);
      if (seg.track_type === 'camera') {
        if (camUrlRef.current) URL.revokeObjectURL(camUrlRef.current);
        camUrlRef.current = objUrl;
        setCamPlayerUrl(objUrl);
        setCamSegPlaying(seg);
      } else {
        if (scrUrlRef.current) URL.revokeObjectURL(scrUrlRef.current);
        scrUrlRef.current = objUrl;
        setScrPlayerUrl(objUrl);
        setScrSegPlaying(seg);
      }
    } catch (err) {
      setPlaybackError(err instanceof Error ? err.message : 'Unable to stream encrypted recording segment');
    } finally {
      setBusyAction('');
    }
  }, []);

  const handleDownload = useCallback(async (seg: RecordingSegmentItem) => {
    setPlaybackError('');
    setBusyAction(`dl:${seg.id}`);
    try {
      await downloadRecordingSegment(seg.id, seg.track_type, seg.segment_sequence);
    } catch (err) {
      setPlaybackError(err instanceof Error ? err.message : 'Unable to download segment');
    } finally {
      setBusyAction('');
    }
  }, []);

  const handleRetryJob = useCallback(async (jobId: string) => {
    setBusyAction(`retry:${jobId}`);
    try {
      await retryRecordingUploadJob(jobId);
      if (selectedId) await openDetail(selectedId);
      await loadData(false);
    } catch (err) {
      setPlaybackError(err instanceof Error ? err.message : 'Retry request failed');
    } finally {
      setBusyAction('');
    }
  }, [loadData, openDetail, selectedId]);

  const totalPending = items.reduce((acc, i) => acc + (i.pending_segments || 0), 0);
  const totalArchived = items.reduce((acc, i) => acc + (i.archived_segments || 0), 0);
  const totalGapsOrErrors = items.reduce((acc, i) => acc + (i.gap_count || 0) + (i.failed_segments || 0), 0);
  const jobBySegId = new Map((detail?.jobs || []).map((j) => [j.segment_id, j]));
  const cameraSegments = (detail?.segments || []).filter((s) => s.track_type === 'camera');
  const screenSegments = (detail?.segments || []).filter((s) => s.track_type === 'screen');

  return (
    <PageContainer>
      <div className="space-y-5">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h1 className="text-xl font-bold text-ink-900 flex items-center gap-2">
            <Film className="h-5 w-5 text-brand-600" />
            Exam Recording Management
          </h1>
          <p className="text-xs text-ink-500 mt-0.5">
            Independent server-side Cloudflare SFU camera &amp; screen capture with encrypted S3 staging and archival verification.
          </p>
        </div>
        <Button
          variant="secondary"
          size="sm"
          icon={<RefreshCw className="h-3.5 w-3.5" />}
          onClick={() => void loadData(true)}
        >
          Refresh
        </Button>
      </div>

      {health?.alerts?.length ? (
        <div className="space-y-2">
          {health.alerts.map((al) => (
            <div
              key={al.code}
              className={`flex items-start gap-2.5 rounded-lg border px-4 py-2.5 text-xs ${
                al.level === 'CRITICAL'
                  ? 'border-danger-200 bg-danger-50 text-danger-800'
                  : 'border-warning-200 bg-warning-50 text-warning-800'
              }`}
            >
              <AlertTriangle className="h-4 w-4 shrink-0 mt-0.5" />
              <div>
                <span className="font-semibold">[{al.code}]</span> {al.message}
              </div>
            </div>
          ))}
        </div>
      ) : null}

      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
        <Card>
          <CardBody className="pt-4">
            <div className="text-xs text-ink-500">Tracked Recordings</div>
            <div className="mt-1 text-2xl font-bold text-ink-900">{total}</div>
            <div className="mt-1 text-[11px] text-ink-500">Archived segments: {totalArchived}</div>
          </CardBody>
        </Card>
        <Card>
          <CardBody className="pt-4">
            <div className="text-xs text-ink-500">Pending Uploads / Queue</div>
            <div className="mt-1 text-2xl font-bold text-ink-900">{totalPending}</div>
            <div className="mt-1 text-[11px] text-ink-500">
              Staged: {health?.queueDepth?.STAGED || 0} · Retry wait: {health?.queueDepth?.RETRY_WAIT || 0}
            </div>
          </CardBody>
        </Card>
        <Card>
          <CardBody className="pt-4">
            <div className="text-xs text-ink-500 flex items-center gap-1">
              <HardDrive className="h-3.5 w-3.5" />
              S3 Staging / PikPak Quota
            </div>
            <div className="mt-1 text-sm font-semibold text-ink-900">
              {formatFileSize(health?.s3Staging?.measuredLocalStagingBytes || health?.s3Staging?.estimatedStagedBytes || 0)}
            </div>
            <div className="mt-1 text-[11px] text-ink-500">
              Monthly quota used: {health?.pikpak?.quota?.percentUsed ?? 0}%
            </div>
          </CardBody>
        </Card>
        <Card>
          <CardBody className="pt-4">
            <div className="text-xs text-ink-500 flex items-center gap-1">
              <ShieldAlert className="h-3.5 w-3.5" />
              Gaps &amp; Storage Alerts
            </div>
            <div className="mt-1 text-2xl font-bold text-ink-900">{totalGapsOrErrors}</div>
            <div className="mt-1 text-[11px] text-ink-500">
              Needs review: {health?.queueDepth?.REQUIRES_REVIEW || 0}
            </div>
          </CardBody>
        </Card>
      </div>

      <Card>
        <CardBody className="pt-4">
          <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
            <SearchInput
              value={search}
              onChange={setSearch}
              placeholder="Search student name, Reg ID, or exam…"
            />
            <Select
              value={examId}
              onChange={setExamId}
              options={[
                { value: '', label: 'All Examinations' },
                ...exams.map((ex) => ({ value: ex.id, label: ex.exam_name }))
              ]}
            />
            <Select
              value={statusFilter}
              onChange={setStatusFilter}
              options={[
                { value: '', label: 'All Recording Statuses' },
                { value: 'RECORDING', label: 'RECORDING' },
                { value: 'RECONNECTING', label: 'RECONNECTING' },
                { value: 'COMPLETED', label: 'COMPLETED' },
                { value: 'FAILED', label: 'FAILED' }
              ]}
            />
          </div>
        </CardBody>
      </Card>

      {error && (
        <div className="rounded-lg border border-danger-200 bg-danger-50 px-4 py-3 text-xs text-danger-700">
          {error}
        </div>
      )}

      {loading ? (
        <LoadingState label="Loading recording sessions…" />
      ) : items.length === 0 ? (
        <Card>
          <CardBody className="py-10">
            <EmptyState
              icon={<Film className="h-7 w-7 text-ink-400" />}
              title="No recorded exam sessions yet"
              description="Once RECORDING_ENABLED is active and candidates join live invigilation, camera and screen segments will appear here."
            />
          </CardBody>
        </Card>
      ) : (
        <Card>
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse text-xs">
              <thead>
                <tr className="border-b border-ink-200 bg-ink-50/70 text-ink-600 font-semibold">
                  <th className="py-2.5 px-4">Student &amp; Reg ID</th>
                  <th className="py-2.5 px-3">Exam</th>
                  <th className="py-2.5 px-3">Camera</th>
                  <th className="py-2.5 px-3">Screen</th>
                  <th className="py-2.5 px-3">Duration</th>
                  <th className="py-2.5 px-3">Segments</th>
                  <th className="py-2.5 px-3">Last Upload</th>
                  <th className="py-2.5 px-3">Gaps / Errors</th>
                  <th className="py-2.5 px-4 text-right">Playback</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-ink-100">
                {items.map((item) => (
                  <tr
                    key={item.id}
                    className={`hover:bg-ink-50/60 ${selectedId === item.id ? 'bg-brand-50/40' : ''}`}
                  >
                    <td className="py-2.5 px-4">
                      <div className="font-semibold text-ink-900">{item.studentName}</div>
                      <div className="text-[11px] text-ink-500">{item.registrationId || item.candidate_id.slice(0, 8)}</div>
                    </td>
                    <td className="py-2.5 px-3">
                      <div className="font-medium text-ink-800">{item.examName}</div>
                      <div className="text-[11px] text-ink-500">Sess: {item.exam_session_id ? item.exam_session_id.slice(0, 8) : '—'}</div>
                    </td>
                    <td className="py-2.5 px-3">
                      <Badge tone={statusTone(item.camera_status)}>{item.camera_status}</Badge>
                    </td>
                    <td className="py-2.5 px-3">
                      <Badge tone={statusTone(item.screen_status)}>{item.screen_status}</Badge>
                    </td>
                    <td className="py-2.5 px-3 whitespace-nowrap font-mono">
                      {formatDurationMs(item.total_duration_ms)}
                    </td>
                    <td className="py-2.5 px-3 whitespace-nowrap">
                      <span className="font-semibold text-ink-900">{item.total_segments}</span>{' '}
                      <span className="text-ink-500">({item.archived_segments} arch · {item.pending_segments} pend)</span>
                    </td>
                    <td className="py-2.5 px-3 whitespace-nowrap text-ink-600">
                      {item.lastSuccessfulUploadAt ? formatDate(item.lastSuccessfulUploadAt) : '—'}
                    </td>
                    <td className="py-2.5 px-3">
                      {item.gap_count > 0 || item.failed_segments > 0 || item.last_error ? (
                        <Badge tone="warning">
                          Gaps: {item.gap_count} · Err: {item.failed_segments}
                        </Badge>
                      ) : (
                        <span className="inline-flex items-center gap-1 text-success-700">
                          <CheckCircle2 className="h-3.5 w-3.5" /> Clean
                        </span>
                      )}
                    </td>
                    <td className="py-2.5 px-4 text-right">
                      <Button
                        size="sm"
                        variant={selectedId === item.id ? 'primary' : 'secondary'}
                        onClick={() => void openDetail(item.id)}
                      >
                        Inspect
                      </Button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Card>
      )}

      {selectedId && (
        <Card>
          <CardHeader
            title={`Recording Timeline & Authorized Playback — ${detail?.recording.registrationId || selectedId.slice(0, 8)}`}
            subtitle={detail?.recording ? `Exam: ${detail.recording.examName} · Total size: ${formatFileSize(detail.recording.total_bytes)}` : 'Loading segments…'}
            icon={<Play className="h-4 w-4 text-brand-600" />}
            action={
              <Button size="sm" variant="ghost" onClick={() => setSelectedId(null)}>
                Close
              </Button>
            }
          />
          <CardBody className="space-y-4">
            {playbackError && (
              <div className="rounded-lg border border-danger-200 bg-danger-50 px-3 py-2 text-xs text-danger-700">
                {playbackError}
              </div>
            )}

            {detailLoading ? (
              <LoadingState label="Loading recording timeline…" />
            ) : detail ? (
              <>
                <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
                  <div className="rounded-xl border border-ink-200 bg-ink-950/95 p-3 text-white space-y-2">
                    <div className="flex items-center justify-between text-xs">
                      <span className="font-semibold flex items-center gap-1.5">
                        <Video className="h-3.5 w-3.5 text-brand-400" />
                        Camera (+ Mic) Playback
                      </span>
                      {camSegPlaying && (
                        <span className="text-ink-300 font-mono">
                          Seq #{camSegPlaying.segment_sequence} ({formatDurationMs(camSegPlaying.duration_ms)})
                        </span>
                      )}
                    </div>
                    {camPlayerUrl ? (
                      <video key={camPlayerUrl} src={camPlayerUrl} controls className="w-full rounded-lg bg-black max-h-64" />
                    ) : (
                      <div className="h-48 rounded-lg bg-ink-900 flex items-center justify-center text-xs text-ink-400">
                        Select a camera segment below to decrypt &amp; stream
                      </div>
                    )}
                  </div>

                  <div className="rounded-xl border border-ink-200 bg-ink-950/95 p-3 text-white space-y-2">
                    <div className="flex items-center justify-between text-xs">
                      <span className="font-semibold flex items-center gap-1.5">
                        <Monitor className="h-3.5 w-3.5 text-accent-400" />
                        Screen-Sharing Playback
                      </span>
                      {scrSegPlaying && (
                        <span className="text-ink-300 font-mono">
                          Seq #{scrSegPlaying.segment_sequence} ({formatDurationMs(scrSegPlaying.duration_ms)})
                        </span>
                      )}
                    </div>
                    {scrPlayerUrl ? (
                      <video key={scrPlayerUrl} src={scrPlayerUrl} controls className="w-full rounded-lg bg-black max-h-64" />
                    ) : (
                      <div className="h-48 rounded-lg bg-ink-900 flex items-center justify-center text-xs text-ink-400">
                        Select a screen segment below to decrypt &amp; stream
                      </div>
                    )}
                  </div>
                </div>

                <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
                  {[
                    { title: `Camera Segments (${cameraSegments.length})`, rows: cameraSegments },
                    { title: `Screen Segments (${screenSegments.length})`, rows: screenSegments }
                  ].map((group) => (
                    <div key={group.title} className="rounded-lg border border-ink-200 overflow-hidden">
                      <div className="bg-ink-50 px-3 py-2 text-xs font-semibold text-ink-700 border-b border-ink-200 flex items-center gap-1.5">
                        <Clock className="h-3.5 w-3.5" />
                        {group.title}
                      </div>
                      {group.rows.length === 0 ? (
                        <div className="p-4 text-xs text-ink-500">No segments recorded for this track yet.</div>
                      ) : (
                        <div className="divide-y divide-ink-100 max-h-64 overflow-y-auto">
                          {group.rows.map((seg) => {
                            const job = jobBySegId.get(seg.id);
                            return (
                              <div key={seg.id} className="px-3 py-2 flex items-center justify-between gap-2 text-xs">
                                <div className="min-w-0">
                                  <div className="flex items-center gap-2">
                                    <span className="font-mono font-semibold text-ink-900">
                                      #{String(seg.segment_sequence).padStart(4, '0')}
                                    </span>
                                    <Badge tone={statusTone(seg.upload_status)}>{seg.upload_status}</Badge>
                                    <span className="text-ink-500">{formatDurationMs(seg.duration_ms)} · {formatFileSize(seg.file_size_bytes)}</span>
                                  </div>
                                  <div className="text-[11px] text-ink-500 truncate mt-0.5">
                                    {formatDate(seg.started_at)} · SHA256: {seg.sha256_checksum?.slice(0, 12) || '—'}
                                    {seg.last_error ? ` · ${seg.last_error}` : ''}
                                  </div>
                                </div>
                                <div className="flex items-center gap-1.5 shrink-0">
                                  <Button
                                    size="sm"
                                    variant="secondary"
                                    disabled={busyAction === `play:${seg.id}`}
                                    icon={<Play className="h-3 w-3" />}
                                    onClick={() => void playSegment(seg)}
                                  >
                                    Play
                                  </Button>
                                  <Button
                                    size="sm"
                                    variant="ghost"
                                    disabled={busyAction === `dl:${seg.id}`}
                                    icon={<Download className="h-3 w-3" />}
                                    onClick={() => void handleDownload(seg)}
                                    title="Download decrypted WebM segment"
                                  />
                                  {job && ['RETRY_WAIT', 'FAILED', 'REQUIRES_REVIEW'].includes(seg.upload_status) && (
                                    <Button
                                      size="sm"
                                      variant="ghost"
                                      disabled={busyAction === `retry:${job.id}`}
                                      icon={<RotateCcw className="h-3 w-3" />}
                                      onClick={() => void handleRetryJob(job.id)}
                                      title="Retry archive upload"
                                    />
                                  )}
                                </div>
                              </div>
                            );
                          })}
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              </>
            ) : null}
          </CardBody>
        </Card>
      )}
      </div>
    </PageContainer>
  );
}
