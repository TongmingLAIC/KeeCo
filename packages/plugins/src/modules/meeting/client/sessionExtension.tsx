import { useEffect, useMemo, useState } from 'react';
import { useLocation } from 'react-router-dom';
import { useAuth } from '@keeco/shared/auth';
import { authSubjectId } from '@keeco/shared/auth/subject';
import {
  useSessionContribution,
  type SessionExtensionOwner
} from '@keeco/shared/pluginUI/sessionExtensions';
import {
  MeetingAgendaHandoff,
  hasPendingAgendaRecording
} from '@keeco/shared/pluginUI/agendaRecording';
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
  initiallyOpen,
  agenda
}: SessionExtensionOwner & { subjectId: string; initiallyOpen: boolean; agenda: boolean }) {
  const meeting = useResidentMeeting(
    sessionId,
    subjectId,
    initiallyOpen,
    workspace ? meetingWorkspacePane(workspace) : undefined
  );
  const contribution = useMeetingSessionContribution(meeting, {
    scope: scopeKey,
    beforeControls:
      MeetingAgendaHandoff && agenda && sessionId && subjectId ? (
        <MeetingAgendaHandoff sessionId={sessionId} subjectId={subjectId} meeting={meeting} />
      ) : undefined
  });
  useSessionContribution({ scopeKey, sessionId }, contribution);
  return null;
}
function hasPendingMeeting(subjectId: string, sessionId: string) {
  const scope = `${subjectId}.${sessionId}`;
  const pending = 'keeco.meeting.pending.' + scope;
  try {
    // Old releases kept a permanent "1" and empty queues after a successful save.
    return (
      localStorage.getItem('keeco.meeting.recorded.' + scope) === 'unfinished' ||
      ['', '.unsaved', '.finish', '.audioCapture', '.journal'].some((suffix) => {
        const value = localStorage.getItem(pending + suffix);
        return !!value && value !== '[]' && value !== 'null';
      })
    );
  } catch {
    return false;
  }
}

export function MeetingExtension(owner: SessionExtensionOwner) {
  const { sessionId, workspace } = owner;
  const subjectId = authSubjectId(useAuth().user);
  const location = useLocation();
  const params = new URLSearchParams(location.search);
  const requested = params.get('meeting') === '1';
  const [opened, setOpened] = useState<string>();
  useEffect(() => {
    if (requested && workspace?.active === 'meeting') setOpened(location.key);
  }, [requested, workspace?.active, location.key]);
  const retained = useRetainedMeeting(sessionId);
  const restore = useMemo(
    () => retained || (subjectId && sessionId && hasPendingMeeting(subjectId, sessionId)),
    [retained, subjectId, sessionId]
  );
  if (!sessionId || !subjectId) return <RecordingAction {...owner} />;
  const pendingAgenda = hasPendingAgendaRecording?.(subjectId, sessionId) ?? false;
  const initiallyOpen = requested || pendingAgenda;
  const agenda = pendingAgenda || (requested && params.get('agenda') === '1');
  if (
    !pendingAgenda &&
    (!requested || opened === location.key) &&
    !restore &&
    workspace?.active !== 'meeting' &&
    !owner.toolActivity?.(isRecordedMeetingTool, 'running')
  )
    return <RecordingAction {...owner} />;
  return (
    <MeetingSessionExtension
      {...owner}
      subjectId={subjectId}
      initiallyOpen={initiallyOpen}
      agenda={agenda}
    />
  );
}
