import React from 'react';
import { Eye, MessageSquare, PhoneCall, RefreshCw } from 'lucide-react';
import type { SubView } from '../../types/liveInvigilation';

export const StudentMediaControls = React.memo(function StudentMediaControls({
  candidateId,
  showRetry,
  onOpenStudent,
  onRequestAudioCall,
  onRetryMedia
}: {
  candidateId: string;
  showRetry: boolean;
  onOpenStudent: (candidateId: string, view: SubView) => void;
  onRequestAudioCall: (candidateId: string) => void;
  onRetryMedia: (candidateId: string) => void;
}) {
  return (
    <div className="flex items-center gap-1.5 pt-1">
      <button
        type="button"
        onClick={() => onOpenStudent(candidateId, 'individual')}
        className="flex-1 bg-slate-900 hover:bg-slate-800 text-white font-semibold py-1.5 px-2 rounded-lg text-[11px] flex items-center justify-center gap-1"
      >
        <Eye className="w-3.5 h-3.5" />
        VIEW STUDENT
      </button>
      {showRetry && (
        <button
          type="button"
          onClick={() => onRetryMedia(candidateId)}
          className="bg-amber-50 hover:bg-amber-100 text-amber-700 p-1.5 rounded-lg"
          title="Retry student media stream"
        >
          <RefreshCw className="w-4 h-4" />
        </button>
      )}
      <button
        type="button"
        onClick={() => onOpenStudent(candidateId, 'communication')}
        className="bg-blue-50 hover:bg-blue-100 text-blue-700 p-1.5 rounded-lg"
        title="Send Message"
      >
        <MessageSquare className="w-4 h-4" />
      </button>
      <button
        type="button"
        onClick={() => onRequestAudioCall(candidateId)}
        className="bg-emerald-50 hover:bg-emerald-100 text-emerald-700 p-1.5 rounded-lg"
        title="Request Two-Way Audio"
      >
        <PhoneCall className="w-4 h-4" />
      </button>
    </div>
  );
});
