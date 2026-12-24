import type { ArtifactService } from '@keeco/artifacts';
import { localDataArchives } from './archives.js';
import type {
  DocumentActor,
  DocumentStore,
  DocumentAttachments,
  DocumentConsumerGuard
} from '@keeco/document';
import type { AttachmentTextExtraction } from '@keeco/document/portable';
import {
  documentResources,
  type DataInvocation,
  type DataResourceOwner
} from '@keeco/plugins/data';
import { localDataAttachments } from './attachments.js';
import { localDataProjectFiles, type DataProjectFilesPort } from './project-files.js';

/** Both live data tools and proven historical consumers use the same original owners. */
export function localDataResources(options: {
  documents: DocumentStore;
  documentAccess: DocumentConsumerGuard;
  attachments: DocumentAttachments;
  artifacts: Pick<ArtifactService, 'open' | 'get'>;
  extractAttachmentText(actor: DocumentActor, id: string): Promise<AttachmentTextExtraction>;
  projectFiles?: DataProjectFilesPort;
  actor: DocumentActor;
  sessionId: string;
  subjectId: string;
  invocation: Pick<DataInvocation, 'operationId' | 'installationId' | 'releaseDigest'>;
  signal: AbortSignal;
  validate(): Promise<void>;
  authorizeProject(path: string, operation?: 'read' | 'list'): Promise<void>;
}) {
  const bound = {
    subjectId: options.subjectId,
    sessionId: options.sessionId,
    operationId: options.invocation.operationId,
    installationId: options.invocation.installationId,
    releaseDigest: options.invocation.releaseDigest,
    signal: options.signal
  };
  const inScope = async <T>(inv: DataInvocation, action: () => Promise<T>): Promise<T> => {
    const signal = inv.signal;
    const validate = () => {
      bound.signal.throwIfAborted();
      signal.throwIfAborted();
      inv.signal.throwIfAborted();
      if (
        inv.subjectId !== bound.subjectId ||
        inv.sessionId !== bound.sessionId ||
        inv.operationId !== bound.operationId ||
        inv.installationId !== bound.installationId ||
        inv.releaseDigest !== bound.releaseDigest
      )
        throw new Error('data_resource_scope_changed');
    };
    validate();
    const result = await action();
    // The resource owner may await extraction, version reads or policy finalizers.
    // None of those awaits may switch the original invocation or revive its signal.
    validate();
    return result;
  };
  const resolveActor = async () => {
    await options.validate();
    return options.actor;
  };
  const guardedDocuments = new Proxy(options.documents, {
    get(target, property) {
      if (property === 'readDocument')
        return (...args: Parameters<DocumentStore['readDocument']>) =>
          options.documentAccess(args[0], 'read', options.validate, () =>
            target.readDocument(...args)
          );
      const value: unknown = Reflect.get(target, property, target);
      return typeof value === 'function' ? value.bind(target) : value;
    }
  });
  const documents = documentResources(guardedDocuments, resolveActor);
  const attachments = localDataAttachments({
    attachments: options.attachments,
    actor: resolveActor,
    extract: (actor, id) =>
      options.documentAccess(actor, 'read', options.validate, () =>
        options.extractAttachmentText(actor, id)
      )
  });
  const withCachedExtraction: DataProjectFilesPort['withCachedExtraction'] = options.projectFiles
    ?.withCachedExtraction
    ? (task) =>
        options.documentAccess(options.actor, 'read', options.validate, () =>
          options.projectFiles!.withCachedExtraction!(task)
        )
    : undefined;
  const projectFiles = options.projectFiles
    ? localDataProjectFiles({
        port: {
          ...options.projectFiles,
          ...(withCachedExtraction ? { withCachedExtraction } : {}),
          extract: (name, bytes, signal) =>
            options.documentAccess(options.actor, 'read', options.validate, () =>
              options.projectFiles!.extract(name, bytes, signal)
            )
        },
        actor: options.actor,
        sessionId: options.sessionId,
        subjectId: options.subjectId,
        signal: options.signal,
        authorize: options.authorizeProject
      })
    : undefined;
  const archives = localDataArchives({
    artifacts: options.artifacts,
    actor: resolveActor,
    subjectId: options.subjectId
  });
  const sourceOwners: DataResourceOwner = {
    authorizeRead: (inv, source) =>
      source.resource.kind === 'keeco' && source.resource.owner === 'project-file'
        ? options.documentAccess(
            options.actor,
            'read',
            options.validate,
            () =>
              projectFiles?.resources.authorizeRead?.(inv, source) ??
              Promise.reject(new Error('data_project_files_unavailable'))
          )
        : source.resource.kind === 'keeco' && source.resource.owner === 'artifact'
          ? attachments.resources.authorizeRead!(inv, source)
          : source.resource.kind === 'keeco' && source.resource.owner === 'data-archive'
            ? archives.authorizeRead!(inv, source)
            : documents.authorizeRead!(inv, source),
    validateRead: async (inv, source) => {
      if (source.resource.kind === 'keeco' && source.resource.owner === 'project-file') {
        if (!projectFiles) throw new Error('data_project_files_unavailable');
        await projectFiles.resources.validateRead!(inv, source);
      } else if (source.resource.kind === 'keeco' && source.resource.owner === 'artifact') {
        await attachments.resources.read(inv, source);
      } else if (source.resource.kind === 'keeco' && source.resource.owner === 'data-archive') {
        await archives.read(inv, source);
      } else {
        await documents.validateRead!(inv, source);
      }
    },
    visible: async (_inv, source) =>
      source.resource.kind === 'keeco' && source.resource.owner === 'project-file'
        ? ((await projectFiles?.visible(source)) ?? false)
        : true,
    read: (inv, source) =>
      source.resource.kind === 'keeco' && source.resource.owner === 'project-file'
        ? projectFiles
          ? projectFiles.resources.read(inv, source)
          : Promise.reject(new Error('data_project_files_unavailable'))
        : source.resource.kind === 'keeco' && source.resource.owner === 'artifact'
          ? attachments.resources.read(inv, source)
          : source.resource.kind === 'keeco' && source.resource.owner === 'data-archive'
            ? archives.read(inv, source)
            : documents.read(inv, source)
  };
  const resources: DataResourceOwner = {
    authorizeRead: (inv, source) => inScope(inv, () => sourceOwners.authorizeRead!(inv, source)),
    validateRead: (inv, source) => inScope(inv, () => sourceOwners.validateRead!(inv, source)),
    visible: (inv, source) => inScope(inv, () => sourceOwners.visible!(inv, source)),
    read: (inv, source) => inScope(inv, () => sourceOwners.read(inv, source))
  };
  return { guardedDocuments, attachments, projectFiles, resources, resolveActor };
}
