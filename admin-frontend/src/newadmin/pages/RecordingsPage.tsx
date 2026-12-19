import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Clock,
  Download,
  Film,
  HardDrive,
  Play,
  RefreshCw,
  ShieldAlert,
  SkipBack,
  SkipForward,
  Users,
  Video,
  X,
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
  fetchCameraRecordingDetail,
  fetchCameraRecordings,
  fetchCameraRecordingSummary,
  fetchCameraSegmentSignedUrl,
  type CameraRecordingEvent,
  type CameraRecordingItem,
  type CameraRecordingSegment,
  type CameraRecordingSummary,
} from '../../services/cameraRecordings';

function statusTone(status: string): Tone {
  const s = String(status || '').toLowerCase();
  if (s === 'completed') return 'success';
  if (s === 'recording' || s === 'uploading') return 'brand';
  if (s === 'initializing' || s === 'incomplete' || s === 'recovery_pending' || s === 'interrupted') return 'warning';
  if (s === 'failed') return 'danger';
  return 'neutral';
}

function formatTimeAgo(iso: string | null): string {
  if (!iso) return 'Never';
  const diffSec = Math.max(0, Math.floor((Date.now() - Date.parse(iso)) / 1000));
  if (diffSec < 60) return `${diffSec}s ago`;
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)}m ago`;
  return formatDate(iso);
}

export function RecordingsPage() {
  const [exams, setExams] = useState<Array<{ id: string; exam_name: string }>>([]);
  const [examId, setExamId] = useState('');
  const [statusFilter, setStatusFilter] = useState('');
  const [search, setSearch] = useState('');
  const [summary, setSummary] = useState<CameraRecordingSummary | null>(null);
  const [items, setItems] = useState<CameraRecordingItem[]>([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  const [selectedSessionId, setSelectedSessionId] = useState<string | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detail, setDetail] = useState<{
    recording: CameraRecordingItem;
    segments: CameraRecordingSegment[];
    missingSegments: number[];
    events: CameraRecordingEvent[];
  } | null>(null);

  const [activeSegment, setActiveSegment] = useState<CameraRecordingSegment | null>(null);
  const [playerSignedUrl, setPlayerSignedUrl] = useState<string | null>(null);
  const [continuousPlay, setContinuousPlay] = useState(false);
  const [gapNotice, setGapNotice] = useState('');
  const [playbackError, setPlaybackError] = useState('');
  const [busyAction, setBusyAction] = useState('');

  const videoElRef = useRef<HTMLVideoElement | null>(null);

  const loadData = useCallback(async (showSpinner = false) => {
    if (showSpinner) setLoading(true);
    try {
      const [sumRes, listRes, examsRes] = await Promise.all([
        fetchCameraRecordingSummary(examId || undefined),
        fetchCameraRecordings({
          examId: examId || undefined,
          status: statusFilter || undefined,
          search: search || undefined,
          pageSize: 100,
        }),
        fetchInvigilationExams().catch(() => ({ exams: [] })),
      ]);
      setSummary(sumRes);
      setItems(listRes.items || []);
      setTotal(listRes.total || 0);
      if (Array.isArray(examsRes?.exams)) setExams(examsRes.exams);
      setError('');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to load camera recordings');
    } finally {
      setLoading(false);
    }
  }, [examId, statusFilter, search]);

  useEffect(() => {
    let active = true;
    void loadData(true);
    const timer = setInterval(() => {
      if (active) void loadData(false);
    }, 15000);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, [loadData]);

  const openDetail = useCallback(async (recordingSessionId: string) => {
    setSelectedSessionId(recordingSessionId);
    setDetailLoading(true);
    setPlaybackError('');
    setGapNotice('');
    setPlayerSignedUrl(null);
    setActiveSegment(null);
    setContinuousPlay(false);
    try {
      const res = await fetchCameraRecordingDetail(recordingSessionId);
      setDetail(res);
    } catch (err) {
      setPlaybackError(err instanceof Error ? err.message : 'Unable to load recording session details');
    } finally {
      setDetailLoading(false);
    }
  }, []);

  const verifiedSegments = useMemo(
    () => (detail?.segments || []).filter((s) => s.upload_status === 'verified'),
    [detail]
  );

  const playSegment = useCallback(async (seg: CameraRecordingSegment, enableContinuous = false) => {
    if (!detail) return;
    setPlaybackError('');
    setGapNotice('');
    setBusyAction(`play:${seg.id}`);
    try {
      const res = await fetchCameraSegmentSignedUrl(detail.recording.recording_session_id, seg.id, false);
      setActiveSegment(seg);
      setPlayerSignedUrl(res.signedUrl);
      setContinuousPlay(enableContinuous);
    } catch (err) {
      setPlaybackError(err instanceof Error ? err.message : 'Unable to generate short-lived playback URL');
    } finally {
      setBusyAction('');
    }
  }, [detail]);

  const downloadSegment = useCallback(async (seg: CameraRecordingSegment) => {
    if (!detail) return;
    setPlaybackError('');
    setBusyAction(`dl:${seg.id}`);
    try {
      const res = await fetchCameraSegmentSignedUrl(detail.recording.recording_session_id, seg.id, true);
      window.open(res.signedUrl, '_blank', 'noopener,noreferrer');
    } catch (err) {
      setPlaybackError(err instanceof Error ? err.message : 'Unable to generate short-lived download URL');
    } finally {
      setBusyAction('');
    }
  }, [detail]);

  const handleVideoEnded = useCallback(() => {
    if (!continuousPlay || !activeSegment || !verifiedSegments.length) return;
    const idx = verifiedSegments.findIndex((s) => s.id === activeSegment.id);
    if (idx < 0 || idx >= verifiedSegments.length - 1) {
      setContinuousPlay(false);
      return;
    }
    const nextSeg = verifiedSegments[idx + 1];
    if (nextSeg.segment_number > activeSegment.segment_number + 1) {
      const skipped: number[] = [];
      for (let n = activeSegment.segment_number + 1; n < nextSeg.segment_number; n += 1) {
        skipped.push(n);
      }
      setGapNotice(`Skipped missing segment(s): #${skipped.join(', #')}`);
    } else {
      setGapNotice('');
    }
    void playSegment(nextSeg, true);
  }, [continuousPlay, activeSegment, verifiedSegments, playSegment]);

  const stepSegment = useCallback((delta: -1 | 1) => {
    if (!activeSegment || !verifiedSegments.length) return;
    const idx = verifiedSegments.findIndex((s) => s.id === activeSegment.id);
    const target = verifiedSegments[idx + delta];
    if (target) void playSegment(target, continuousPlay);
  }, [activeSegment, verifiedSegments, playSegment, continuousPlay]);

  return (
    <PageContainer>
      <div className="space-y-5">
        {/* Storage Quota Alert Banner */}
        {summary && summary.storageAlertLevel !== 'ok' && (
          <div
            className={`flex items-start gap-3 rounded-xl border p-4 text-sm ${
              summary.storageAlertLevel === 'critical'
                ? 'border-danger-300 bg-danger-50 text-danger-800'
                : 'border-warning-300 bg-warning-50 text-warning-800'
            }`}
          >
            <AlertTriangle size={18} className="mt-0.5 shrink-0" />
            <div>
              <p className="font-semibold">
                {summary.storageAlertLevel === 'critical'
                  ? 'Storage Quota Hard Threshold Reached'
                  : 'Recording Storage Approaching Supabase Pro Quota'}
              </p>
              <p className="mt-0.5 text-xs">
                Using {formatFileSize(summary.totalStorageBytes)} of {formatFileSize(summary.storageQuotaBytes)} ({summary.storagePercentUsed}%).
                Retention policy: {summary.retentionDays} days. Recordings are never silently deleted.
              </p>
            </div>
          </div>
        )}

        {/* Top KPI Metrics Grid */}
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-5">
          <Card>
            <CardBody className="p-4">
              <div className="flex items-center justify-between text-xs text-ink-500">
                <span>Registered Students</span>
                <Users size={15} />
              </div>
              <p className="mt-2 text-2xl font-bold text-ink-900">{summary?.totalRegisteredStudents ?? '—'}</p>
              <p className="mt-1 text-[11px] text-ink-500">Active in exam: {summary?.activeExamStudents ?? 0}</p>
            </CardBody>
          </Card>

          <Card>
            <CardBody className="p-4">
              <div className="flex items-center justify-between text-xs text-ink-500">
                <span>Active Recording</span>
                <Video size={15} className="text-brand-600" />
              </div>
              <p className="mt-2 text-2xl font-bold text-brand-700">
                {summary?.activeRecordingSessions ?? 0}
                <span className="ml-1 text-xs font-normal text-ink-400">/ {summary?.maxConcurrentLimit ?? 150}</span>
              </p>
              <p className="mt-1 text-[11px] text-ink-500">Uploading: {summary?.uploadingRecordings ?? 0}</p>
            </CardBody>
          </Card>

          <Card>
            <CardBody className="p-4">
              <div className="flex items-center justify-between text-xs text-ink-500">
                <span>Completed</span>
                <CheckCircle2 size={15} className="text-success-600" />
              </div>
              <p className="mt-2 text-2xl font-bold text-success-700">{summary?.completedRecordings ?? 0}</p>
              <p className="mt-1 text-[11px] text-ink-500">Incomplete: {summary?.incompleteRecordings ?? 0}</p>
            </CardBody>
          </Card>

          <Card>
            <CardBody className="p-4">
              <div className="flex items-center justify-between text-xs text-ink-500">
                <span>Failed / Missing Segs</span>
                <ShieldAlert size={15} className="text-danger-600" />
              </div>
              <p className="mt-2 text-2xl font-bold text-danger-700">{summary?.failedRecordings ?? 0}</p>
              <p className="mt-1 text-[11px] text-ink-500">Missing segments: {summary?.totalMissingSegments ?? 0}</p>
            </CardBody>
          </Card>

          <Card>
            <CardBody className="p-4">
              <div className="flex items-center justify-between text-xs text-ink-500">
                <span>Storage Used</span>
                <HardDrive size={15} className="text-ink-500" />
              </div>
              <p className="mt-2 text-xl font-bold text-ink-900">
                {formatFileSize(summary?.totalStorageBytes ?? 0)}
              </p>
              <div className="mt-1.5 h-1.5 w-full rounded-full bg-ink-100 overflow-hidden">
                <div
                  className={`h-full rounded-full ${
                    summary?.storageAlertLevel === 'critical'
                      ? 'bg-danger-600'
                      : summary?.storageAlertLevel === 'warning'
                        ? 'bg-warning-500'
                        : 'bg-brand-600'
                  }`}
                  style={{ width: `${Math.min(100, summary?.storagePercentUsed ?? 0)}%` }}
                />
              </div>
              <p className="mt-1 text-[11px] text-ink-500">
                {summary?.storagePercentUsed ?? 0}% of {formatFileSize(summary?.storageQuotaBytes ?? 100 * 1024 * 1024 * 1024)}
              </p>
            </CardBody>
          </Card>
        </div>

        {/* Filters & Actions */}
        <Card>
          <CardHeader
            title="Continuous Camera Recordings (Private Supabase Storage)"
            subtitle={`${total} session${total === 1 ? '' : 's'} · Camera-only (mic disabled) · Bucket: ${summary?.bucket || 'gtst-exam-recordings'}`}
            action={
              <Button variant="secondary" size="sm" onClick={() => void loadData(true)}>
                <RefreshCw size={14} className="mr-1.5" /> Refresh
              </Button>
            }
          />
          <CardBody className="space-y-4">
            <div className="grid grid-cols-1 gap-3 md:grid-cols-4">
              <div className="md:col-span-2">
                <SearchInput
                  value={search}
                  onChange={setSearch}
                  placeholder="Search by Student ID, Registration ID, Name, or Exam..."
                />
              </div>
              <Select
                value={examId}
                onChange={setExamId}
                options={[
                  { value: '', label: 'All Exams' },
                  ...exams.map((ex) => ({ value: ex.id, label: ex.exam_name })),
                ]}
              />
              <Select
                value={statusFilter}
                onChange={setStatusFilter}
                options={[
                  { value: '', label: 'All Statuses' },
                  { value: 'recording', label: 'Recording' },
                  { value: 'uploading', label: 'Uploading' },
                  { value: 'interrupted', label: 'Interrupted' },
                  { value: 'recovery_pending', label: 'Recovery Pending' },
                  { value: 'completed', label: 'Completed' },
                  { value: 'incomplete', label: 'Incomplete' },
                  { value: 'failed', label: 'Failed' },
                ]}
              />
            </div>

            {error && (
              <div className="rounded-lg border border-danger-200 bg-danger-50 p-3 text-sm text-danger-700">
                {error}
              </div>
            )}

            {loading ? (
              <LoadingState label="Loading camera recording sessions..." />
            ) : items.length === 0 ? (
              <EmptyState
                icon={<Film size={22} />}
                title="No camera recording sessions found"
                description="Recording sessions appear automatically once students begin an examination with continuous camera-only recording."
              />
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-left text-sm">
                  <thead className="border-b border-ink-200 text-xs uppercase text-ink-500">
                    <tr>
                      <th className="py-2.5 pr-4">Student</th>
                      <th className="py-2.5 pr-4">Exam</th>
                      <th className="py-2.5 pr-4">Status</th>
                      <th className="py-2.5 pr-4">Segments</th>
                      <th className="py-2.5 pr-4">Missing</th>
                      <th className="py-2.5 pr-4">Storage</th>
                      <th className="py-2.5 pr-4">Last Heartbeat</th>
                      <th className="py-2.5 text-right">Review</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-ink-100">
                    {items.map((item) => {
                      const missingCount = item.missing_segments?.length || 0;
                      const isSelected = selectedSessionId === item.recording_session_id;
                      return (
                        <tr
                          key={item.recording_session_id}
                          className={isSelected ? 'bg-brand-50/50' : 'hover:bg-ink-50'}
                        >
                          <td className="py-3 pr-4">
                            <p className="font-semibold text-ink-900">{item.studentName}</p>
                            <p className="font-mono text-xs text-ink-500">
                              {item.registrationId}{item.studentClass ? ` · Class ${item.studentClass}` : ''}
                            </p>
                          </td>
                          <td className="py-3 pr-4">
                            <p className="font-medium text-ink-800">{item.examName}</p>
                            <p className="text-xs text-ink-500">Started {formatDate(item.recording_started_at)}</p>
                          </td>
                          <td className="py-3 pr-4">
                            <Badge tone={statusTone(item.status)}>{item.status.toUpperCase()}</Badge>
                          </td>
                          <td className="py-3 pr-4 font-mono text-xs">
                            {item.uploaded_segments} / {item.expected_segments || item.uploaded_segments}
                          </td>
                          <td className="py-3 pr-4">
                            {missingCount > 0 ? (
                              <Badge tone="danger">{missingCount} missing</Badge>
                            ) : (
                              <Badge tone="success">0</Badge>
                            )}
                          </td>
                          <td className="py-3 pr-4 font-mono text-xs text-ink-700">
                            {formatFileSize(item.total_bytes)}
                          </td>
                          <td className="py-3 pr-4 text-xs text-ink-600">
                            <span className="inline-flex items-center gap-1">
                              <Clock size={12} /> {formatTimeAgo(item.last_heartbeat_at)}
                            </span>
                          </td>
                          <td className="py-3 text-right">
                            <Button
                              size="sm"
                              variant={isSelected ? 'primary' : 'secondary'}
                              onClick={() => void openDetail(item.recording_session_id)}
                            >
                              <Play size={13} className="mr-1" /> Review
                            </Button>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </CardBody>
        </Card>

        {/* Detailed Student Recording Review & Continuous Sequential Player */}
        {selectedSessionId && (
          <Card>
            <CardHeader
              title={
                detail
                  ? `Recording Review — ${detail.recording.studentName} (${detail.recording.registrationId})`
                  : 'Loading Recording Session...'
              }
              subtitle={
                detail
                  ? `${detail.recording.examName} · Session ${detail.recording.recording_session_id} · All access audit-logged`
                  : ''
              }
              action={
                <div className="flex items-center gap-2">
                  {detail && verifiedSegments.length > 0 && (
                    <Button
                      size="sm"
                      variant="primary"
                      onClick={() => void playSegment(verifiedSegments[0], true)}
                    >
                      <Play size={13} className="mr-1" /> Play All Continuously ({verifiedSegments.length})
                    </Button>
                  )}
                  <Button
                    size="sm"
                    variant="secondary"
                    onClick={() => {
                      setSelectedSessionId(null);
                      setDetail(null);
                      setPlayerSignedUrl(null);
                      setActiveSegment(null);
                    }}
                  >
                    <X size={14} /> Close
                  </Button>
                </div>
              }
            />
            <CardBody className="space-y-5">
              {detailLoading ? (
                <LoadingState label="Loading segments and audit timeline..." />
              ) : !detail ? (
                <p className="text-sm text-danger-600">{playbackError || 'Recording details unavailable.'}</p>
              ) : (
                <>
                  {/* Metadata & Missing Segments Banner */}
                  <div className="grid grid-cols-2 gap-3 rounded-lg border border-ink-200 bg-ink-50/70 p-3 text-xs sm:grid-cols-4">
                    <div>
                      <span className="text-ink-500">Status</span>
                      <div className="mt-1">
                        <Badge tone={statusTone(detail.recording.status)}>{detail.recording.status.toUpperCase()}</Badge>
                      </div>
                    </div>
                    <div>
                      <span className="text-ink-500">Verified / Expected</span>
                      <p className="mt-1 font-mono font-semibold text-ink-900">
                        {detail.recording.uploaded_segments} / {detail.recording.expected_segments}
                      </p>
                    </div>
                    <div>
                      <span className="text-ink-500">Codec / Audio</span>
                      <p className="mt-1 font-mono text-ink-900">{detail.recording.mime_type || 'video/webm'} · Mic Off</p>
                    </div>
                    <div>
                      <span className="text-ink-500">Retention Until</span>
                      <p className="mt-1 text-ink-900">
                        {detail.recording.retention_expires_at ? formatDate(detail.recording.retention_expires_at) : 'Configured policy'}
                      </p>
                    </div>
                  </div>

                  {detail.missingSegments.length > 0 && (
                    <div className="rounded-lg border border-danger-200 bg-danger-50 p-3 text-xs text-danger-800">
                      <strong>Missing Segments Detected:</strong> #{detail.missingSegments.join(', #')}
                    </div>
                  )}

                  {playbackError && (
                    <div className="rounded-lg border border-danger-200 bg-danger-50 p-3 text-xs text-danger-700">
                      {playbackError}
                    </div>
                  )}

                  {/* Video Player (Signed Short-Lived Private URLs) */}
                  {playerSignedUrl && activeSegment && (
                    <div className="rounded-xl border border-ink-200 bg-slate-950 p-4 text-white">
                      <div className="mb-3 flex flex-wrap items-center justify-between gap-2 text-xs">
                        <div>
                          <span className="font-semibold">
                            Segment #{String(activeSegment.segment_number).padStart(4, '0')}
                          </span>
                          <span className="ml-2 text-slate-400">
                            {formatFileSize(activeSegment.file_size_bytes)} · {activeSegment.mime_type}
                          </span>
                          {continuousPlay && (
                            <span className="ml-2 rounded bg-emerald-600/30 px-2 py-0.5 text-emerald-300">
                              Continuous Playback Active
                            </span>
                          )}
                        </div>
                        <div className="flex items-center gap-2">
                          <Button size="sm" variant="secondary" onClick={() => stepSegment(-1)}>
                            <SkipBack size={13} /> Prev
                          </Button>
                          <Button size="sm" variant="secondary" onClick={() => stepSegment(1)}>
                            Next <SkipForward size={13} />
                          </Button>
                        </div>
                      </div>

                      {gapNotice && (
                        <div className="mb-2 rounded bg-amber-500/20 px-3 py-1.5 text-xs text-amber-200">
                          ⚠ {gapNotice}
                        </div>
                      )}

                      <video
                        ref={videoElRef}
                        key={activeSegment.id}
                        src={playerSignedUrl}
                        controls
                        autoPlay
                        playsInline
                        muted
                        onEnded={handleVideoEnded}
                        className="max-h-[420px] w-full rounded-lg bg-black"
                      />
                    </div>
                  )}

                  {/* Segment List */}
                  <div>
                    <h4 className="mb-2 text-sm font-semibold text-ink-900">
                      Independently Playable 60s Segments ({detail.segments.length})
                    </h4>
                    {detail.segments.length === 0 ? (
                      <p className="text-xs text-ink-500">No segments have been uploaded yet.</p>
                    ) : (
                      <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-3">
                        {detail.segments.map((seg) => (
                          <div
                            key={seg.id}
                            className={`flex items-center justify-between rounded-lg border p-3 text-xs ${
                              activeSegment?.id === seg.id
                                ? 'border-brand-500 bg-brand-50/50'
                                : 'border-ink-200 bg-white'
                            }`}
                          >
                            <div>
                              <p className="font-mono font-semibold text-ink-900">
                                segment_{String(seg.segment_number).padStart(4, '0')}
                              </p>
                              <p className="text-ink-500">
                                {formatFileSize(seg.file_size_bytes)} · {seg.upload_status}
                              </p>
                            </div>
                            <div className="flex items-center gap-1.5">
                              <Button
                                size="sm"
                                variant="secondary"
                                disabled={seg.upload_status !== 'verified' || busyAction === `play:${seg.id}`}
                                onClick={() => void playSegment(seg, false)}
                              >
                                <Play size={12} />
                              </Button>
                              <Button
                                size="sm"
                                variant="secondary"
                                disabled={seg.upload_status !== 'verified' || busyAction === `dl:${seg.id}`}
                                onClick={() => void downloadSegment(seg)}
                                title="Generate short-lived authorized download URL"
                              >
                                <Download size={12} />
                              </Button>
                            </div>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>

                  {/* Audit Event Timeline */}
                  <div>
                    <h4 className="mb-2 text-sm font-semibold text-ink-900">
                      Server-Timestamped Recording Events ({detail.events.length})
                    </h4>
                    {detail.events.length === 0 ? (
                      <p className="text-xs text-ink-500">No events recorded yet.</p>
                    ) : (
                      <div className="max-h-60 overflow-y-auto rounded-lg border border-ink-200 divide-y divide-ink-100 text-xs">
                        {detail.events.map((ev) => (
                          <div key={ev.id} className="flex flex-wrap items-center justify-between gap-2 px-3 py-2">
                            <span className="font-mono font-semibold text-ink-800">{ev.event_type}</span>
                            <span className="text-ink-500">{formatDate(ev.event_timestamp)}</span>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                </>
              )}
            </CardBody>
          </Card>
        )}
      </div>
    </PageContainer>
  );
}
