import { unmountedSourceValidators } from '../local-data-model-sources.js';
import { recordProvider } from '../session-meetings.js';
import { localFileMetadataBatch } from '../local-file-metadata-batch.js';
import { createLocalFileModelInputValidator } from '../local-file-model-input.js';
import { createPersonalFileReadBoundary } from '../local-file-ownership.js';
import { NativeAgentTools, type DeliveredDocuments } from '@keeco/execution-plane';
import { isMeetingContextSection } from '@keeco/plugins/composition/libraries/recordings';
import { workspaceProfile } from '../local-workspace-profile.js';
import desktopContributions, {
  type PersonalDesktopService
} from '@keeco/plugins/composition/bindings/personal.desktop';
import { DocumentHostAttachments } from '../document-attachments.js';
import { mountLocalBuiltinTools } from '../local-builtin-tools.js';
import { mountLocalDocumentFiles } from '../local-document-files.js';
import { LocalRevisionTasks } from '../local-revision-tasks.js';
import { openLocalSessionCapabilities } from '../local-session-capabilities.js';
import type { HostServicesScope } from './host-services.js';

/** Declared by a later part; read only once that part has run. */
type Later = {
  materialAccess: ReturnType<typeof import('../local-material-access.js').localMaterialAccess>;
  meetingAudio: {
    read: <T>(
      actor: import('@keeco/document').DocumentActor,
      id: string,
      action: () => Promise<T>
    ) => Promise<T>;
    readMany: <T>(
      actor: import('@keeco/document').DocumentActor,
      attachmentIds: readonly string[],
      action: () => Promise<T>
    ) => Promise<T>;
    publish<T>(
      actor: import('@keeco/document').DocumentActor,
      query: Record<string, unknown>,
      attachment: import('@keeco/document').DocumentAttachment,
      original: () => Promise<import('@keeco/document').DocumentAttachment>,
      consume: (published: import('@keeco/document').DocumentAttachment) => Promise<T>
    ): Promise<T>;
  };
  sessionApplicationGuard: import('../session-application-policy.js').SessionApplicationGuard;
};

