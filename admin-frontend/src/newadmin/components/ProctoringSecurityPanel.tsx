import React, { useEffect, useState, useCallback } from 'react';
import { ShieldAlert, CheckCircle2, Camera, Sliders, ClipboardList } from 'lucide-react';
import {
  fetchProctoringAlerts,
  updateProctoringAlert,
  fetchProctoringActions,
  fetchProctoringEvidence,
  fetchProctoringPolicy,
  updateProctoringPolicy
} from '../../services/proctoringControls';
import { apiGetBlob } from '../../services/apiClient';

interface AlertItem {
  id: string;
  alert_type: string;
  severity: string;
  risk_score: number;
  title: string;
  description?: string | null;
  status: string;
  created_at: string;
  exam_candidates?: { full_name?: string; registration_id?: string; student_class?: string } | null;
}

interface ActionItem {
  id: string;
  action_type: string;
  reason: string;
  risk_score_at_action: number;
  previous_status?: string | null;
  resulting_status?: string | null;
  created_at: string;
  exam_candidates?: { full_name?: string; registration_id?: string } | null;
  admin_users?: { name?: string; email?: string } | null;
}

interface EvidenceItem {
  id: string;
  source: string;
  evidenceType: string;
  storageBucket: string;
  storagePath: string;
  imageUrl?: string;
  capturedAt: string;
  candidate?: { full_name?: string; registration_id?: string; student_class?: string } | null;
}

interface PolicyData {
  warnThreshold: number;
  highRiskThreshold: number;
  criticalThreshold: number;
  autoAlertEnabled: boolean;
  eventWeights: Record<string, number>;
}

function EvidencePreview({ imageUrl, alt }: { imageUrl?: string; alt: string }) {
  const [blobUrl, setBlobUrl] = useState<string>('');
  useEffect(() => {
    if (!imageUrl) return undefined;
    let active = true;
    let createdUrl = '';
    apiGetBlob(imageUrl)
      .then((blob) => {
        if (!active) return;
        createdUrl = URL.createObjectURL(blob);
        setBlobUrl(createdUrl);
      })
      .catch(() => {});
    return () => {
      active = false;
      if (createdUrl) URL.revokeObjectURL(createdUrl);
    };
  }, [imageUrl]);

  if (!blobUrl) {
    return (
      <div className="w-20 h-14 bg-slate-100 rounded border border-slate-200 flex items-center justify-center text-slate-400">
        <Camera className="w-4 h-4" />
      </div>
    );
  }
  return <img src={blobUrl} alt={alt} className="w-20 h-14 object-cover rounded border border-slate-200" />;
}

