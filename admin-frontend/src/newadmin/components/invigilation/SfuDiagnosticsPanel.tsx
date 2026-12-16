import React, { useState } from 'react';
import { Activity, ChevronDown, ChevronUp, ShieldCheck } from 'lucide-react';
import {
  useInvigilationMediaMetrics,
  useSfuDiagnostics
} from '../../context/InvigilationStoreContext';

export const SfuDiagnosticsPanel = React.memo(function SfuDiagnosticsPanel() {
  const [expanded, setExpanded] = useState(false);
  const metrics = useInvigilationMediaMetrics();
  const diagnostics = useSfuDiagnostics();

  return (
    <div className="bg-white border border-slate-200 rounded-xl shadow-sm overflow-hidden">
      <button
        type="button"
        onClick={() => setExpanded((v) => !v)}
        className="w-full px-4 py-2.5 flex items-center justify-between text-xs font-semibold text-slate-700 hover:bg-slate-50"
      >
        <div className="flex flex-wrap items-center gap-3">
          <span className="flex items-center gap-1.5 text-slate-900 font-bold">
            <Activity className="w-3.5 h-3.5 text-sky-600" />
            SFU Media Diagnostics &amp; Capacity
          </span>
          <span
            className={`px-2 py-0.5 rounded-full text-[10px] font-bold ${
              metrics.capacityReached
                ? 'bg-amber-100 text-amber-800 border border-amber-200'
                : 'bg-emerald-50 text-emerald-700 border border-emerald-200'
            }`}
          >
            Video Slots: {metrics.activeVideoSlots} / {metrics.maxVideoSlots}
          </span>
          <span className="text-[11px] text-slate-500">
            Session: {metrics.adminSessionId ? metrics.adminSessionId.slice(0, 10) : 'Idle'} • SyncSeq: {metrics.lastSyncSeq || '—'}
          </span>
        </div>
        {expanded ? <ChevronUp className="w-4 h-4 text-slate-400" /> : <ChevronDown className="w-4 h-4 text-slate-400" />}
      </button>

      {expanded && (
        <div className="border-t border-slate-200 p-4 space-y-3 bg-slate-50/70">
          {metrics.capacityReached && (
            <div className="bg-amber-50 border border-amber-200 text-amber-900 px-3 py-2 rounded-lg text-[11px] font-medium">
              Browser WebRTC video decoder budget reached ({metrics.maxVideoSlots} concurrent tracks). Hidden cards paginate/LRU-evict automatically to maintain smooth real-time playback.
            </div>
          )}
          <div className="flex items-center justify-between text-[11px] text-slate-500">
            <span className="flex items-center gap-1">
              <ShieldCheck className="w-3.5 h-3.5 text-emerald-600" />
              Sanitized lifecycle log (tokens &amp; secrets redacted)
            </span>
            <span>{diagnostics.length} recent events</span>
          </div>
          <div className="max-h-52 overflow-y-auto bg-slate-950 text-slate-100 rounded-lg p-3 font-mono text-[11px] space-y-1">
            {diagnostics.length === 0 ? (
              <div className="text-slate-400">No SFU diagnostic events recorded yet.</div>
            ) : (
              diagnostics.map((d) => (
                <div key={d.id} className="flex flex-wrap items-baseline gap-2 border-b border-slate-800/70 pb-1">
                  <span className="text-slate-400">{new Date(d.timestamp).toLocaleTimeString()}</span>
                  <span
                    className={`font-bold ${
                      d.eventType.includes('FAILED') || d.eventType.includes('STALE') || d.eventType.includes('ENDED')
                        ? 'text-amber-300'
                        : d.eventType.includes('SUBSCRIBED') || d.eventType.includes('CONNECTED') || d.eventType.includes('SUCCESSFUL')
                          ? 'text-emerald-300'
                          : 'text-sky-300'
                    }`}
                  >
                    [{d.eventType}]
                  </span>
                  {d.studentId && <span className="text-slate-300">stu={d.studentId.slice(0, 8)}</span>}
                  {d.publicationId && <span className="text-slate-400">pub={d.publicationId}</span>}
                  {d.detail && <span className="text-slate-300">{d.detail}</span>}
                </div>
              ))
            )}
          </div>
        </div>
      )}
    </div>
  );
});
