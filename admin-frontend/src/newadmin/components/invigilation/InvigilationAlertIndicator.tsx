import React from 'react';
import { AlertTriangle } from 'lucide-react';
import type { RosterStudent } from '../../types/liveInvigilation';

export const InvigilationAlertIndicator = React.memo(function InvigilationAlertIndicator({
  student
}: {
  student: RosterStudent;
}) {
  const tileAlert =
    student.cameraStatus === 'DISABLED' || student.cameraStatus === 'DENIED'
      ? `Camera ${student.cameraStatus}`
      : student.screenShareStatus === 'INTERRUPTED' ||
          student.screenShareStatus === 'STOPPED' ||
          student.screenShareStatus === 'DENIED'
        ? `Screen ${student.screenShareStatus}`
        : student.microphoneStatus === 'DENIED' || student.microphoneStatus === 'DISABLED'
          ? `Mic ${student.microphoneStatus}`
          : null;

  if (!tileAlert && !student.pendingAlerts) return null;

  return (
    <div className="pointer-events-none flex items-center gap-1">
      {student.pendingAlerts > 0 && (
        <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-red-600 text-white flex items-center gap-1 shadow">
          <AlertTriangle className="w-3 h-3" />
          {student.pendingAlerts}
        </span>
      )}
      {tileAlert && (
        <span className="px-2 py-0.5 rounded bg-rose-600/95 text-white text-[10px] font-bold shadow">
          {tileAlert}
        </span>
      )}
    </div>
  );
});