export function ProctoringSecurityPanel({
  examId,
  refreshTrigger
}: {
  examId: string;
  refreshTrigger: number;
}) {
  const [alerts, setAlerts] = useState<AlertItem[]>([]);
  const [actions, setActions] = useState<ActionItem[]>([]);
  const [evidence, setEvidence] = useState<EvidenceItem[]>([]);
  const [policy, setPolicy] = useState<PolicyData | null>(null);
  const [savingPolicy, setSavingPolicy] = useState(false);
  const [policyMessage, setPolicyMessage] = useState('');
  const [errorMsg, setErrorMsg] = useState('');

  const loadAll = useCallback(async () => {
    if (!examId) return;
    setErrorMsg('');
    try {
      const [alRes, actRes, evRes, polRes] = await Promise.all([
        fetchProctoringAlerts({ examId }),
        fetchProctoringActions({ examId }),
        fetchProctoringEvidence({ examId }),
        fetchProctoringPolicy(examId)
      ]);
      if (Array.isArray(alRes?.alerts)) setAlerts(alRes.alerts);
      if (Array.isArray(actRes?.actions)) setActions(actRes.actions);
      if (Array.isArray(evRes?.evidence)) setEvidence(evRes.evidence);
      if (polRes?.policy) setPolicy(polRes.policy);
    } catch (err: unknown) {
      setErrorMsg(err instanceof Error ? err.message : 'Unable to load proctoring security panel');
    }
  }, [examId]);

  useEffect(() => {
    void loadAll();
  }, [loadAll, refreshTrigger]);

  const handleAlertStatus = async (alertId: string, status: 'ACKNOWLEDGED' | 'RESOLVED') => {
    try {
      await updateProctoringAlert(alertId, status);
      await loadAll();
    } catch (err: unknown) {
      setErrorMsg(err instanceof Error ? err.message : 'Unable to update alert');
    }
  };

  const handleSavePolicy = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!policy) return;
    setSavingPolicy(true);
    setPolicyMessage('');
    setErrorMsg('');
    try {
      const res = await updateProctoringPolicy({
        examId,
        warnThreshold: policy.warnThreshold,
        highRiskThreshold: policy.highRiskThreshold,
        criticalThreshold: policy.criticalThreshold,
        autoAlertEnabled: policy.autoAlertEnabled,
        eventWeights: policy.eventWeights
      });
      if (res?.policy) setPolicy(res.policy);
      setPolicyMessage('Risk scoring policy saved cleanly.');
    } catch (err: unknown) {
      setErrorMsg(err instanceof Error ? err.message : 'Unable to save policy');
    } finally {
      setSavingPolicy(false);
    }
  };

  return (
    <div className="space-y-5">
      {errorMsg && (
        <div className="bg-red-50 border border-red-200 text-red-800 text-xs px-4 py-2.5 rounded-xl">
          {errorMsg}
        </div>
      )}

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
        {/* Security Alerts Queue */}
        <div className="bg-white border border-slate-200 rounded-xl shadow-sm overflow-hidden">
          <div className="px-4 py-3 border-b border-slate-200 flex items-center justify-between">
            <h4 className="text-xs font-bold text-slate-800 flex items-center gap-2 uppercase">
              <ShieldAlert className="w-4 h-4 text-red-600" />
              Security Alerts ({alerts.length})
            </h4>
          </div>
          <div className="max-h-96 overflow-y-auto divide-y divide-slate-100 text-xs">
            {alerts.length === 0 ? (
              <div className="p-8 text-center text-slate-400">No security alerts triggered for this exam.</div>
            ) : (
              alerts.map((a) => (
                <div key={a.id} className="p-3.5 space-y-1.5">
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-bold text-slate-900">
                      {a.exam_candidates?.full_name || 'Student'} ({a.exam_candidates?.registration_id || '—'})
                    </span>
                    <span
                      className={`px-2 py-0.5 rounded-full text-[10px] font-bold ${
                        a.severity === 'CRITICAL'
                          ? 'bg-red-600 text-white'
                          : a.severity === 'HIGH'
                            ? 'bg-red-100 text-red-800'
                            : 'bg-amber-100 text-amber-800'
                      }`}
                    >
                      {a.severity} · Score {a.risk_score}
                    </span>
                  </div>
                  <div className="font-semibold text-slate-700">{a.title}</div>
                  {a.description && <div className="text-[11px] text-slate-500">{a.description}</div>}
                  <div className="flex items-center justify-between pt-1">
                    <span className="text-[10px] text-slate-400">
                      Status: <strong>{a.status}</strong> • {new Date(a.created_at).toLocaleTimeString()}
                    </span>
                    {a.status !== 'RESOLVED' && (
                      <div className="flex gap-1.5">
                        {a.status === 'OPEN' && (
                          <button
                            type="button"
                            onClick={() => handleAlertStatus(a.id, 'ACKNOWLEDGED')}
                            className="px-2 py-1 rounded bg-amber-50 text-amber-800 font-semibold hover:bg-amber-100"
                          >
                            Acknowledge
                          </button>
                        )}
                        <button
                          type="button"
                          onClick={() => handleAlertStatus(a.id, 'RESOLVED')}
                          className="px-2 py-1 rounded bg-emerald-50 text-emerald-800 font-semibold hover:bg-emerald-100"
                        >
                          Resolve
                        </button>
                      </div>
                    )}
                  </div>
                </div>
              ))
            )}
          </div>
        </div>

        {/* Immutable Intervention Actions Log */}
        <div className="bg-white border border-slate-200 rounded-xl shadow-sm overflow-hidden">
          <div className="px-4 py-3 border-b border-slate-200 flex items-center justify-between">
            <h4 className="text-xs font-bold text-slate-800 flex items-center gap-2 uppercase">
              <ClipboardList className="w-4 h-4 text-slate-700" />
              Admin Interventions Log ({actions.length})
            </h4>
          </div>
          <div className="max-h-96 overflow-y-auto divide-y divide-slate-100 text-xs">
            {actions.length === 0 ? (
              <div className="p-8 text-center text-slate-400">No interventions recorded yet.</div>
            ) : (
              actions.map((act) => (
                <div key={act.id} className="p-3.5 space-y-1">
                  <div className="flex items-center justify-between">
                    <span className="font-bold text-slate-900">
                      {act.action_type} — {act.exam_candidates?.full_name || 'Student'}
                    </span>
                    <span className="text-[10px] text-slate-500">
                      {act.previous_status} → {act.resulting_status}
                    </span>
                  </div>
                  <div className="text-[11px] text-slate-700">Reason: {act.reason}</div>
                  <div className="text-[10px] text-slate-400 flex justify-between">
                    <span>By: {act.admin_users?.name || act.admin_users?.email || 'Admin'} (Risk {act.risk_score_at_action})</span>
                    <span>{new Date(act.created_at).toLocaleTimeString()}</span>
                  </div>
                </div>
              ))
            )}
          </div>
        </div>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
        {/* Evidence Review */}
        <div className="bg-white border border-slate-200 rounded-xl shadow-sm overflow-hidden">
          <div className="px-4 py-3 border-b border-slate-200 flex items-center justify-between">
            <h4 className="text-xs font-bold text-slate-800 flex items-center gap-2 uppercase">
              <Camera className="w-4 h-4 text-blue-600" />
              Evidence Review Metadata ({evidence.length})
            </h4>
            <span className="text-[10px] text-slate-400">Private Object Storage References</span>
          </div>
          <div className="max-h-80 overflow-y-auto divide-y divide-slate-100 text-xs">
            {evidence.length === 0 ? (
              <div className="p-8 text-center text-slate-400">No evidence captures indexed for this exam.</div>
            ) : (
              evidence.map((ev) => (
                <div key={ev.id} className="p-3 flex items-center gap-3">
                  <EvidencePreview imageUrl={ev.imageUrl} alt={ev.evidenceType} />
                  <div className="flex-1 min-w-0">
                    <div className="font-bold text-slate-900 truncate">
                      {ev.candidate?.full_name || 'Candidate'} ({ev.candidate?.registration_id || '—'})
                    </div>
                    <div className="text-[11px] text-slate-600">{ev.evidenceType} · Bucket: {ev.storageBucket}</div>
                    <div className="text-[10px] text-slate-400 truncate">{ev.storagePath}</div>
                  </div>
                  <span className="text-[10px] text-slate-400 shrink-0">
                    {new Date(ev.capturedAt).toLocaleTimeString()}
                  </span>
                </div>
              ))
            )}
          </div>
        </div>

        {/* Configurable Risk Policy */}
        <div className="bg-white border border-slate-200 rounded-xl shadow-sm overflow-hidden">
          <div className="px-4 py-3 border-b border-slate-200 flex items-center justify-between">
            <h4 className="text-xs font-bold text-slate-800 flex items-center gap-2 uppercase">
              <Sliders className="w-4 h-4 text-indigo-600" />
              Risk Scoring Policy (No Single-Event Auto-Disqualify)
            </h4>
          </div>
          {policy ? (
            <form onSubmit={handleSavePolicy} className="p-4 space-y-3 text-xs">
              <div className="grid grid-cols-3 gap-2.5">
                <div>
                  <label className="block text-[10px] font-semibold text-slate-500 mb-1">Medium Warn Threshold</label>
                  <input
                    type="number"
                    min={1}
                    max={500}
                    value={policy.warnThreshold}
                    onChange={(e) => setPolicy({ ...policy, warnThreshold: Number(e.target.value) })}
                    className="w-full border border-slate-300 rounded px-2 py-1.5"
                  />
                </div>
                <div>
                  <label className="block text-[10px] font-semibold text-slate-500 mb-1">High-Risk Threshold</label>
                  <input
                    type="number"
                    min={1}
                    max={500}
                    value={policy.highRiskThreshold}
                    onChange={(e) => setPolicy({ ...policy, highRiskThreshold: Number(e.target.value) })}
                    className="w-full border border-slate-300 rounded px-2 py-1.5"
                  />
                </div>
                <div>
                  <label className="block text-[10px] font-semibold text-slate-500 mb-1">Critical Alert Threshold</label>
                  <input
                    type="number"
                    min={1}
                    max={500}
                    value={policy.criticalThreshold}
                    onChange={(e) => setPolicy({ ...policy, criticalThreshold: Number(e.target.value) })}
                    className="w-full border border-slate-300 rounded px-2 py-1.5"
                  />
                </div>
              </div>

              <div className="grid grid-cols-2 sm:grid-cols-3 gap-2 max-h-40 overflow-y-auto border border-slate-100 rounded p-2 bg-slate-50">
                {Object.entries(policy.eventWeights).map(([evKey, val]) => (
                  <label key={evKey} className="flex items-center justify-between gap-2 text-[10px] bg-white border border-slate-200 rounded px-2 py-1">
                    <span className="font-mono truncate" title={evKey}>{evKey}</span>
                    <input
                      type="number"
                      min={0}
                      max={50}
                      value={val}
                      onChange={(e) =>
                        setPolicy({
                          ...policy,
                          eventWeights: { ...policy.eventWeights, [evKey]: Number(e.target.value) }
                        })
                      }
                      className="w-12 border border-slate-300 rounded px-1 py-0.5 text-right"
                    />
                  </label>
                ))}
              </div>

              <div className="flex items-center justify-between pt-1">
                <label className="flex items-center gap-2 text-[11px] font-semibold text-slate-700">
                  <input
                    type="checkbox"
                    checked={policy.autoAlertEnabled}
                    onChange={(e) => setPolicy({ ...policy, autoAlertEnabled: e.target.checked })}
                  />
                  Generate Real-Time Alerts
                </label>
                <button
                  type="submit"
                  disabled={savingPolicy}
                  className="bg-slate-900 hover:bg-slate-800 text-white font-bold px-3.5 py-1.5 rounded-lg"
                >
                  {savingPolicy ? 'Saving...' : 'Save Risk Policy'}
                </button>
              </div>
              {policyMessage && (
                <div className="text-emerald-700 font-semibold flex items-center gap-1">
                  <CheckCircle2 className="w-3.5 h-3.5" />
                  {policyMessage}
                </div>
              )}
            </form>
          ) : (
            <div className="p-6 text-xs text-slate-400">Loading policy configuration...</div>
          )}
        </div>
      </div>
    </div>
  );
}

