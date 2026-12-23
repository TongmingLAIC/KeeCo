import documentRuntimeEntries, {
  type DocumentRuntime
} from '@keeco/plugins/composition/bindings/document.runtime';
import { optionalProvider } from '@keeco/plugins/composition/libraries/provider';
import type { FastifyInstance } from 'fastify';
import { FsObjectStore, type SqliteDatabase } from '@keeco/storage';
import {
  DocumentError,
  type DocumentActor,
  type SqliteDocumentStore,
  type DocumentAttachments
} from '@keeco/document';
import type { Context } from '@keeco/cordis';
import type { Composition } from '@keeco/plugins';
import type { InstructionSkillArtifacts, SkillService } from '@keeco/skills';
import {
  officeAttachmentsFromDocumentHost,
  firstPartyOfficeAuthorizer,
  OFFICE_DEPLOYMENT_INSTALLATION
} from '@keeco/plugins/composition/libraries/documents/authorization';
import { OfficeServiceError } from '@keeco/office';
import { openOfficeUseWrites } from '@keeco/plugins/composition/libraries/documents/writing';
import { type OfficeNativeAuthorizer } from '@keeco/plugins/composition/libraries/documents/runtime';
import { type OfficeUseTargetOptions } from '@keeco/plugins/composition/libraries/documents/session-authority';
import { parseInvocation, withThemeVariants } from '@keeco/office';
import { requestPrincipal } from './host.js';
import { withTemplateLibrary } from './template-library-invoker.js';
import type { LocalPluginAdmission } from './local-plugin-authority.js';
import { createOfficePluginToolInvoker } from './office-invoker.js';
import { FileError } from './files.js';
import { DocumentCollaboration } from './document-collaboration.js';
import { SqliteFileCatalog, PersonalFilesService, type FileAdmission } from '@keeco/files';
import { createCoreFileService } from '@keeco/files';
import type { ResourceEvaluator } from '@keeco/identity';
import type { ApplicationInvocation } from '@keeco/files';
import type { DesktopFileAccess, DesktopFilePlugins } from './desktop-file-plugins.js';
import type { DesktopOriginalFiles } from './desktop-original-files.js';
import type { DocumentHostAttachments } from './document-attachments.js';
import { LocalManagedDocuments } from './local-managed-documents.js';
import { watchArtifactDirectory } from './local-artifact-directory.js';
import { mountLocalTemplateDirectory } from './local-template-directory.js';
import { join } from 'node:path';
import { lstat, mkdir } from 'node:fs/promises';
import type { LocalActor } from './app-core.js';
import type { ProductDomains } from './shared-domains.js';
import { sqliteEngine } from '@keeco/storage/driver';
import { applyDocumentCollaborationSchema, applyOfficeTemplateSchema } from '@keeco/local-schema';
const documentRuntime = optionalProvider<DocumentRuntime>(
  documentRuntimeEntries,
  'document.runtime'
);

type OfficeHost = Context['office'];

/** User document import/create and project-picker discovery use the existing
 * Office plugin and File routes. This is persistence/attachment adaptation. */
