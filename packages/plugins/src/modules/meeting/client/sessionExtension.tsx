import { useMemo } from 'react';
import { useLocation } from 'react-router-dom';
import { useAuth } from '@keeco/shared/auth';
import { authSubjectId } from '@keeco/shared/auth/subject';
import {
  useSessionContribution,
  type SessionExtensionOwner
} from '@keeco/shared/pluginUI/sessionExtensions';
import { MeetingAgendaHandoff, hasPendingAgendaRecording } from '@keeco/plugins/agenda/client';
import { isRecordedMeetingTool } from '../tool-contract';
import { useResidentMeeting, useRetainedMeeting } from './resident';
import {
  meetingWorkspacePane,
  useMeetingComposerContribution,
  useMeetingSessionContribution
} from './index';

function RecordingAction(owner: SessionExtensionOwner) {
  const pane =
    owner.sessionId && owner.workspace ? meetingWorkspacePane(owner.workspace) : undefined;
  const composer = useMeetingComposerContribution(undefined, {
    onOpen: pane ? () => pane.setOpen(true) : undefined
  });
  useSessionContribution(owner, { key: 'keeco.meeting', composer });
  return null;
}
function MeetingSessionExtension({
  scopeKey,
  sessionId,
  workspace,
  subjectId,
  initiallyOpen
}: SessionExtensionOwner & { subjectId: string; initiallyOpen: boolean }) {
  const meeting = useResidentMeeting(
    sessionId,
    subjectId,
    initiallyOpen,
    workspace ? meetingWorkspacePane(workspace) : undefined
  );
  const contribution = useMeetingSessionContribution(meeting, {
    scope: scopeKey,
    beforeControls:
      sessionId && subjectId ? (
        <MeetingAgendaHandoff sessionId={sessionId} subjectId={subjectId} meeting={meeting} />
      ) : undefined
  });
  useSessionContribution({ scopeKey, sessionId }, contribution);
  return null;
}
function hasSavedMeeting(subjectId: string, sessionId: string) {
  const scope = `${subjectId}.${sessionId}`;
  const pending = 'keeco.meeting.pending.' + scope;
  try {
    // A closed pane alone says nothing about whether this session ever had a recording.
    return (
      localStorage.getItem('keeco.meeting.pane.' + scope) === 'open' ||
      localStorage.getItem('keeco.meeting.recorded.' + scope) === '1' ||
      ['', '.unsaved', '.finish', '.audioCapture'].some(
        (suffix) => localStorage.getItem(pending + suffix) !== null
      )
    );
  } catch {
    return false;
  }
}

export function MeetingExtension(owner: SessionExtensionOwner) {
  const { sessionId, workspace } = owner;
  const subjectId = authSubjectId(useAuth().user);
  const location = useLocation();
  const retained = useRetainedMeeting(sessionId);
  const restore = useMemo(
    () => retained || (subjectId && sessionId && hasSavedMeeting(subjectId, sessionId)),
    [retained, subjectId, sessionId]
  );
  if (!sessionId || !subjectId) return <RecordingAction {...owner} />;
  const initiallyOpen =
    new URLSearchParams(location.search).get('meeting') === '1' ||
    hasPendingAgendaRecording(subjectId, sessionId);
  if (
    !initiallyOpen &&
    !restore &&
    workspace?.active !== 'meeting' &&
    !owner.hasWorkspaceView?.('keeco.meeting', 'record') &&
    !owner.toolActivity?.(isRecordedMeetingTool, 'history')
  )
    return <RecordingAction {...owner} />;
  return <MeetingSessionExtension {...owner} subjectId={subjectId} initiallyOpen={initiallyOpen} />;
}
