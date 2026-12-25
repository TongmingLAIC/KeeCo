import type { AgendaRecordingRequest } from '@keeco/shared/pluginUI/agendaRecording';
export type { AgendaRecordingRequest };
// One explicit click, scoped to the authenticated account and authoritative session.
// Never persist permission to record: reload/back navigation must not start a microphone.
let pending:
  | {
      subjectId: string;
      sessionId: string;
      request: AgendaRecordingRequest;
      timer: ReturnType<typeof setTimeout>;
    }
  | undefined;
export function queueAgendaRecording(
  subjectId: string,
  sessionId: string,
  request: AgendaRecordingRequest
) {
  pending?.request.audio?.dispose();
  clearTimeout(pending?.timer);
  pending = {
    subjectId,
    sessionId,
    request,
    timer: setTimeout(() => {
      pending?.request.audio?.dispose();
      pending = undefined;
    }, 30_000)
  };
}
export function peekAgendaRecording(subjectId: string, sessionId: string) {
  if (!pending || pending.subjectId !== subjectId || pending.sessionId !== sessionId) return;
  return pending.request;
}
export function takeAgendaRecording(subjectId: string, sessionId: string) {
  if (!peekAgendaRecording(subjectId, sessionId)) return;
  const value = pending!;
  pending = undefined;
  clearTimeout(value.timer);
  return value.request;
}
