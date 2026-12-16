import { useEffect, useMemo, useState, useCallback } from 'react';
import { IdCard, ChevronLeft, ChevronRight, RotateCcw, CheckCircle2, AlertCircle } from 'lucide-react';
import { Card, CardBody } from '../components/ui/Card';
import { Badge } from '../components/ui/Badge';
import { Button } from '../components/ui/Button';
import { SearchInput, Select, TextInput } from '../components/ui/Form';
import { PageContainer } from '../components/ui/PageHeader';
import { EmptyState, LoadingState } from '../components/ui/States';
import { Modal } from '../components/ui/Modal';
import { formatDateTime, presenceStageMeta, sessionDisplayStatusMeta } from '../lib/format';
import type { RawSession, SessionDisplayStatus } from '../lib/types';
// Status derivation reused verbatim from the existing admin dashboard's
// shared helper (same one Live Students/Dashboard already rely on) —
// not reimplemented here. Data comes straight from GET /api/admin/sessions
// (admin.controller.js listSessions), the same endpoint that already
// joins candidate + exam + presence info for every session record.
import { deriveStatus, statusLabel } from '../../services/monitoring';
import {
  listCandidates,
  getCandidateDeviceSession,
  releaseCandidateDeviceSession,
  resetCandidateExamAttempt,
  bulkResetExamAttempts
} from '../../services/adminApi';
import { AttemptAnswerSheet } from '../components/AttemptAnswerSheet';

const PAGE_SIZE = 50;

const LOGIN_STATUS_OPTIONS = [
  { value: 'all', label: 'All Login Statuses' },
  { value: 'NOT_STARTED', label: 'Not Started' },
  { value: 'LOGGED_IN', label: 'Logged In' },
  { value: 'SYSTEM_CHECK', label: 'System Check' },
  { value: 'RULES', label: 'Watching Rules/Video' },
  { value: 'IN_EXAM', label: 'In Exam' },
  { value: 'COMPLETED', label: 'Completed' },
];

const CLASS_FILTER_OPTIONS = [
  { value: 'all', label: 'All Classes' },
  { value: '6', label: 'Class 6' },
  { value: '7', label: 'Class 7' },
  { value: '8', label: 'Class 8' },
  { value: '9', label: 'Class 9' },
  { value: '10', label: 'Class 10' },
];

const RESET_CLASS_OPTIONS = [
  { value: 'all', label: 'All Classes (Classes 6, 7, 8, 9, 10)' },
  { value: '6', label: 'Class 6' },
  { value: '7', label: 'Class 7' },
  { value: '8', label: 'Class 8' },
  { value: '9', label: 'Class 9' },
  { value: '10', label: 'Class 10' },
];

