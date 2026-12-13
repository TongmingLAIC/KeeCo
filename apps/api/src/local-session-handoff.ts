import {
  readingPositionOf,
  sessionHandoffSnapshot,
  type SessionAuthorityHandoffPort,
  type SessionContextService,
  type SessionHandoffDependencies,
  type SessionStore,
  type OwnedHandoffStore,
  type HandoffGovernancePort
} from '@keeco/session';
import { LocalResourceHandoff } from './local-resource-handoff.js';
import { sessionContentReferences } from './local-peer-sync-content.js';

type HandoffActor = Parameters<SessionHandoffDependencies['capture']>[0];

/** The history a session publishes on handoff, bounded by its owner's reading position. */
export function sessionHandoffCapture(deps: {
  store: Pick<SessionStore, 'getSession' | 'listMemberships'>;
  context: Pick<SessionContextService, 'buildSnapshot'>;
  attachment(
    actor: HandoffActor,
    id: string
  ): ReturnType<Parameters<typeof sessionContentReferences>[1]>;
}): SessionHandoffDependencies['capture'] {
  return async (actor, id) => {
    const session = await deps.store.getSession(actor, id);
    if (!session) throw new Error('session_handoff_not_owned');
    const members = await deps.store.listMemberships(actor, id);
    const position = readingPositionOf(session, members, 'human', actor.userId);
    if (!position) throw new Error('session_handoff_not_owned');
    const snapshot = await deps.context.buildSnapshot(actor, id, { position });
    const content = await sessionContentReferences(snapshot.sections, (attachment) =>
      deps.attachment(actor, attachment)
    );
    return {
      version: 1,
      resourceKind: 'session',
      resourceId: id,
      revision: Math.max(1, session.nextEventSeq),
      title: session.title,
      contentRefs: content.contentRefs,
      context: content.sections.map((section) => ({
        role: section.role,
        text: section.text,
        inputId: null,
        ...(section.summarySource ? { summarySource: section.summarySource } : {}),
        ...(section.attachmentVersionIds?.length
          ? { attachmentVersionIds: [...section.attachmentVersionIds] }
          : {})
      }))
    };
  };
}

export class LocalSessionHandoff extends LocalResourceHandoff {
  constructor(deps: {
    store: OwnedHandoffStore;
    sessions: SessionAuthorityHandoffPort;
    nodeId(): string | null;
    governance: HandoffGovernancePort;
  }) {
    super({
      ...deps,
      kind: 'session',
      resources: deps.sessions,
      read: (actor, id) => deps.sessions.read(actor, id),
      describe: (_actor, id, snapshot) => {
        const history = sessionHandoffSnapshot(id, snapshot).history;
        return {
          revision: history.revision,
          dedup: [],
          dependencies: history.contentRefs.map((ref) => ({
            resourceId: ref.resourceId,
            version: String(ref.resourceVersion),
            digest: ref.digest,
            disposition: 'external-authority' as const,
            note: 'artifact-reference'
          }))
        };
      }
    });
  }
}
