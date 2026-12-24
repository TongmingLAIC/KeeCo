import type {
  SessionRecordHost,
  SessionRecordProvider,
  MeetingPermissions,
  NativeGuard
} from '../../../composition/slots/session.records.js';
import {
  meetingRegistration,
  createMeetingContextReader,
  createMeetingStore,
  createMeetingService,
  createMeetingEvidenceReader,
  createSessionMeetingEvidenceReader,
  createSessionMeetingTaskTools,
  createMeetingTaskPort,
  interruptLocalMeetings,
  meetingToolContributions,
  meetingRunEvidence,
  type MeetingService
} from '../capabilities/meeting.services.js';

function options({ engine, tasks, failAbandonedAnalysis = false, ...host }: SessionRecordHost) {
  return {
    ...host,
    store: createMeetingStore(engine, { failAbandonedAnalysis }),
    tasks: createMeetingTaskPort(tasks)
  };
}

function bindings(
  permissions: MeetingPermissions,
  current: () => MeetingService | undefined,
  guard?: NativeGuard,
  read?: ReturnType<typeof createMeetingEvidenceReader>
) {
  function resolve() {
    const service = current();
    if (!service) throw new Error('meeting_service_unavailable');
    return service;
  }
  const owners = {
    meetingTask: createSessionMeetingTaskTools(permissions, resolve, guard),
    meetingEvidence: createSessionMeetingEvidenceReader(
      permissions,
      read ?? ((actor, sessionId, query) => resolve().evidence(actor, sessionId, query))
    )
  };
  return { tools: meetingToolContributions(() => owners), evidence: meetingRunEvidence(owners) };
}

export default {
  order: 10,
  value: {
    register: (host) => meetingRegistration(options(host)),
    current: (context) => context.get('meeting'),
    recover: interruptLocalMeetings,
    context: (engine, sessions) =>
      createMeetingContextReader({
        sessions,
        store: createMeetingStore(engine, { failAbandonedAnalysis: true })
      }),
    bind: (context, permissions, guard) =>
      bindings(permissions, () => context.get('meeting'), guard),
    worker(permissions) {
      let service: MeetingService | undefined;
      let evidence: ReturnType<typeof createMeetingEvidenceReader> | undefined;
      return {
        ...bindings(
          permissions,
          () => service,
          undefined,
          (actor, sessionId, query) => {
            if (!evidence) throw new Error('meeting_evidence_unavailable');
            return evidence(actor, sessionId, query);
          }
        ),
        async open(host) {
          const runtime = options(host);
          service = await createMeetingService(runtime);
          evidence = createMeetingEvidenceReader({
            store: runtime.store,
            sessions: runtime.sessions
          });
          const active = service;
          return {
            recoverResearch: () => active.recoverResearch(),
            async dispose() {
              service = undefined;
              evidence = undefined;
              await active.dispose();
            }
          };
        }
      };
    }
  } satisfies SessionRecordProvider
};