export function StudentDataPage() {
  const [sessions, setSessions] = useState<RawSession[]>([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const [loading, setLoading] = useState(true);
  const [search, setSearch] = useState('');
  const [loginFilter, setLoginFilter] = useState('all');
  const [classFilter, setClassFilter] = useState('all');
  const [selected, setSelected] = useState<RawSession | null>(null);
  const [sheetSessionId, setSheetSessionId] = useState<string | null>(null);
  const [resettingId, setResettingId] = useState<string | null>(null);
  const [bulkResetting, setBulkResetting] = useState(false);
  const [showResetModal, setShowResetModal] = useState(false);
  const [resetTargetClass, setResetTargetClass] = useState<string>('all');
  const [actionMessage, setActionMessage] = useState('');
  const [actionError, setActionError] = useState('');
  const [dbStats, setDbStats] = useState<{ inProgress: number; submitted: number } | null>(null);

  const loadCandidates = useCallback(() => {
    setLoading(true);
    listCandidates({
      page,
      limit: PAGE_SIZE,
      search: search.trim() || undefined,
      studentClass: classFilter !== 'all' ? classFilter : undefined
    }).then((res: any) => {
      setSessions((res.candidates || []).map((candidate: any) => ({
        id: candidate.session?.id || `candidate-${candidate.id}`,
        candidate_id: candidate.id,
        exam_id: candidate.session?.exam_id || null,
        class_id: null,
        status: candidate.session?.status || 'NOT_STARTED',
        current_subject_index: null,
        current_question_index: null,
        question_started_at: null,
        started_at: candidate.session?.started_at || null,
        submitted_at: candidate.session?.submitted_at || null,
        last_activity_at: candidate.presence?.updated_at || candidate.last_verified_at || candidate.created_at,
        proctoring_warning_count: candidate.session?.proctoring_warning_count || 0,
        total_score: candidate.session?.total_score || null,
        max_score: candidate.session?.max_score || null,
        exam_candidates: candidate,
        exams: candidate.session?.exam || candidate.active_exam || null,
        presence_stage: candidate.presence?.stage || null,
        is_likely_disconnected: false,
      })));
      setTotal(res.total || 0);
      if (res.stats) {
        setDbStats(res.stats);
      }
      setLoading(false);
    }).catch((err: unknown) => {
      console.error('[StudentDataPage] load failed:', err);
      setLoading(false);
    });
  }, [page, search, classFilter]);

  useEffect(() => {
    loadCandidates();
  }, [loadCandidates]);

  useEffect(() => {
    const timer = setInterval(() => {
      if (document.hidden) return;
      listCandidates({
        page,
        limit: PAGE_SIZE,
        search: search.trim() || undefined,
        studentClass: classFilter !== 'all' ? classFilter : undefined
      }).then((res: any) => {
        if (res.candidates) {
          setSessions((res.candidates || []).map((candidate: any) => ({
            id: candidate.session?.id || `candidate-${candidate.id}`,
            candidate_id: candidate.id,
            exam_id: candidate.session?.exam_id || null,
            class_id: null,
            status: candidate.session?.status || 'NOT_STARTED',
            current_subject_index: null,
            current_question_index: null,
            question_started_at: null,
            started_at: candidate.session?.started_at || null,
            submitted_at: candidate.session?.submitted_at || null,
            last_activity_at: candidate.presence?.updated_at || candidate.last_verified_at || candidate.created_at,
            proctoring_warning_count: candidate.session?.proctoring_warning_count || 0,
            total_score: candidate.session?.total_score || null,
            max_score: candidate.session?.max_score || null,
            exam_candidates: candidate,
            exams: candidate.session?.exam || candidate.active_exam || null,
            presence_stage: candidate.presence?.stage || null,
            is_likely_disconnected: false,
          })));
          setTotal(res.total || 0);
          if (res.stats) setDbStats(res.stats);
        }
      }).catch(() => {});
    }, 10000);
    return () => clearInterval(timer);
  }, [page, search, classFilter]);

  const handleResetAttempt = async (s: RawSession) => {
    const candidateName = s.exam_candidates?.full_name || 'this student';
    const regId = s.exam_candidates?.registration_id || '';
    if (!window.confirm(`Delete exam attempt and reset for ${candidateName} (${regId})?\n\nThis will completely delete submitted answers, session state, and check-in records so the student can start the examination fresh.\n\nRegistration and hall ticket records remain intact.`)) {
      return;
    }
    setResettingId(s.candidate_id);
    setActionMessage('');
    setActionError('');
    try {
      const res: any = await resetCandidateExamAttempt(s.candidate_id, 'Admin manual reset from Student Data page');
      setActionMessage(res?.message || `Exam attempt for ${candidateName} reset successfully. Student can now start fresh!`);
      if (selected?.candidate_id === s.candidate_id) {
        setSelected(null);
      }
      loadCandidates();
    } catch (err: any) {
      setActionError(err instanceof Error ? err.message : 'Failed to reset student exam attempt.');
    } finally {
      setResettingId(null);
    }
  };

  const handleBulkReset = async (targetClass: string) => {
    const isAll = targetClass === 'all';
    const classLabel = isAll ? 'ALL CLASSES (Classes 6 to 10)' : `Class ${targetClass}`;
    if (!window.confirm(`Are you sure you want to reset ALL exam attempts for ${classLabel} students?\n\nEvery student in ${classLabel} who already completed or submitted the exam will have their attempt cleared, allowing them to test and write the exam fresh.\n\nRegistration data will NOT be deleted.`)) {
      return;
    }
    setBulkResetting(true);
    setActionMessage('');
    setActionError('');
    try {
      const res: any = await bulkResetExamAttempts({
        studentClass: targetClass,
        reason: `Admin bulk reset for ${classLabel} testing`
      });
      setActionMessage(res?.message || `${classLabel} exam attempts were successfully reset. Students can start fresh!`);
      setShowResetModal(false);
      loadCandidates();
    } catch (err: any) {
      setActionError(err instanceof Error ? err.message : `Failed to bulk reset ${classLabel} student attempts.`);
    } finally {
      setBulkResetting(false);
    }
  };

  const filtered = useMemo(() => {
    return sessions.filter((s) => {
      const candidate = s.exam_candidates;
      if (search) {
        const q = search.toLowerCase();
        const hay = `${candidate?.full_name || ''} ${candidate?.registration_id || ''} ${candidate?.hall_ticket_number || ''}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      if (loginFilter !== 'all') {
        const stage = s.presence_stage || 'NOT_STARTED';
        if (stage !== loginFilter) return false;
      }
      if (classFilter !== 'all') {
        const c = String(candidate?.student_class || '').replace(/\D/g, '');
        if (c !== classFilter) return false;
      }
      return true;
    });
  }, [sessions, search, loginFilter, classFilter]);

  const submittedOnPage = filtered.filter((s) => s.status === 'SUBMITTED').length;
  const inProgressOnPage = filtered.filter((s) => s.status === 'IN_PROGRESS').length;
  const totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE));

  return (
    <PageContainer>
      <div className="mb-6">
        <h1 className="text-xl font-bold text-ink-900 tracking-tight">Student Data</h1>
        <p className="text-sm text-ink-500 mt-1">
          Every registered exam session — registration, hall ticket, class, exam, login and exam status, and timing — pulled live from the exam database.
        </p>
      </div>

      <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 mb-4">
        <CountTile label="Total Records" value={total} tone="neutral" />
        <CountTile label="On This Page" value={filtered.length} tone="brand" />
        <CountTile label="In Progress" value={dbStats ? dbStats.inProgress : inProgressOnPage} tone="warning" />
        <CountTile label="Submitted" value={dbStats ? dbStats.submitted : submittedOnPage} tone="success" />
      </div>

      {actionMessage && (
        <div className="mb-4 rounded-lg bg-emerald-50 border border-emerald-200 p-3.5 flex items-center justify-between gap-3 text-emerald-800 text-sm">
          <div className="flex items-center gap-2">
            <CheckCircle2 size={16} className="text-emerald-600 shrink-0" />
            <span>{actionMessage}</span>
          </div>
          <button onClick={() => setActionMessage('')} className="text-emerald-600 hover:text-emerald-800 text-xs font-semibold">Dismiss</button>
        </div>
      )}

      {actionError && (
        <div className="mb-4 rounded-lg bg-red-50 border border-red-200 p-3.5 flex items-center justify-between gap-3 text-red-800 text-sm">
          <div className="flex items-center gap-2">
            <AlertCircle size={16} className="text-red-600 shrink-0" />
            <span>{actionError}</span>
          </div>
          <button onClick={() => setActionError('')} className="text-red-600 hover:text-red-800 text-xs font-semibold">Dismiss</button>
        </div>
      )}

      <Card className="mb-4">
        <CardBody className="flex flex-col gap-3 lg:flex-row lg:items-center">
          <div className="flex-1 min-w-0">
            <SearchInput
              value={search}
              onChange={(v) => { setSearch(v); setPage(1); }}
              placeholder="Search by name, registration ID, or hall ticket…"
            />
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Select
              value={classFilter}
              onChange={(v) => { setClassFilter(v); setPage(1); }}
              options={CLASS_FILTER_OPTIONS}
            />
            <Select value={loginFilter} onChange={setLoginFilter} options={LOGIN_STATUS_OPTIONS} />
            <Button
              variant="secondary"
              size="sm"
              icon={<RotateCcw size={13} className="text-red-500" />}
              disabled={bulkResetting}
              onClick={() => {
                setResetTargetClass(classFilter !== 'all' ? classFilter : 'all');
                setShowResetModal(true);
              }}
              title="Reset student exam attempts so they can re-take the exam"
            >
              {bulkResetting
                ? 'Resetting...'
                : classFilter === 'all'
                ? 'Reset All Exams'
                : `Reset Class ${classFilter} Exams`}
            </Button>
            <Button
              variant="secondary"
              size="sm"
              icon={<RotateCcw size={13} />}
              onClick={() => loadCandidates()}
              title="Refresh list"
            >
              Refresh
            </Button>
          </div>
        </CardBody>
      </Card>

      {loading ? (
        <LoadingState label="Loading student data…" />
      ) : filtered.length === 0 ? (
        <Card><EmptyState icon={<IdCard size={22} />} title="No student records found" description="Adjust your filters or search terms." /></Card>
      ) : (
        <Card className="overflow-hidden">
          <div className="overflow-x-auto scrollbar-thin">
            <table className="min-w-full divide-y divide-ink-100">
              <thead>
                <tr className="bg-ink-50/60">
                  <Th>Student</Th>
                  <Th>Class</Th>
                  <Th>Exam</Th>
                  <Th>Login Status</Th>
                  <Th>Exam Status</Th>
                  <Th>Start Time</Th>
                  <Th>Completion Time</Th>
                  <Th>Action</Th>
                </tr>
              </thead>
              <tbody className="divide-y divide-ink-100">
                {filtered.map((s) => {
                  const candidate = s.exam_candidates;
                  const displayStatus = deriveStatus(s) as SessionDisplayStatus;
                  const loginMeta = s.presence_stage ? presenceStageMeta[s.presence_stage] : null;
                  const hasAttempt = s.status !== 'NOT_STARTED' || s.presence_stage === 'COMPLETED' || Boolean(s.started_at);
                  const isResetting = resettingId === s.candidate_id;

                  return (
                    <tr key={s.id} onClick={() => setSelected(s)} className="cursor-pointer hover:bg-ink-50/70 transition-colors">
                      <td className="px-4 py-3">
                        <p className="text-sm font-medium text-ink-900 truncate">{candidate?.full_name || 'Unknown'}</p>
                        <p className="text-xs text-ink-400 truncate">{candidate?.registration_id || '—'} · {candidate?.hall_ticket_number || 'Not Available'}</p>
                      </td>
                      <td className="px-4 py-3 text-sm text-ink-600">{candidate?.student_class || '—'}</td>
                      <td className="px-4 py-3 text-sm text-ink-600 max-w-[160px] truncate">{s.exams?.exam_name || '—'}</td>
                      <td className="px-4 py-3">
                        {loginMeta ? <Badge tone={loginMeta.tone}>{loginMeta.label}</Badge> : <Badge tone="neutral">Not Started</Badge>}
                      </td>
                      <td className="px-4 py-3"><Badge tone={sessionDisplayStatusMeta[displayStatus].tone} dot>{statusLabel(s)}</Badge></td>
                      <td className="px-4 py-3 text-xs text-ink-500 whitespace-nowrap">{formatDateTime(s.started_at)}</td>
                      <td className="px-4 py-3 text-xs text-ink-500 whitespace-nowrap">{formatDateTime(s.submitted_at)}</td>
                      <td className="px-4 py-3 whitespace-nowrap text-right" onClick={(e) => e.stopPropagation()}>
                        {hasAttempt ? (
                          <Button
                            size="sm"
                            variant="danger"
                            icon={<RotateCcw size={12} />}
                            disabled={isResetting}
                            onClick={() => handleResetAttempt(s)}
                            title="Delete student exam attempt to let them start fresh"
                          >
                            {isResetting ? 'Resetting…' : 'Reset Exam'}
                          </Button>
                        ) : (
                          <span className="text-xs text-ink-300">—</span>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          <div className="flex items-center justify-between px-4 py-3 border-t border-ink-100">
            <span className="text-xs text-ink-500">Page {page} of {totalPages} · {total} total</span>
            <div className="flex items-center gap-2">
              <Button size="sm" variant="secondary" icon={<ChevronLeft size={14} />} disabled={page <= 1} onClick={() => setPage((p) => Math.max(1, p - 1))}>Prev</Button>
              <Button size="sm" variant="secondary" icon={<ChevronRight size={14} />} disabled={page >= totalPages} onClick={() => setPage((p) => p + 1)}>Next</Button>
            </div>
          </div>
        </Card>
      )}

      <Modal
        open={!!selected}
        onClose={() => setSelected(null)}
        title={selected?.exam_candidates?.full_name || 'Student Details'}
        subtitle={selected ? `${selected.exam_candidates?.registration_id || '—'} · ${selected.exam_candidates?.hall_ticket_number || 'Hall ticket: Not Available'}` : ''}
        size="lg"
      >
        {selected && (
          <div className="space-y-4">
            <div className="grid grid-cols-2 sm:grid-cols-3 gap-3">
              <InfoTile label="Class" value={selected.exam_candidates?.student_class || '—'} />
              <InfoTile label="Exam" value={selected.exams?.exam_name || '—'} />
              <InfoTile
                label="Login Status"
                value={selected.presence_stage ? <Badge tone={presenceStageMeta[selected.presence_stage].tone}>{presenceStageMeta[selected.presence_stage].label}</Badge> : <Badge tone="neutral">Not Started</Badge>}
              />
              <InfoTile
                label="Exam Status"
                value={<Badge tone={sessionDisplayStatusMeta[deriveStatus(selected) as SessionDisplayStatus].tone} dot>{statusLabel(selected)}</Badge>}
              />
              <InfoTile label="Start Time" value={formatDateTime(selected.started_at)} />
              <InfoTile label="Completion Time" value={formatDateTime(selected.submitted_at)} />
            </div>

            {selected.status === 'SUBMITTED' && (
              <Card className="bg-ink-50/50">
                <CardBody className="flex items-center justify-between">
                  <div>
                    <p className="text-sm font-medium text-ink-700">Score</p>
                    <p className="text-xs text-ink-400 mt-0.5">Server-scored on submission</p>
                  </div>
                  <p className="text-lg font-bold text-ink-900 tabular-nums">
                    {selected.total_score ?? 0} / {selected.max_score ?? 0}
                    {selected.max_score ? ` · ${Math.round(((selected.total_score ?? 0) / selected.max_score) * 1000) / 10}%` : ''}
                  </p>
                </CardBody>
              </Card>
            )}

            <div className="grid grid-cols-2 gap-3">
              <InfoTile label="Violations" value={selected.proctoring_warning_count ?? 0} />
              <InfoTile label="Likely Disconnected" value={selected.is_likely_disconnected ? 'Yes' : 'No'} />
            </div>

            {!selected.id.startsWith('candidate-') && selected.status !== 'NOT_STARTED' && (
              <Button variant="primary" className="w-full" onClick={() => setSheetSessionId(selected.id)}>View Exam Attempt (all answers)</Button>
            )}

            <div className="rounded-lg border border-red-200 bg-red-50/40 p-3.5 space-y-2">
              <div className="flex items-center justify-between gap-2">
                <div>
                  <p className="text-sm font-semibold text-red-900 flex items-center gap-1.5">
                    <RotateCcw size={14} className="text-red-600" />
                    Reset Student Exam
                  </p>
                  <p className="text-xs text-red-700 mt-0.5">
                    Delete submitted attempt and clear answers so this student can take the exam completely fresh from question 1.
                  </p>
                </div>
                <Button
                  variant="danger"
                  size="sm"
                  disabled={resettingId === selected.candidate_id}
                  onClick={() => handleResetAttempt(selected)}
                >
                  {resettingId === selected.candidate_id ? 'Resetting…' : 'Delete & Start Fresh'}
                </Button>
              </div>
            </div>

            {selected.candidate_id && <DeviceSessionPanel key={selected.candidate_id} candidateId={selected.candidate_id} />}
          </div>
        )}
      </Modal>
      <AttemptAnswerSheet sessionId={sheetSessionId} onClose={() => setSheetSessionId(null)} />
    
      <Modal
        open={showResetModal}
        onClose={() => setShowResetModal(false)}
        title="Reset Student Exam Attempts"
        subtitle="Clear student attempts so they can test and re-take the exam fresh"
        size="md"
        footer={
          <div className="flex items-center justify-end gap-2 w-full">
            <Button variant="secondary" onClick={() => setShowResetModal(false)}>
              Cancel
            </Button>
            <Button
              variant="danger"
              disabled={bulkResetting}
              onClick={() => handleBulkReset(resetTargetClass)}
            >
              {bulkResetting ? 'Resetting...' : (resetTargetClass === 'all' ? 'Reset All Classes Exams' : `Reset Class ${resetTargetClass} Exams`)}
            </Button>
          </div>
        }
      >
        <div className="space-y-4">
          <p className="text-sm text-ink-600">
            Select the class of students to reset. Their exam sessions, answers, and completion records will be cleared so they can log in and take the exam again.
          </p>
          <div className="bg-amber-50 border border-amber-200 rounded-lg p-3 text-xs text-amber-800">
            <strong>Note:</strong> Registration data, Aadhaar credentials, and candidate profiles are preserved. Only the exam attempt and answers are reset.
          </div>
          <div>
            <label className="block text-xs font-semibold uppercase tracking-wider text-ink-500 mb-1.5">
              Select Target Class
            </label>
            <Select
              value={resetTargetClass}
              onChange={setResetTargetClass}
              options={RESET_CLASS_OPTIONS}
            />
          </div>
        </div>
      </Modal>
    </PageContainer>
  );
}

type DeviceSession = { createdAt: string; lastSeenAt: string; expiresAt: string; tokenExpiresAt: string; active: boolean };

// Shows the student's single device lease and lets an admin release a
// stuck one (e.g. a crashed laptop) so the student can sign in elsewhere.
// Release is audit-logged with the reason and never issues a login.
function DeviceSessionPanel({ candidateId }: { candidateId: string }) {
  const [session, setSession] = useState<DeviceSession | null>(null);
  const [loading, setLoading] = useState(true);
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');

  const load = () => getCandidateDeviceSession(candidateId)
    .then((data: { deviceSession: DeviceSession | null }) => setSession(data.deviceSession))
    .catch((err: unknown) => setError(err instanceof Error ? err.message : 'Unable to load the device session.'))
    .finally(() => setLoading(false));
  // Keyed by candidate in the parent, so state starts fresh per student.
  useEffect(() => { load(); }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const release = async () => {
    if (reason.trim().length < 3) { setError('Enter a reason (at least 3 characters).'); return; }
    if (!window.confirm('Release this device session? The current device will be signed out, and the student must log in again with their own credentials.')) return;
    setBusy(true); setError(''); setMessage('');
    try {
      await releaseCandidateDeviceSession(candidateId, reason.trim());
      setMessage('Device session released. The student can now log in on another device.');
      setReason('');
      load();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to release the device session.');
    } finally { setBusy(false); }
  };

  return (
    <div className="rounded-lg border border-ink-200 p-3 space-y-3">
      <div className="flex items-center justify-between gap-2">
        <p className="text-sm font-semibold text-ink-900">Device Session</p>
        {!loading && (session
          ? <Badge tone={session.active ? 'success' : 'neutral'}>{session.active ? 'Active device' : 'Expired lease'}</Badge>
          : <Badge tone="neutral">No device signed in</Badge>)}
      </div>
      {loading ? <p className="text-xs text-ink-500">Loading…</p> : session && (
        <>
          <div className="grid grid-cols-2 gap-3">
            <InfoTile label="Signed In" value={formatDateTime(session.createdAt)} />
            <InfoTile label="Last Seen" value={formatDateTime(session.lastSeenAt)} />
          </div>
          <div className="flex flex-col gap-2 sm:flex-row">
            <TextInput value={reason} onChange={setReason} placeholder="Reason for release (required)" disabled={busy} />
            <Button variant="danger" size="sm" onClick={release} disabled={busy || reason.trim().length < 3}>
              {busy ? 'Releasing…' : 'Release device'}
            </Button>
          </div>
        </>
      )}
      {message && <p className="text-xs text-success-600" role="status">{message}</p>}
      {error && <p className="text-xs text-danger-600" role="alert">{error}</p>}
    </div>
  );
}

function Th({ children }: { children: React.ReactNode }) {
  return <th className="px-4 py-3 text-left text-xs font-semibold uppercase tracking-wider text-ink-500 whitespace-nowrap">{children}</th>;
}

function CountTile({ label, value, tone }: { label: string; value: number; tone: string }) {
  const tones: Record<string, string> = { brand: 'text-brand-600', success: 'text-success-600', danger: 'text-danger-600', warning: 'text-warning-600', neutral: 'text-ink-700', accent: 'text-accent-600' };
  return (
    <div className="rounded-lg border border-ink-200 bg-surface px-3 py-2.5">
      <p className={`text-xl font-bold tabular-nums ${tones[tone]}`}>{value}</p>
      <p className="text-xs text-ink-500">{label}</p>
    </div>
  );
}

function InfoTile({ label, value }: { label: string; value: React.ReactNode }) {
  return (
    <div className="rounded-lg bg-ink-50 px-3 py-2.5">
      <p className="text-[11px] text-ink-400 uppercase tracking-wide font-semibold">{label}</p>
      <div className="text-sm font-semibold text-ink-900 mt-1 truncate">{value}</div>
    </div>
  );
}
