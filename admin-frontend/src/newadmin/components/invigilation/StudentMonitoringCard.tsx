import React from 'react';
import {
  useRosterStudent,
  useStudentLiveQuality,
  useStudentMedia
} from '../../context/InvigilationStoreContext';
import type { StreamViewMode, SubView } from '../../types/liveInvigilation';
import { StudentCameraPlayer } from './StudentCameraPlayer';
import { StudentScreenSharePlayer } from './StudentScreenSharePlayer';
import { StudentConnectionStatus } from './StudentConnectionStatus';
import { InvigilationAlertIndicator } from './InvigilationAlertIndicator';
import { StudentMediaControls } from './StudentMediaControls';

export const StudentMonitoringCard = React.memo(function StudentMonitoringCard({
  candidateId,
  gridStreamMode,
  onOpenStudent,
  onRequestAudioCall,
  onRetryMedia
}: {
  candidateId: string;
  gridStreamMode: StreamViewMode;
  onOpenStudent: (candidateId: string, view: SubView) => void;
  onRequestAudioCall: (candidateId: string) => void;
  onRetryMedia: (candidateId: string) => void;
}) {
  const student = useRosterStudent(candidateId);
  const media = useStudentMedia(candidateId);
  const liveQuality = useStudentLiveQuality(candidateId);

  if (!student) return null;

  const identity = student.livekitIdentity || student.candidateId;
  const showRetry =
    student.connectionStatus === 'CONNECTED' &&
    (media.overallState === 'FAILED' ||
      media.overallState === 'RECOVERING' ||
      (student.cameraStatus === 'ACTIVE' && !media.cameraStream));

  return (
    <div
      data-student-card={student.candidateId}
      className="bg-white border border-slate-200 rounded-xl overflow-hidden shadow-sm flex flex-col"
    >
      <div className="h-44 relative bg-slate-950">
        {gridStreamMode === 'both' ? (
          <div className="w-full h-full grid grid-cols-2 gap-0.5">
            <StudentCameraPlayer
              stream={media.cameraStream}
              identity={identity}
              connectionStatus={student.connectionStatus}
              cameraStatus={student.cameraStatus}
              lifecycleState={media.cameraState}
            />
            <StudentScreenSharePlayer
              stream={media.screenStream}
              identity={identity}
              screenShareStatus={student.screenShareStatus}
              lifecycleState={media.screenState}
            />
          </div>
        ) : gridStreamMode === 'screen' ? (
          <StudentScreenSharePlayer
            stream={media.screenStream}
            identity={identity}
            screenShareStatus={student.screenShareStatus}
            lifecycleState={media.screenState}
          />
        ) : (
          <StudentCameraPlayer
            stream={media.cameraStream}
            identity={identity}
            connectionStatus={student.connectionStatus}
            cameraStatus={student.cameraStatus}
            lifecycleState={media.cameraState}
          />
        )}

        <div className="absolute top-2 left-2 right-2 flex items-center justify-between gap-1 pointer-events-none">
          <InvigilationAlertIndicator student={student} />
        </div>

        <div className="absolute bottom-2 left-2 right-2 flex items-center justify-between text-[11px] bg-slate-950/75 text-white px-2.5 py-1 rounded">
          <span className="font-semibold truncate">{student.fullName}</span>
          <span className="text-slate-300 ml-2 shrink-0">Class {student.studentClass}</span>
        </div>
      </div>

      <div className="p-3 space-y-2 flex-1 flex flex-col justify-between text-xs">
        <div className="flex items-center justify-between text-slate-600 text-[11px]">
          <span className="font-mono">{student.registrationId}</span>
          <span className="font-semibold text-slate-700">{student.examStatus}</span>
        </div>

        <StudentConnectionStatus
          student={student}
          liveQuality={liveQuality}
          overallMediaState={media.overallState}
          retryCount={media.retryCount}
        />

        <StudentMediaControls
          candidateId={student.candidateId}
          showRetry={showRetry}
          onOpenStudent={onOpenStudent}
          onRequestAudioCall={onRequestAudioCall}
          onRetryMedia={onRetryMedia}
        />
      </div>
    </div>
  );
});