export async function mountLocalDocumentFiles(input: {
  product: Pick<
    ProductDomains,
    'officeUseWrites' | 'officeTemplates' | 'pluginTools' | 'documentCollaboration' | 'files'
  >;
  app: FastifyInstance;
  context: Context;
  templatesPlugin: LocalPluginAdmission | undefined;
  composition: Composition;
  db: SqliteDatabase;
  documents: SqliteDocumentStore;
  nativeFiles?: {
    root: string;
    templates: string;
    owner: () => Promise<LocalActor | null>;
    plugins?: DesktopFilePlugins;
  };
  attachments: DocumentAttachments & Pick<DocumentHostAttachments, 'metadata'>;
  originalFiles?: Pick<DesktopOriginalFiles, 'attachCatalogReader' | 'referenceCatalog'>;
  skills?: SkillService;
  skillArtifacts?: InstructionSkillArtifacts;
  reviewPublication?: import('@keeco/office').OfficeServiceOptions['reviewPublication'];
  authorizeTool: OfficeNativeAuthorizer;
  officeUse?: {
    readRun(
      actor: import('@keeco/document').DocumentActor,
      runId: string
    ): Promise<{ sessionId: string; status: import('@keeco/contracts').RunStatus } | null>;
    canReadSession(
      actor: import('@keeco/document').DocumentActor,
      sessionId: string
    ): Promise<boolean>;
  };
  documentsAuthority: {
    input: import('@keeco/document').DocumentConsumerGuard;
    guard: NonNullable<import('@keeco/office').OfficeServiceOptions['invocationGuard']>;
    evaluator: ResourceEvaluator;
  };
  fileAuthority: {
    admission: FileAdmission;
    evaluator: ResourceEvaluator;
    input: ReturnType<typeof import('./local-files-authority.js').localFilesAuthority>['input'];
  };
  fileCanManage: (
    invocation: ApplicationInvocation,
    actor: { tenantId: string; userId: string }
  ) => Promise<boolean>;
}) {
  const officeLive = (): OfficeHost | undefined => {
    try {
      const host = input.context.office;
      return host.available && !host.released ? host : undefined;
    } catch {
      return undefined;
    }
  };
  const requireOffice = (): OfficeHost => {
    const host = officeLive();
    if (!host) throw new OfficeServiceError('unavailable', 'Office 插件未启用');
    return host;
  };
  const { app, context, db, documents } = input;
  const releaseDocumentsEvaluator = context.authorization.evaluator(
    'documents',
    input.documentsAuthority.evaluator
  );
  async function mountOffice(provider: DocumentRuntime) {
    const officeUse = input.officeUse;
    const writes = officeUse
      ? await openOfficeUseWrites(db, documents, officeUse.readRun)
      : undefined;
    const templateHistory = input.nativeFiles && join(input.nativeFiles.templates, '.revisions');
    if (templateHistory) {
      await mkdir(templateHistory, { recursive: true, mode: 0o700 });
      if (!(await lstat(templateHistory)).isDirectory())
        throw new Error('local_template_history_invalid');
    }
    await applyOfficeTemplateSchema(db);
    const { catalog: templates, blobs: templateBlobs } = provider.templates(
      db,
      templateHistory ? new FsObjectStore(templateHistory) : undefined
    );
    if (input.nativeFiles)
      await mountLocalTemplateDirectory({
        app,
        db,
        root: input.nativeFiles.templates,
        catalog: templates,
        blobs: templateBlobs,
        owner: input.nativeFiles.owner
      });
    const officeOptions = {
      ...(writes ? { writeActivity: writes.activity } : {}),
      ...(input.reviewPublication ? { reviewPublication: input.reviewPublication } : {}),
      invocationGuard: input.documentsAuthority.guard,
      templates,
      installationAuthorizer: firstPartyOfficeAuthorizer({
        installations: [OFFICE_DEPLOYMENT_INSTALLATION],
        isLive: () => officeLive() !== undefined
      }),
      attachments: officeAttachmentsFromDocumentHost(input.attachments),
      ...(input.skills && input.skillArtifacts
        ? { skills: input.skills, skillArtifacts: input.skillArtifacts }
        : {})
    } satisfies Parameters<DocumentRuntime['local']>[0];
    const officeRegistration = provider.local(officeOptions);
    await input.composition.mountAll([officeRegistration]);
    const officeInvoker = createOfficePluginToolInvoker({
      invokeWithContext: (actor, operation, body, key) =>
        requireOffice().invokeWithContext(actor, operation, body, key)
    });
    input.product.pluginTools({
      invoker: withTemplateLibrary(input.context, officeInvoker, async (request) => {
        const principal = requestPrincipal(request);
        if (
          !principal?.ownerId ||
          principal.ownerId !== (await input.nativeFiles?.owner())?.ownerId
        )
          return null;
        const actor = {
          tenantId: principal.tenantId,
          subjectId: principal.userId,
          subjectKind: 'user' as const
        };
        const plugin = input.templatesPlugin;
        if (!plugin) return null;
        const binding = await plugin.resolve(actor, undefined, 'installed');
        if (!binding) return null;
        return {
          assertCurrent: () => plugin.assert(actor, binding),
          withCommit: (invoke) => plugin.withCommit(actor, binding, invoke)
        };
      })
    });
    input.product.officeTemplates({ office: () => officeLive() });
    if (officeUse && writes)
      input.product.officeUseWrites({
        writes,
        canReadSession: officeUse.canReadSession,
        available: () => officeLive() !== undefined
      });

    return { templates, officeOptions, registration: officeRegistration };
  }
  const mounted = documentRuntime && (await mountOffice(documentRuntime));
  await applyDocumentCollaborationSchema(db);
  const reviewState = new DocumentCollaboration(sqliteEngine(db), documents);
  input.product.documentCollaboration({
    store: reviewState,
    resolveActor: (request) => {
      if (!request.localActor) throw new FileError(401, '本机访问会话不可用，请重新打开 KeeCo。');
      return request.localActor;
    },
    admitComparison: (_request, actor, action) =>
      input.documentsAuthority.input(
        actor,
        'read',
        async () => {
          requireOffice();
        },
        action
      ),
    admit: (actor, documentId, operation, action) =>
      input.documentsAuthority.input(
        actor,
        operation,
        async () => {
          await documents.readDocument(actor, documentId, 0);
        },
        action
      )
  });
  const catalog = await SqliteFileCatalog.open(db, documents);
  const nativeFiles = input.nativeFiles;
  const working = nativeFiles && (await LocalManagedDocuments.open(db, catalog, nativeFiles.root));
  const synchronizeAttachment = (actor: import('@keeco/document').DocumentActor, id: string) =>
    working?.synchronizeAttachment(
      actor,
      id,
      async () => (await input.attachments.read(actor, id)).content
    );
  if (working) {
    documents.bindWorkingFiles(working);
    await catalog.observeDirectory({
      readText: (actor, id, disk) =>
        working.readText(disk, async () => {
          if (!disk.localOnly) await input.attachments.metadata(actor, id);
        }),
      writeText: (actor, id, disk, expectedDigest, text) =>
        working.writeText(disk, expectedDigest, text, async () => {
          if (!disk.localOnly) await input.attachments.metadata(actor, id);
        }),
      commitMove: (from, to, commit) => working.moveDirectory(from, to, commit),
      scan: (actor, force, reconcile) => working.scan(actor, force, reconcile),
      migrate: async (actor, sources) => {
        for (const source of sources) {
          if (source.kind === 'folder' || (await working.hasWorkingFile(actor, source))) continue;
          try {
            if (source.kind === 'document') await documents.readDocument(actor, source.id, 0);
            else await synchronizeAttachment(actor, source.id);
          } catch (error) {
            app.log.warn({ err: error, source: source.id }, 'Legacy artifact could not be placed');
          }
        }
      },
      apply: async (actor, change) => {
        if (change.moveDirectory)
          await working.moveDirectory(change.moveDirectory.from, change.moveDirectory.to);
        for (const path of change.createDirectories) await working.createDirectory(path);
        for (const file of change.diskFiles ?? []) await working.applyDiskFileChange(file);
        for (const id of change.documents) await documents.readDocument(actor, id, 0);
        for (const id of change.attachments ?? []) await synchronizeAttachment(actor, id);
        for (const id of change.removedDocuments) await working.remove(actor, id);
        for (const id of change.removedAttachments ?? [])
          await working.remove(actor, id, 'attachment');
        for (const path of change.removeDirectories.sort((a, b) => b.length - a.length))
          await working.removeDirectory(path);
      }
    });
  }
  const files = new PersonalFilesService(
    catalog,
    input.fileAuthority.admission,
    async () => {
      await db.query('SELECT id FROM file_directories LIMIT 0');
      await db.query('SELECT document_id FROM local_document_states LIMIT 0');
    },
    input.fileCanManage,
    input.documentsAuthority.input
  );
  // The host owns the catalog for its full lifetime, independent of installable packages.
  const fileService = context.plugin(createCoreFileService(files, input.fileAuthority.evaluator));
  await fileService;
  if (working && nativeFiles) {
    const watcher = watchArtifactDirectory(
      nativeFiles.root,
      async () => {
        const actor = await nativeFiles.owner();
        if (actor) await catalog.refreshDirectory(actor, true);
      },
      (error) => app.log.warn({ err: error }, 'Local artifact index refresh failed')
    );
    app.addHook('onClose', watcher.close);
  }
  const filePrincipal = (request: import('fastify').FastifyRequest) => {
    const principal = (request as { keecoPrincipal?: import('@keeco/contracts').Principal | null })
      .keecoPrincipal;
    if (principal?.kind !== 'local-owner') throw new FileError(403, '文件调用缺少本机所有者。');
    return principal;
  };
  const fileInvocation = (request: import('fastify').FastifyRequest) =>
    files.forInvocation({ kind: 'human', principal: filePrincipal(request) });
  const originals = working && nativeFiles && input.originalFiles;
  if (working && nativeFiles && originals) {
    originals.attachCatalogReader(async (actor, id, limit = Infinity, signal) => {
      const source = { kind: 'attachment' as const, id };
      const current = async () => {
        const entry = await catalog.get(actor, source, false);
        const disk = await catalog.diskEntry(actor, source);
        if (!entry.localFile || entry.localOnly || !disk || disk.localOnly || disk.folder)
          throw new FileError(404, '本机资料已不可用。');
        await input.attachments.metadata(actor, id);
        return { entry, disk };
      };
      return input.fileAuthority.input(
        actor,
        async () => {
          signal?.throwIfAborted();
          const owner = await nativeFiles.owner();
          if (!owner || owner.tenantId !== actor.tenantId || owner.userId !== actor.userId)
            throw new FileError(403, '当前账号无权读取此文件。');
        },
        async () => {
          let selected = await current();
          const snapshot = await working
            .readSnapshot(selected.disk, limit, signal)
            .catch(async (error: unknown) => {
              // An atomic save can reach disk before the directory watcher sees the new inode.
              if (!(error instanceof FileError) || (error.status !== 404 && error.status !== 409))
                throw error;
              signal?.throwIfAborted();
              await catalog.refreshDirectory(actor, true);
              selected = await current();
              return working.readSnapshot(selected.disk, limit, signal);
            });
          const { entry, disk } = selected;
          const latest = await current();
          if (
            !snapshot ||
            latest.disk.identity !== disk.identity ||
            latest.disk.path !== disk.path ||
            latest.entry.name !== entry.name ||
            latest.entry.mediaType !== entry.mediaType
          )
            throw new FileError(409, '文件正在更新，请重试。');
          return { name: entry.name, mediaType: entry.mediaType, content: snapshot.bytes };
        }
      );
    });
  }
  const plugins = nativeFiles?.plugins;
  input.product.files({
    ...(originals && {
      localReference: (request, actor, id) =>
        input.fileAuthority.admission(
          { kind: 'human', principal: filePrincipal(request) },
          actor,
          'files.import',
          { id, requiresRead: true },
          () => originals.referenceCatalog(actor, id)
        )
    }),
    ...(working
      ? {
          writeLocalText: (request, actor, change) =>
            fileInvocation(request).writeLocalText(actor, change),
          localContent: async (request, actor, id, reply) => {
            const source = { kind: 'attachment' as const, id };
            const entry = await fileInvocation(request).get(actor, source, false);
            const disk = await catalog.diskEntry(actor, source);
            if (!disk) throw new FileError(404, '本机文件不存在。');
            if (!entry.localOnly) await input.attachments.metadata(actor, id);
            const opened = await working.openContent(disk);
            try {
              if (!entry.localOnly) await input.attachments.metadata(actor, id);
              return reply
                .header('Cache-Control', 'no-store')
                .header('X-Content-Type-Options', 'nosniff')
                .header('Content-Disposition', 'attachment')
                .header('Content-Length', opened.size)
                .type('application/octet-stream')
                .send(opened.handle.createReadStream({ highWaterMark: 64 * 1024 }));
            } catch (error) {
              await opened.handle.close();
              throw error;
            }
          }
        }
      : {}),
    ...(working && plugins
      ? {
          nativeDelivery: {
            available: plugins.available,
            async history(request, actor, entry) {
              const invocation = fileInvocation(request);
              if (entry.kind === 'folder')
                await invocation.list(actor, {
                  parentId: entry.id,
                  query: '',
                  type: 'all',
                  offset: 0
                });
              else await invocation.get(actor, { kind: entry.kind, id: entry.id }, false);
              return plugins.history(filePrincipal(request), entry);
            }
          }
        }
      : {}),
    ...(working && plugins
      ? {
          nativeOpen: async (request, actor, entry, action) => {
            const { id } = entry;
            const access: DesktopFileAccess = async (send) => {
              const invocation = fileInvocation(request);
              if (entry.kind === 'folder') {
                if (action !== 'reveal')
                  throw new FileError(400, '请在系统文件管理器中打开文件夹。');
                await invocation.list(actor, { parentId: id, query: '', type: 'all', offset: 0 });
                const parts = await working.directory(actor, id);
                if (!parts) throw new FileError(404, '文件夹不存在或不可访问。');
                return send(parts);
              }
              const indexed = await invocation.get(actor, { kind: entry.kind, id }, false);
              if (entry.kind === 'attachment') {
                const disk = await catalog.diskEntry(actor, { kind: entry.kind, id });
                if (!disk) throw new FileError(404, '产物没有可打开的本地文件。');
                if (!indexed.localOnly) await input.attachments.metadata(actor, id);
                const { handle } = await working.openContent(disk);
                await handle.close();
                return send(disk.path.split('/'));
              }
              return await input.documentsAuthority.input(
                actor,
                'read',
                async () => {
                  await catalog.get(actor, { kind: 'document', id }, false);
                },
                async () => {
                  await documents.readDocument(actor, id, 0);
                  const parts = await working.file(actor, id);
                  if (!parts) throw new FileError(404, '文档没有可打开的本地文件。');
                  return send(parts);
                }
              );
            };
            try {
              return await plugins.invoke(filePrincipal(request), entry, action, access);
            } catch (error) {
              if (error instanceof DocumentError) throw new FileError(409, error.message);
              throw error;
            }
          }
        }
      : {}),
    commandsForRequest: fileInvocation,
    catalog: null,
    forRequest: fileInvocation,
    resolveActor: (request) => {
      if (!request.localActor) throw new FileError(401, '本机访问会话不可用，请重新打开 KeeCo。');
      return request.localActor;
    }
  });
  const invoke: OfficeUseTargetOptions['invoke'] = async (input, operation, body, key, report) => {
    requireOffice();
    const scope = context.isolate('office').isolate('officeSkills');
    if (!mounted) throw new OfficeServiceError('unavailable', 'Office 插件未启用');
    const fiber = scope.plugin(mounted.registration.plugin);
    let host: typeof context.office | undefined;
    try {
      await fiber;
      host = scope.office;
      return await host.invokeWithContext(
        { ...input, installationId: OFFICE_DEPLOYMENT_INSTALLATION },
        operation,
        body,
        key
      );
    } finally {
      try {
        await fiber.dispose();
        report({ resource: 'office-cordis-scope', released: host?.released === true });
      } catch (error) {
        report({
          resource: 'office-cordis-scope',
          released: false,
          failure: error instanceof Error ? error.message : String(error)
        });
      }
    }
  };
  const extractAttachmentText: OfficeHost['extractAttachmentText'] = (actor, id) =>
    requireOffice().extractAttachmentText(actor, id);
  const extractFileText: OfficeHost['extractFileText'] = (name, content, signal) =>
    requireOffice().extractFileText(name, content, signal);
  const withCachedFileText: OfficeHost['withCachedFileText'] = (task) =>
    requireOffice().withCachedFileText(task);
  const understandAttachment: OfficeHost['understandAttachment'] = (actor, id, target, signal) =>
    requireOffice().understandAttachment(actor, id, target, signal);
  // Historical catalog receipts use the same live document-read authority as
  // other source reads; they are not synthetic human MCP invocations.
  const readCatalogHistory: import('@keeco/execution-plane').OfficeCatalogHistoryReader = async (
    actor,
    operation,
    args,
    revisions
  ) => {
    if (!mounted) throw new OfficeServiceError('unavailable', 'Office 插件未启用');
    const { templates } = mounted;
    const parsed = parseInvocation(operation, JSON.stringify(args));
    if (!['listtemplates', 'listthemes', 'listbrands'].includes(operation))
      throw new OfficeServiceError('permission_denied', 'Unsupported catalog history read');
    const validate = async () => {
      requireOffice();
    };
    return input.documentsAuthority.input(actor, 'read', validate, async () => {
      if (operation === 'listbrands') return { brands: await templates.listBrands(actor) };
      const options = parsed.args;
      const rows = await templates.list(
        actor,
        {
          ...(options.format ? { format: String(options.format) } : {}),
          ...(operation === 'listthemes'
            ? { kind: 'theme' }
            : options.kind
              ? { kind: String(options.kind) }
              : {}),
          ...(options.tag ? { tag: String(options.tag) } : {}),
          ...(options.source ? { source: String(options.source) } : {})
        },
        revisions
      );
      return { templates: rows.map(withThemeVariants) };
    });
  };
  return {
    readCatalogHistory,
    files,
    synchronizePublishedAttachment: working?.synchronizeAttachment.bind(working),
    probe: async () => {
      const host = requireOffice();
      await db.query('SELECT document_id FROM local_document_states LIMIT 0');
      await db.query('SELECT id FROM office_templates LIMIT 0');
      return host.probe();
    },
    tools:
      documentRuntime?.tools(
        { invokeWithContext: (...args) => requireOffice().invokeWithContext(...args) },
        sqliteEngine(db),
        invoke,
        input.authorizeTool
      ) ?? [],
    extractAttachmentText,
    extractFileText,
    withCachedFileText,
    understandAttachment,
    close: async () => {
      await fileService.dispose();
      if (mounted)
        await input.composition.setEnabled(
          mounted.registration.id ?? mounted.registration.name,
          false
        );
      releaseDocumentsEvaluator();
    }
  };
}
