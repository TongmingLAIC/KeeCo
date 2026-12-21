import { localFileMetadataBatch } from '../local-file-metadata-batch.js';
import { createLocalFileModelInputValidator } from '../local-file-model-input.js';
import { createPersonalFileReadBoundary } from '../local-file-ownership.js';
import { NativeAgentTools } from '@keeco/execution-plane';
import { isMeetingContextSection } from '@keeco/plugins/meeting';
import {
  createLocalRepositoryClonesPlugin,
  createLocalRepositoryPushesPlugin
} from '@keeco/plugins/project-files';
import { UserTerminalError, createUserTerminalPlugin } from '@keeco/plugins/user-terminal';
import { homedir as terminalHomeDirectory } from 'node:os';
import { DocumentHostAttachments } from '../document-attachments.js';
import { mountLocalBuiltinTools } from '../local-builtin-tools.js';
import { mountLocalDocumentFiles } from '../local-document-files.js';
import { LocalRevisionTasks } from '../local-revision-tasks.js';
import { openLocalSessionCapabilities } from '../local-session-capabilities.js';
import { registerUserTerminalRoutes } from '../user-terminals.js';
import type { HostServicesScope } from './host-services.js';

/** Declared by a later part; read only once that part has run. */
type Later = {
  whiteboardMaterial: {
    readMany: <T>(
      actor: {
        tenantId: string;
        userId: string;
      },
      ids: readonly string[],
      action: () => Promise<T>
    ) => Promise<T>;
    read: <T>(
      actor: {
        tenantId: string;
        userId: string;
      },
      id: string,
      action: () => Promise<T>
    ) => Promise<T>;
    assertTransferable(
      actor: {
        tenantId: string;
        userId: string;
      },
      id: string
    ): Promise<void>;
    publish(
      actor: {
        tenantId: string;
        userId: string;
      },
      boardId: string,
      input: {
        version: number;
        ids: string[];
        sessionId?: string;
      }
    ): Promise<{
      attachmentId: string;
      boardVersion: number;
    }>;
  };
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
  if (options.hostKey?.userTerminalsAvailable && d.desktopSystem.terminal) {
    const terminalFiber = d.runtime.context.plugin(
      createUserTerminalPlugin({
        db: d.database,
        plugin: d.desktopSystem.terminal,
        ...(options.userTerminalHome ? { homeDirectory: options.userTerminalHome } : {}),
        available: () => options.hostKey!.userTerminalsAvailable!(),
        authorize: async (actor, target) => {
          const check = async () => {
            const current = await resolveActor();
            if (
              !current ||
              current.ownerId !== actor.ownerId ||
              current.userId !== actor.userId ||
              current.tenantId !== actor.tenantId
            )
              throw new Error('terminal_account_denied');
            if (target.sessionId) {
              const session = await sessions.store.getSession(actor, target.sessionId);
              if (!session || session.ownerId !== actor.userId || session.lifecycle !== 'open')
                throw new UserTerminalError(
                  'terminal_session_denied',
                  '当前会话不可访问或已归档，无法打开终端。',
                  403
                );
            }
            if (target.projectId) {
              const project = await projects.get(actor, target.projectId);
              if (project.lifecycle !== 'active')
                throw new UserTerminalError(
                  'terminal_project_archived',
                  '请先恢复项目，再打开终端。',
                  403
                );
            }
          };
          await check();
          // Imported/unbound projects are still valid contexts for a personal shell.
          // Only an explicit host folder binding grants a project startup directory.
          const bound =
            target.projectId && (await projects.get(actor, target.projectId)).localFolder;
          let folder: Awaited<ReturnType<NonNullable<typeof localFolders>['access']>> | undefined;
          if (bound) {
            try {
              folder = await localFolders?.access(actor, target.projectId!);
            } catch {
              throw new UserTerminalError(
                'terminal_directory_unavailable',
                '项目关联的本地文件夹不可访问，请在项目中检查文件夹关联。',
                403
              );
            }
            if (!folder)
              throw new UserTerminalError(
                'terminal_directory_unavailable',
                '当前宿主无法访问项目文件夹。',
                503
              );
          }
          return {
            ...target,
            directory: folder?.path ?? options.userTerminalHome ?? terminalHomeDirectory(),
            validate: async () => {
              await check();
              await folder?.validate();
            }
          };
        }
      })
    );
    await terminalFiber;
    app.addHook('onClose', async () => {
      await terminalFiber.dispose();
    });
  }
  registerUserTerminalRoutes(app, () => d.runtime.context.userTerminals);
  if (localFolders && credentialStore) {
    const pushFiber = d.runtime.context.plugin(
      createLocalRepositoryPushesPlugin({
        db: d.database,
        projects,
        folders: localFolders,
        ...(options.repositoryPushTransport ? { transport: options.repositoryPushTransport } : {})
      })
    );
    await pushFiber;
    app.addHook('onClose', async () => {
      await pushFiber.dispose();
    });
    const cloneFiber = d.runtime.context.plugin(
      createLocalRepositoryClonesPlugin({
        db: d.database,
        projects,
        folders: localFolders,
        ...(options.repositoryCloneRunner ? { runner: options.repositoryCloneRunner } : {})
      })
    );
    await cloneFiber;
    app.addHook('onClose', async () => {
      await cloneFiber.dispose();
    });
    d.product.repositoryClones(connections, d.runtime.context.localRepositoryClones);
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
    later.whiteboardMaterial.read(actor, id, () =>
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
    const meeting = d.runtime.context.meeting;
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
      later.whiteboardMaterial.readMany(actor, ids, () =>
        later.meetingAudio.readMany(actor, ids, action)
      ),
    metadata: sessionAttachmentOwner.metadata.bind(sessionAttachmentOwner)
  });
  const validateFileModelInputs = createLocalFileModelInputValidator({
    metadataMany: fileMetadataMany,
    session: guardSessionModelInputs,
    store: () => d.runtime.context.personalLocalRuns?.store,
    legacyToolSources: async (run, transcript, signal) => {
      if (!d.localData) throw new Error('data_application_authority_required');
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
      later.whiteboardMaterial.readMany(actor, ids, () =>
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
      later.whiteboardMaterial.read(actor, id, () =>
        later.meetingAudio.read(actor, id, () =>
          fileInput(actor, () => sessionAttachmentOwner.read(actor, id))
        )
      ),
    find: (actor: Parameters<DocumentHostAttachments['read']>[0], id: string) =>
      later.whiteboardMaterial.read(actor, id, () =>
        later.meetingAudio.read(actor, id, () =>
          fileInput(actor, () => sessionAttachmentOwner.find(actor, id))
        )
      ),
    metadata: (actor: Parameters<DocumentHostAttachments['metadata']>[0], id: string) =>
      later.whiteboardMaterial.read(actor, id, () =>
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
        return await later.whiteboardMaterial.read(actor, id, () =>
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
                      return await later.whiteboardMaterial.read(actor, id, () =>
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