/** @internal */
export async function composeSessionResources(d: HostServicesScope) {
  const {
    actorResolution,
    app,
    artifacts,
    connections,
    credentialStore,
    delegation,
    documentAccess,
    localFolders,
    meta,
    options,
    projects,
    resolveActor,
    sessions
  } = d;
  const later = d as unknown as Later;
  const desktopServices: readonly PersonalDesktopService[] = desktopContributions;
  for (const contribution of desktopServices) {
    const gate = d.desktopSystem[contribution.port];
    if (gate) {
      const fiber = d.runtime.context.plugin(
        contribution.create({
          gate,
          db: d.database,
          ...(options.userTerminalHome ? { homeDirectory: options.userTerminalHome } : {}),
          resolveActor,
          session: (actor, id) => sessions.store.getSession(actor, id),
          project: (actor, id) => projects.get(actor, id),
          folder: async (actor, id) => localFolders?.access(actor, id)
        })
      );
      await fiber;
      app.addHook('onClose', async () => {
        await fiber.dispose();
      });
    }
    contribution.routes(app, d.runtime.context, (request) => request.localActor);
  }
  if (localFolders && credentialStore && connections && workspaceProfile.repositories) {
    for (const plugin of workspaceProfile.repositories.plugins({
      db: d.database,
      projects,
      folders: localFolders,
      ...(options.repositoryPushTransport ? { transport: options.repositoryPushTransport } : {}),
      ...(options.repositoryCloneRunner ? { runner: options.repositoryCloneRunner } : {})
    })) {
      const fiber = d.runtime.context.plugin(plugin);
      await fiber;
      app.addHook('onClose', async () => {
        await fiber.dispose();
      });
    }
    const clones = d.runtime.context.get('localRepositoryClones');
    if (clones) d.product.repositoryClones(connections, clones);
  }

  let localTools: NativeAgentTools | undefined;
  Object.defineProperty(d, 'localTools', {
    get: () => localTools,
    set: (value) => {
      localTools = value;
    },
    enumerable: true,
    configurable: true
  });
  let revisionTasks: LocalRevisionTasks | undefined;
  let deliveredDocuments: DeliveredDocuments | undefined;
  let localSessionCapabilities:
    Awaited<ReturnType<typeof openLocalSessionCapabilities>> | undefined;
  let codingRoot: Awaited<ReturnType<typeof mountLocalBuiltinTools>>['codingRoot'] | undefined;
  let sessionDocuments: Awaited<ReturnType<typeof mountLocalBuiltinTools>>['documents'] | undefined;
  Object.defineProperty(d, 'sessionDocuments', {
    get: () => sessionDocuments,
    set: (value) => {
      sessionDocuments = value;
    },
    enumerable: true,
    configurable: true
  });
  const sessionAttachmentOwner = new DocumentHostAttachments(
    artifacts,
    meta,
    'retire-on-interruption'
  );
  const requireFileOwner = async (actor: { tenantId: string; userId: string }) => {
    const owner = await d.owners.current();
    if (!owner || owner.tenantId !== actor.tenantId || owner.userId !== actor.userId)
      throw new Error('file_input_owner_required');
  };
  const fileInput = <T>(
    actor: { tenantId: string; userId: string },
    action: () => Promise<T>,
    validate: () => Promise<void> = () => requireFileOwner(actor)
  ) => {
    if (!d.localFileInput) throw new Error('files_input_authority_unavailable');
    return d.localFileInput(actor, validate, action);
  };
  const personalArtifactRead = createPersonalFileReadBoundary(
    artifacts,
    meta,
    (actor, validate, action) => fileInput(actor, action, validate)
  );
  const readPersonalArtifact = <T>(
    actor: { tenantId: string; userId: string },
    id: string,
    action: () => Promise<T>
  ) =>
    later.materialAccess.read(actor, id, () =>
      later.meetingAudio.read(actor, id, () => personalArtifactRead(actor, id, action))
    );
  const validateMeetingModelContext = async (
    run: Pick<import('@keeco/agent-runtime').RunRecord, 'tenantId' | 'input'>
  ) => {
    if (!run.input.sessionContext?.sections.some(isMeetingContextSection)) return;
    const actor = await actorResolution.resolve();
    if (
      !actor?.ownerId ||
      actor.userId !== run.input.principal?.subject.id ||
      actor.tenantId !== run.tenantId
    )
      throw new Error('meeting_model_owner_changed');
    const meeting = recordProvider()?.current(d.runtime.context);
    if (!meeting) throw new Error('meeting_context_source_unavailable');
    await meeting.validateContext({ ...actor, ownerId: actor.ownerId }, run.input.sessionContext);
  };
  const guardSessionModelInputs = async <T>(
    run: import('@keeco/agent-runtime').RunInputSnapshot,
    task: () => Promise<T>
  ): Promise<T> => {
    if (!run.input.sessionContext) return d.database.withReadConsumerGuard(task);
    const principal = run.input.principal;
    if (!principal || principal.subject.kind !== 'user' || !later.sessionApplicationGuard)
      throw new Error('session_application_authority_required');
    const guard = later.sessionApplicationGuard;
    return d.database.withReadConsumerGuard(() =>
      guard.withPermissions(
        { tenantId: run.tenantId, userId: principal.subject.id },
        ['sessions.read', 'sessions.send'],
        async () => {
          await revisionTasks?.authorizeChild(run);
          return task();
        }
      )
    );
  };
  const fileMetadataMany = localFileMetadataBatch({
    db: d.database,
    input: (actor, validate, action) => fileInput(actor, action, validate),
    attachments: (actor, ids, action) =>
      later.materialAccess.readMany(actor, ids, () =>
        later.meetingAudio.readMany(actor, ids, action)
      ),
    metadata: sessionAttachmentOwner.metadata.bind(sessionAttachmentOwner)
  });
  const unmounted = unmountedSourceValidators(() => d.runtime.context.personalLocalRuns?.store);
  const validateFileModelInputs = createLocalFileModelInputValidator({
    metadataMany: fileMetadataMany,
    session: guardSessionModelInputs,
    store: () => d.runtime.context.personalLocalRuns?.store,
    legacyToolSources: async (run, transcript, signal) => {
      if (!d.localData) return unmounted.legacy(run, transcript, signal);
      await d.localData.validateLegacyModelSources(run, transcript, signal);
    },
    owner: requireFileOwner,
    getInput: (run, id) =>
      sessions.admission.getInput(
        { tenantId: run.tenantId },
        run.input.sessionContext!.sessionId,
        id
      ),
    input: (actor, validate, action) => fileInput(actor, action, validate),
    document: documentAccess,
    meeting: validateMeetingModelContext,
    attachments: (actor, ids, action) =>
      later.materialAccess.readMany(actor, ids, () =>
        later.meetingAudio.readMany(actor, ids, action)
      ),
    metadata: (actor, id) => sessionAttachments.metadata(actor, id),
    materialOrder: async (run) => {
      if (
        !delegation.peer &&
        (run.input.materialProvenance ||
          run.input.materialParts?.length ||
          run.idempotencyKey.startsWith('peer:'))
      )
        throw new Error('peer_task_binding_missing');
      return (await delegation.peer?.materialOrder(run)) ?? null;
    }
  });
  Object.defineProperty(d, 'validateFileModelInputs', {
    value: validateFileModelInputs,
    enumerable: true,
    configurable: true,
    writable: true
  });

  let synchronizePublishedAttachment: Awaited<
    ReturnType<typeof mountLocalDocumentFiles>
  >['synchronizePublishedAttachment'];
  const sessionAttachments = {
    publish: async (...[actor, attachment]: Parameters<DocumentHostAttachments['publish']>) => {
      const published = await sessionAttachmentOwner.publish(actor, attachment);
      await synchronizePublishedAttachment?.(
        actor,
        published.artifactId ?? published.id,
        async () => attachment.content
      );
      return published;
    },
    read: (actor: Parameters<DocumentHostAttachments['read']>[0], id: string) =>
      later.materialAccess.read(actor, id, () =>
        later.meetingAudio.read(actor, id, () =>
          fileInput(actor, () => sessionAttachmentOwner.read(actor, id))
        )
      ),
    find: (actor: Parameters<DocumentHostAttachments['read']>[0], id: string) =>
      later.materialAccess.read(actor, id, () =>
        later.meetingAudio.read(actor, id, () =>
          fileInput(actor, () => sessionAttachmentOwner.find(actor, id))
        )
      ),
    metadata: (actor: Parameters<DocumentHostAttachments['metadata']>[0], id: string) =>
      later.materialAccess.read(actor, id, () =>
        later.meetingAudio.read(actor, id, () =>
          fileInput(actor, () => sessionAttachmentOwner.metadata(actor, id))
        )
      ),
    openReader: async (
      actor: Parameters<DocumentHostAttachments['openReader']>[0],
      id: string,
      context?: Parameters<DocumentHostAttachments['openReader']>[2]
    ) => {
      let opened: Awaited<ReturnType<DocumentHostAttachments['openReader']>> | undefined;
      try {
        return await later.materialAccess.read(actor, id, () =>
          later.meetingAudio.read(actor, id, () =>
            fileInput(actor, async () => {
              opened = await sessionAttachmentOwner.openReader(actor, id, context);
              const original = opened;
              return {
                ...original,
                reader: {
                  close: () => original.reader.close(),
                  next: async () => {
                    try {
                      return await later.materialAccess.read(actor, id, () =>
                        later.meetingAudio.read(actor, id, () =>
                          fileInput(actor, () => original.reader.next())
                        )
                      );
                    } catch (error) {
                      await original.reader.close();
                      throw error;
                    }
                  }
                }
              };
            })
          )
        );
      } catch (error) {
        await opened?.reader.close();
        throw error;
      }
    }
  };
  Object.defineProperty(d, 'sessionAttachments', {
    value: sessionAttachments,
    enumerable: true,
    configurable: true,
    writable: true
  });
  return {
    get localTools() {
      return localTools;
    },
    set localTools(value) {
      localTools = value;
    },
    get deliveredDocuments() {
      return deliveredDocuments;
    },
    set deliveredDocuments(value) {
      deliveredDocuments = value;
    },
    get revisionTasks() {
      return revisionTasks;
    },
    set revisionTasks(value) {
      revisionTasks = value;
    },
    get localSessionCapabilities() {
      return localSessionCapabilities;
    },
    set localSessionCapabilities(value) {
      localSessionCapabilities = value;
    },
    get codingRoot() {
      return codingRoot;
    },
    set codingRoot(value) {
      codingRoot = value;
    },
    get sessionDocuments() {
      return sessionDocuments;
    },
    set sessionDocuments(value) {
      sessionDocuments = value;
    },
    requireFileOwner,
    fileInput,
    readPersonalArtifact,
    validateMeetingModelContext,
    guardSessionModelInputs,
    fileMetadataMany,
    validateFileModelInputs,
    get synchronizePublishedAttachment() {
      return synchronizePublishedAttachment;
    },
    set synchronizePublishedAttachment(value) {
      synchronizePublishedAttachment = value;
    },
    sessionAttachments
  };
}

/** @internal */
export type SessionResourcesScope = HostServicesScope &
  Awaited<ReturnType<typeof composeSessionResources>>;
