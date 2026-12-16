import React from 'react';
import { RefreshCw } from 'lucide-react';
import {
  formatTimestamp,
  getMicrophoneBadgeMeta,
  getPlatformBadgeMeta,
  getScreenBadgeMeta,
  type RosterStudent,
  type StudentTrackLifecycleState
} from '../../types/liveInvigilation';

export const StudentConnectionStatus = React.memo(function StudentConnectionStatus({
  student,
  liveQuality,
  overallMediaState,
  retryCount
}: {
  student: RosterStudent;
  liveQuality: string;
  overallMediaState: StudentTrackLifecycleState;
  retryCount: number;
}) {
  const screenBadge = getScreenBadgeMeta(student.screenShareStatus, student.monitoringPlatform);
  const platformBadge = getPlatformBadgeMeta(student.monitoringPlatform, student.deviceInfo);
  const micBadge = getMicrophoneBadgeMeta(student.microphoneStatus || student.micPermissionStatus);
  const quality = liveQuality !== 'UNKNOWN' ? liveQuality : student.connectionQuality || 'UNKNOWN';

  return (
    <div className="space-y-1.5 text-[11px]">
      <div className="flex flex-wrap items-center gap-1">
        <span
          className={`px-2 py-0.5 rounded-full text-[10px] font-bold ${
            student.connectionStatus === 'CONNECTED'
              ? 'bg-emerald-600 text-white'
              : student.connectionStatus === 'RECONNECTING'
                ? 'bg-amber-500 text-white'
                : 'bg-slate-700 text-slate-200'
          }`}
        >
          {student.connectionStatus}
        </span>
        <span className={`px-2 py-0.5 rounded-full text-[10px] font-semibold ${platformBadge.cls}`}>
          {platformBadge.label}
        </span>
        <span className={`px-2 py-0.5 rounded-full text-[10px] font-semibold ${screenBadge.cls}`}>
          {screenBadge.label}
        </span>
        <span className={`px-2 py-0.5 rounded-full text-[10px] font-semibold ${micBadge.cls}`}>
          {micBadge.label}
        </span>
        {overallMediaState === 'RECOVERING' && (
          <span className="px-2 py-0.5 rounded-full text-[10px] font-semibold bg-amber-100 text-amber-800 border border-amber-200 flex items-center gap-1">
            <RefreshCw className="w-2.5 h-2.5 animate-spin" />
            Recovering{retryCount > 0 ? ` (${retryCount})` : ''}
          </span>
        )}
      </div>
      <div className="flex items-center justify-between text-slate-500">
        <span>
          Cam: <strong className="text-slate-700">{student.cameraStatus || 'UNKNOWN'}</strong>
          {quality !== 'UNKNOWN' ? ` • ${quality}` : ''}
        </span>
        <span className="truncate max-w-[130px]" title={formatTimestamp(student.lastHeartbeatAt)}>
          {student.lastHeartbeatAt ? new Date(student.lastHeartbeatAt).toLocaleTimeString() : '—'}
        </span>
      </div>
    </div>
  );
});
