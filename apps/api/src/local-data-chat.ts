import { createDataToolStorage } from '@keeco/plugins/data/host/storage';
import {
  executorSealFacts,
  isBindingIntact,
  type BoundSessionPlugin,
  type ExecutionPrincipal,
  type ExecutionTarget,
  type RunRecord,
  type RunStore
} from '@keeco/agent-runtime';
import type { ArtifactReferenceRetainer, ArtifactService } from '@keeco/artifacts';
import type { SessionPluginSelection } from '@keeco/contracts';
import { assetLocalization } from '@keeco/contracts';
import type { DocumentAttachments, DocumentStore } from '@keeco/document';
import {
  assertSessionEvidenceSourceScope,
  assertSessionMaintenanceEvidenceScope,
  type CapabilityPermissions
} from '@keeco/execution-plane';
import { newEntityId } from '@keeco/ids';
import {
  PersonalLocalModelAccessPolicy,
  type ModelCatalogStore,
  type ProviderCredentialResolver
} from '@keeco/model-gateway';
import type {
  StandardActor,
  StandardResourceContext,
  TrustedServicePin
} from '@keeco/plugin-platform';
import { StandardPluginError, trustedServiceArtifactRetainer } from '@keeco/plugin-platform';
import { shippedBundleIcon, shippedBundleReferences } from '@keeco/plugins/composition';
import { bundleEntryCatalog } from '@keeco/plugins/composition/catalog-metadata';
import {
  DataAnswerLedger,
  DataSettingsStore,
  UnifiedDataStore,
  DataModelBudget,
  consumeDataDirectoryCompletion,
  createDataModels,
  dataChatCapabilities,
  dataChatRegistration,
  dataChatSchemas,
  dataMethodSchemas,
  dataSemanticSchemas,
  dataSettingsSchema,
  isDataSelection,
  resolveDataCollection,
  textDigest,
  withDataCollectionScope,
  type DataChatTool,
  type DataInvocation,
  type DataMethodTool,
  SqlDataRepository
} from '@keeco/plugins/data';
import { executeDataTool } from '@keeco/plugins/data/host/execute';
import { validateDataMethodResult } from '@keeco/plugins/data/host/method-sources';
import {
  dataPluginContextOf,
  dataPluginEntry,
  validateDataPluginBinding,
  validateDataPluginModule,
  type DataPluginBinding,
  type DataPluginPort
} from '@keeco/plugins/data/host/plugin-binding';
import type { DataProjectFilesPort } from '@keeco/plugins/data/host/project-files';
import { localDataResources } from '@keeco/plugins/data/host/resources';
import {
  DataSourceConsumption,
  recordedDataSourceRetention,
  validateRecordedDataSource
} from '@keeco/plugins/data/host/source-consumption';
import {
  createDataSourceEvidence,
  validateDataDirectoryEvidence,
  type DataSourceEvidence
} from '@keeco/plugins/data/host/source-evidence';
import type { AttachmentTextExtraction } from '@keeco/plugins/documents';
import { PersonalSkillOwner, type SkillService } from '@keeco/skills';
import type { SqliteDatabase } from '@keeco/storage';
import type { FastifyInstance, FastifyReply } from 'fastify';
import { AsyncLocalStorage } from 'node:async_hooks';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import type { CordisPluginDocument } from './cordis-plugin-catalog.js';
import {
  dataApplicationAccess,
  dataApprovalCallId,
  dataSessionOperations,
  withDataApplicationPolicy
} from './data-application-policy.js';
import { createDataDirectoryCallCompletion } from './local-data-directory-call.js';
import {
  createDataHistorySourceAuthorizer,
  createDataMaintenanceSourceAuthorizer,
  dataHistorySourceAuthority,
  type DataHistorySourceContext,
  type DataMaintenanceSourceContext
} from './local-data-history-source.js';
import {
  createLocalDataModelSourceValidator,
  createNativeDataModelSourceValidator,
  type DataModelSourcePorts
} from './local-data-model-sources.js';
import { boundDataGenerationBody, localDataGateway } from './local-data-models.js';
import { applyDataModelBudgetSchema, applyDataDeliverySchema } from '@keeco/local-schema';
import { sqliteEngine } from '@keeco/storage/driver';
const DATA_PACKAGE_NAME = 'keeco-data';
const dataCopy = bundleEntryCatalog.get('keeco-data-chat');
const dataName = dataCopy?.name ?? 'DataMind';
const dataIcon = shippedBundleIcon('@keeco/plugins/data');
const dataReferences = shippedBundleReferences('@keeco/plugins/data');
const dataProduct: CordisPluginDocument['product'] = {
  sourceNamespace: 'keeco-data',
  packageKey: DATA_PACKAGE_NAME,
  ...(dataIcon ? { icon: dataIcon } : {}),
  ...(dataReferences ? { references: dataReferences } : {}),
  ...assetLocalization({
    name: dataName,
    summary: '查询文档、关系和表格，核对原文依据。',
    i18n: {
      defaultLocale: 'zh-CN',
      translations: {
        'zh-CN': {
          name: dataName,
          summary: '查询文档、关系和表格，核对原文依据。'
        },
        en: {
          name: dataCopy?.english?.[0] ?? 'DataMind',
          summary:
            'Connect data, query across documents, relationships and tables, and verify original evidence.'
        }
      }
    }
  }),
  documentation:
    'DataMind 默认供普通会话使用，支持文档与表格的跨文件查询、计算和原文证据核验。权限撤销后不能发起相应数据操作，已接入的资料不会被删除；可在“资料 → 已接入资料”中查看和移除。\n\n使用会话所选的生成模型；语义检索需要另行选择可用的 embedding 模型，未配置时仍可使用明确标记的词法检索。仅处理本会话或明确指定的资料，不自动扫描全部文件。查看、接入和查询的授权仍分别校验。',
  publisher: 'KeeCo',
  publisherOrigin: 'first-party',
  distributionSource: 'bundled',
  delivery: 'builtin-static',
  sceneTags: ['数据', '证据'],
  contracts: ['cordis.plugin']
};

const actorOf = (principal: ExecutionPrincipal): StandardActor => ({
  tenantId: principal.tenantId,
  subjectId: principal.subject.id,
  subjectKind: principal.subject.kind
});
/** Sealed queued runs retain their bytes before a runtime instance is allocated. */
export function localDataArtifactRetainer(db: SqliteDatabase): ArtifactReferenceRetainer {
  const owner = trustedServiceArtifactRetainer(db);
  return {
    retained: async (fact) => {
      if (await owner.retained(fact)) return true;
      if (
        (
          await db.query(
            "SELECT name FROM sqlite_master WHERE type='table' AND name='data_publication_exports'"
          )
        ).rows.length &&
        (
          await db.query(
            'SELECT 1 FROM data_publication_exports WHERE artifact_id=? OR digest=? LIMIT 1',
            [fact.artifactId, fact.digest ?? '']
          )
        ).rows.length
      )
        return true;
      const rows = await db.query(
        `SELECT 1 FROM agent_runs r,json_each(r.binding,'$.pluginComposition') p,json_each(p.value,'$.entry.config.context.assets') a
      WHERE r.status NOT IN ('succeeded','failed','canceled') AND json_extract(p.value,'$.selection.cordis.sourceNamespace')='keeco-data'
      AND (json_extract(a.value,'$.artifactId')=? OR (? IS NOT NULL AND json_extract(a.value,'$.digest')=?)) LIMIT 1`,
        [fact.artifactId, fact.digest, fact.digest]
      );
      return rows.rows.length > 0;
    }
  };
}

export function createDataReaderSweep(db: SqliteDatabase) {
  let readersReady = false;
  const stale = `expires_at<=? OR EXISTS (
    SELECT 1 FROM agent_runs r WHERE r.id=data_publication_readers.run_id
      AND r.status IN ('succeeded','failed','canceled')
  )`;
  return async () => {
    // The data plugin can initialize its tables after the host has started.
    readersReady ||=
      (
        await db.query(
          "SELECT 1 FROM sqlite_master WHERE type='table' AND name='data_publication_readers'"
        )
      ).rows.length > 0;
    if (!readersReady) return;
    const params = [Date.now()];
    const due = await db.query(
      `SELECT 1 FROM data_publication_readers WHERE ${stale} LIMIT 1`,
      params
    );
    if (!due.rows.length) return;
    // A live reader may have renewed its lease since the probe.
    await db.transaction([{ sql: `DELETE FROM data_publication_readers WHERE ${stale}`, params }]);
  };
}

export async function mountLocalDataChat(options: {
  app: FastifyInstance;
  db: SqliteDatabase;
  artifacts: ArtifactService;
  skills?: SkillService;
  documents: DocumentStore;
  documentAccess: import('@keeco/document').DocumentConsumerGuard;
  attachments: DocumentAttachments;
  projectFiles?: DataProjectFilesPort;
  extractAttachmentText(
    actor: import('@keeco/document').DocumentActor,
    id: string
  ): Promise<AttachmentTextExtraction>;
  runs: RunStore;
  permissions: CapabilityPermissions;
  publishCapabilities(target: ExecutionTarget | null): void;
  workspaceId: string;
  /** Verified current local account mapping; never request/model supplied identity. */
  identity(userId: string): Promise<{ ownerId: string; tenantId: string } | null>;
  gateway(): Promise<{
    catalog: ModelCatalogStore;
    credentials: ProviderCredentialResolver;
  } | null>;
  plugin?: DataPluginPort & { context(actor: StandardActor): Promise<DataPluginBinding | null> };
}) {
  const { app, db, runs } = options;
  const incarnation = newEntityId();
  let closed = false;
  const disposeListeners = new Set<() => void>();
  app.addHook('onClose', async () => {
    closed = true;
    for (const listener of disposeListeners) listener();
    disposeListeners.clear();
  });
  const requirePlugin = () => {
    if (!options.plugin || closed) throw new Error('data_plugin_unavailable');
    return options.plugin;
  };
  const resolvePlugin = async (actor: StandardActor) => {
    if (!(await validActor(actor))) throw new Error('data_account_unavailable');
    const binding = await requirePlugin().resolve(actor);
    if (!binding) throw new Error('data_plugin_unavailable');
    await requirePlugin().assert(actor, binding);
    return binding;
  };
  type DataCallAuthority = {
    runId: string;
    callId: string;
    approvalCallId: string;
    parent: Parameters<CapabilityPermissions['assertApplicationDependency']>[1];
    validateResult?: () => Promise<void>;
    sourceEvidence?: (result: Record<string, unknown>) => DataSourceEvidence;
    directory?: ReturnType<typeof createDataDirectoryCallCompletion>;
  };
  const callAuthority = new AsyncLocalStorage<DataCallAuthority>();
  const validActor = async (actor: StandardActor) => {
    const who = actor.subjectKind === 'user' ? await options.identity(actor.subjectId) : null;
    return who?.tenantId === actor.tenantId ? who : null;
  };
  const runFor = async (actor: StandardActor, runId: string) => {
    const run = await runs.getRun(runId);
    if (
      !(await validActor(actor)) ||
      !run?.binding ||
      run.status !== 'running' ||
      !isDeepStrictEqual(actorOf(run.binding.principal), actor) ||
      run.workspaceId !== options.workspaceId
    )
      throw new Error('data_run_unauthorized');
    if (run.input.sessionContext && !(await runs.revalidateSessionRun?.(run.id))?.ok)
      throw new Error('session_authorization_revoked');
    return run;
  };
  await applyDataModelBudgetSchema(db);
  const budget = new DataModelBudget(sqliteEngine(db));
  const settings = new DataSettingsStore(db);
  await applyDataDeliverySchema(db);
  const answerLedger = new DataAnswerLedger(db);
  const withManagement = async <T>(
    actor: StandardActor,
    capability: DataChatTool,
    reply: FastifyReply,
    task: () => Promise<T>
  ) => {
    try {
      const binding = await resolvePlugin(actor);
      return await requirePlugin().withCommit(actor, binding, () =>
        withDataApplicationPolicy(options.permissions, db, actor.subjectId, capability, task)
      );
    } catch (error) {
      if (
        (error instanceof StandardPluginError &&
          ['owner_unavailable', 'conflict', 'cas_conflict'].includes(error.code)) ||
        (error instanceof Error && error.message === 'data_plugin_unavailable')
      )
        return reply.code(409).send({
          error: {
            code: 'data_plugin_unavailable',
            message: '数据插件当前不可用，请在插件中心检查启用状态或重试加载。'
          }
        });
      throw error;
    }
  };
  // This account-management view has no resource reader or model adapter.
  // It cannot broaden the sources a conversation may query.
  const sourceManagement = async (request: import('fastify').FastifyRequest) => {
    const local = request.localActor;
    if (!local) throw Object.assign(new Error('请先验证账号身份。'), { statusCode: 401 });
    const actor: StandardActor = {
      tenantId: local.tenantId,
      subjectId: local.userId,
      subjectKind: 'user'
    };
    const who = await validActor(actor);
    if (!who) throw Object.assign(new Error('账号暂不可用。'), { statusCode: 403 });
    const inv: DataInvocation = {
      subjectId: who.ownerId,
      operationId: newEntityId(),
      installationId: '',
      releaseDigest: '',
      signal: new AbortController().signal
    };
    const data = new UnifiedDataStore(
      new SqlDataRepository(sqliteEngine(db)),
      {
        read: async () => {
          throw new Error('data_management_content_read_denied');
        }
      },
      {},
      {
        authorize: async () => {
          if ((await validActor(actor))?.ownerId !== who.ownerId)
            throw Object.assign(new Error('账号授权已变化，请重新读取。'), { statusCode: 403 });
        }
      }
    );
    return { data, inv, actor };
  };
  app.get('/api/v1/data/sources', async (request, reply) => {
    reply.header('cache-control', 'private, no-store');
    const query = z
      .object({ after: z.uuidv7().optional(), search: z.string().max(200).optional() })
      .safeParse(request.query);
    if (!query.success) return reply.code(400).send({ error: { code: 'invalid_cursor' } });
    const { data, inv, actor } = await sourceManagement(request);
    return withManagement(actor, 'data.sources', reply, () =>
      data.ownedSources(inv, query.data.after, query.data.search)
    );
  });
  app.post('/api/v1/data/sources/remove', async (request, reply) => {
    reply.header('cache-control', 'private, no-store');
    const body = z.strictObject({ generationId: z.uuidv7() }).safeParse(request.body);
    if (!body.success) return reply.code(400).send({ error: { code: 'invalid_source' } });
    const { data, inv, actor } = await sourceManagement(request);
    try {
      return await withManagement(actor, 'data.remove', reply, () =>
        data.forgetSource(inv, body.data.generationId)
      );
    } catch (error) {
      if (error instanceof Error && error.message === 'data_source_unavailable')
        return reply.code(409).send({
          error: {
            code: 'data_source_unavailable',
            message: '资料已移除或发生变化，请刷新后核对。'
          }
        });
      throw error;
    }
  });
  const availableEmbeddings = async (actor: StandardActor) => {
    const deps = await options.gateway();
    if (!deps) return [];
    const policy = new PersonalLocalModelAccessPolicy(deps.catalog);
    const result = [];
    for (const model of await deps.catalog.listModels(actor.tenantId, { status: 'enabled' })) {
      if (
        !model.modelTypes.includes('embedding') ||
        !(await policy.canUse({ tenantId: actor.tenantId, userId: actor.subjectId }, model))
      )
        continue;
      const routes = await deps.catalog.listRoutes(actor.tenantId, model.id);
      let configured = false;
      for (const route of routes) {
        if (route.status !== 'enabled' || route.protocol !== 'openai.embeddings') continue;
        const provider = await deps.catalog.getProvider(actor.tenantId, route.providerId);
        if (provider?.status === 'active' && provider.credentialRef) configured = true;
      }
      if (!configured) continue;
      result.push(model);
    }
    return result;
  };
  app.get('/api/v1/data/settings', async (request, reply) => {
    const local = request.localActor;
    if (!local) return reply.code(401).send({ error: { code: 'unauthenticated' } });
    const actor: StandardActor = {
      tenantId: local.tenantId,
      subjectId: local.userId,
      subjectKind: 'user'
    };
    const who = await validActor(actor);
    if (!who) return reply.code(403).send({ error: { code: 'data_account_unavailable' } });
    return withManagement(actor, 'data.status', reply, async () => {
      const value = await settings.read(who.ownerId);
      const models = (await availableEmbeddings(actor)).map((model) => ({
        id: model.id,
        name: model.name
      }));
      return {
        ...value,
        models,
        status: !value.embeddingModelId
          ? 'unconfigured'
          : models.some((model) => model.id === value.embeddingModelId)
            ? 'configured'
            : 'unavailable'
      };
    });
  });
  app.post('/api/v1/data/settings', async (request, reply) => {
    const local = request.localActor;
    if (!local) return reply.code(401).send({ error: { code: 'unauthenticated' } });
    const actor: StandardActor = {
      tenantId: local.tenantId,
      subjectId: local.userId,
      subjectKind: 'user'
    };
    const who = await validActor(actor);
    if (!who) return reply.code(403).send({ error: { code: 'data_account_unavailable' } });
    const value = dataSettingsSchema.safeParse(request.body);
    if (!value.success) return reply.code(400).send({ error: { code: 'data_settings_invalid' } });
    try {
      return await withManagement(actor, 'data.index', reply, async () => {
        if (
          value.data.embeddingModelId &&
          !(await availableEmbeddings(actor)).some(
            (model) => model.id === value.data.embeddingModelId
          )
        )
          throw Object.assign(new Error('data_embedding_model_unavailable'), { statusCode: 400 });
        return settings.save(who.ownerId, value.data);
      });
    } catch (error) {
      if (error instanceof Error && error.message === 'data_settings_conflict')
        return reply.code(409).send({ error: { code: error.message } });
      if (error instanceof Error && error.message === 'data_embedding_model_unavailable')
        return reply.code(400).send({ error: { code: error.message } });
      throw error;
    }
  });
  const perform = async (
    pin: Pick<TrustedServicePin, 'actor' | 'runId'> & {
      context: Pick<StandardResourceContext, 'installationId' | 'revisionDigest'>;
      application: DataPluginBinding;
    },
    raw: unknown,
    signal: AbortSignal
  ) => {
    const input = z
      .strictObject({
        tool: z.enum(Object.keys(dataChatSchemas) as [DataChatTool, ...DataChatTool[]]),
        args: z.unknown()
      })
      .parse(raw);
    const args = dataChatSchemas[input.tool].parse(input.args);
    const who = await validActor(pin.actor);
    if (!who) throw new Error('data_account_unavailable');
    const application = pin.application;
    if (application.installationId !== pin.context.installationId)
      throw new Error('data_plugin_scope_mismatch');
    const withCommit = <T>(task: () => Promise<T>) =>
      requirePlugin().withCommit(pin.actor, application, task);
    // Original source owners use their own DB handle. Keep the application
    // predicates active through source consumption and metadata commit, not only data indexing.
    const { database: dataDb, withAccess: withSourceAccess } = dataApplicationAccess(
      options.permissions,
      db,
      pin.actor.subjectId,
      input.tool,
      withCommit,
      () => requirePlugin().assert(pin.actor, application)
    );
    const sourceRun = await runFor(pin.actor, pin.runId);
    const projectSessionId = sourceRun.input.sessionContext?.sessionId;
    if (!projectSessionId) throw new Error('data_session_scope_required');
    const inv: DataInvocation = {
      subjectId: who.ownerId,
      sessionId: projectSessionId,
      operationId: pin.runId,
      installationId: pin.context.installationId,
      releaseDigest: pin.context.revisionDigest,
      signal
    };
    const validate = async () => {
      signal.throwIfAborted();
      const run = await runFor(pin.actor, pin.runId);
      const call = callAuthority.getStore();
      await options.permissions.assertCall(
        run,
        input.tool,
        input.args as Record<string, unknown>,
        call?.runId === run.id ? call.approvalCallId : undefined
      );
      await requirePlugin().assert(pin.actor, application);
    };
    const withCallSourceDependencies = async <T>(task: () => Promise<T>) => {
      const run = await runFor(pin.actor, pin.runId);
      const call = callAuthority.getStore();
      if (call?.runId !== run.id) throw new Error('data_call_authority_missing');
      return options.permissions.withApplicationCallDependencies(run, call.parent, task);
    };
    const validateModelInput = () =>
      withCommit(() =>
        withDataApplicationPolicy(
          options.permissions,
          db,
          pin.actor.subjectId,
          input.tool,
          async () => {
            await validate();
            await withCallSourceDependencies(() =>
              withDataCollectionScope(dataDb, publicationInvocation, () =>
                sourceConsumption.validate()
              )
            );
          }
        )
      );
    const actor = {
      tenantId: pin.actor.tenantId,
      userId: pin.actor.subjectId,
      admin: false,
      managementScope: 'own' as const
    };
    let models: ReturnType<typeof createDataModels> | undefined;
    const getModels = async () => {
      if (models) return models;
      const deps = await options.gateway();
      if (!deps) throw new Error('data_model_gateway_unavailable');
      const run = await runFor(pin.actor, pin.runId);
      const generation = run.binding!.model?.identifier;
      const entry = run.binding!.pluginComposition?.find((item) => isDataSelection(item.selection));
      const selectedSettings = dataSettingsSchema.parse(
        (entry?.entry.config as { dataSettings?: unknown } | undefined)?.dataSettings ?? {}
      );
      const semantic = Object.hasOwn(dataSemanticSchemas, input.tool);
      const embedding =
        semantic && selectedSettings.embeddingModelId
          ? (await availableEmbeddings(pin.actor)).find(
              (model) => model.id === selectedSettings.embeddingModelId
            )
          : undefined;
      if (semantic && selectedSettings.embeddingModelId && !embedding)
        throw new Error('data_embedding_model_unavailable');
      const embeddingProfile = embedding
        ? textDigest(
            JSON.stringify({
              model: embedding,
              routes: await deps.catalog.listRoutes(actor.tenantId, embedding.id)
            })
          )
        : undefined;
      if (!generation) throw new Error('data_generation_model_unavailable');
      models = createDataModels({
        governedNative: await localDataGateway(db, deps.catalog, deps.credentials),
        principal: async () => actor,
        validate: validateModelInput,
        ...(embedding && embeddingProfile
          ? {
              validateEmbedding: async () => {
                await validateModelInput();
                const current = (await availableEmbeddings(pin.actor)).find(
                  (model) => model.id === embedding.id
                );
                if (
                  !current ||
                  textDigest(
                    JSON.stringify({
                      model: current,
                      routes: await deps.catalog.listRoutes(actor.tenantId, current.id)
                    })
                  ) !== embeddingProfile
                )
                  throw new Error('data_embedding_configuration_changed');
              }
            }
          : {}),
        reserve: (ctx, kind) => budget.reserve(ctx, kind),
        prepareGeneration: async (body) => {
          const current = await runFor(pin.actor, pin.runId);
          const bound = current.binding!.model!;
          return boundDataGenerationBody(deps.catalog, actor, bound, body);
        },
        models: {
          generation,
          generationProtocol: run.binding!.model?.routeProtocol ?? 'openai.chat',
          ...(embedding && embeddingProfile ? { embedding: embedding.id, embeddingProfile } : {})
        }
      });
      return models;
    };
    let publicationInvocation: DataInvocation = {
      ...inv,
      ...(projectSessionId ? { sessionId: projectSessionId } : {})
    };
    if ('collectionId' in args && typeof args.collectionId === 'string')
      publicationInvocation = await resolveDataCollection(
        dataDb,
        publicationInvocation,
        args.collectionId
      );
    const { guardedDocuments, attachments, projectFiles, resources, resolveActor } =
      localDataResources({
        documents: options.documents,
        documentAccess: options.documentAccess,
        attachments: options.attachments,
        artifacts: options.artifacts,
        extractAttachmentText: options.extractAttachmentText,
        ...(options.projectFiles ? { projectFiles: options.projectFiles } : {}),
        actor,
        sessionId: projectSessionId,
        subjectId: inv.subjectId,
        invocation: inv,
        signal,
        validate,
        authorizeProject: async (path, operation = 'read') => {
          await validate();
          const run = await runFor(pin.actor, pin.runId);
          const call = callAuthority.getStore();
          if (call?.runId !== run.id) throw new Error('data_call_authority_missing');
          await options.permissions.assertApplicationDependency(
            run,
            call.parent,
            operation === 'list' ? 'workspace.files.list' : 'workspace.files.read',
            operation === 'list' ? { prefix: path } : { path }
          );
        }
      });
    const sourceConsumption = new DataSourceConsumption(resources);
    const data = new UnifiedDataStore(
      new SqlDataRepository(sqliteEngine(dataDb)),
      sourceConsumption.resources,
      input.tool !== 'data.query' && !['data.index', 'data.search.semantic'].includes(input.tool)
        ? {}
        : await getModels(),
      {
        authorize: validate,
        withRead: (_invocation, task) =>
          withSourceAccess(() =>
            withCallSourceDependencies(() =>
              withDataCollectionScope(dataDb, publicationInvocation, task)
            )
          )
      }
    );
    const activeCall = callAuthority.getStore();
    if (activeCall?.runId === pin.runId) {
      activeCall.validateResult = validateModelInput;
      activeCall.sourceEvidence = (result) =>
        createDataSourceEvidence(input.tool, inv, sourceConsumption.snapshot(), result);
    }
    let executed = false;
    const execute = () =>
      executeDataTool({
        input,
        args,
        options,
        pin,
        inv,
        publicationInvocation,
        storage: createDataToolStorage(dataDb, data, projectFiles),
        data,
        sourceConsumption,
        activeCall,
        projectFiles,
        attachments,
        guardedDocuments,
        actor,
        projectSessionId,
        callId: callAuthority.getStore()?.callId,
        validate,
        validateModelInput,
        validActor,
        resolveActor,
        runFor,
        withSourceAccess,
        onExecuted: () => {
          executed = true;
        }
      });
    const executeOnce = async () => {
      const result = await execute();
      executed = true;
      return result;
    };
    try {
      // Ingestion has no model client. Keep its original reads and indexing
      // inside one application use scope, retaining every live source check
      // and commit predicate. Model calls and usage settlement stay outside it.
      const result =
        input.tool === 'data.ingest' ? await withSourceAccess(executeOnce) : await executeOnce();
      await validateModelInput();
      return result;
    } catch (error) {
      if (executed && error instanceof Error)
        Object.assign(error, { dataOperationCompleted: true });
      throw error;
    }
  };
  let published = false;
  const publish = (enabled: boolean) => {
    if (published === enabled) return;
    options.publishCapabilities(enabled ? target : null);
    published = enabled;
  };
  const selected = async (
    principal: ExecutionPrincipal,
    selection: SessionPluginSelection,
    metadataOnly = false
  ) => {
    if (
      !isDataSelection(selection) ||
      ('config' in selection && selection.config && Object.keys(selection.config).length)
    )
      throw new Error('data_selection_invalid');
    if (
      !selection.operations.length ||
      new Set(selection.operations).size !== selection.operations.length ||
      selection.operations.some((id) => !Object.hasOwn(dataChatSchemas, id))
    )
      throw new Error('data_operation_invalid');
    const actor = actorOf(principal);
    const application = metadataOnly
      ? await options.plugin?.context(actor)
      : await resolvePlugin(actor);
    if (!application) throw new Error('data_plugin_unavailable');
    publish(true);
    const who = await validActor(actor);
    if (!who) throw new Error('data_account_unavailable');
    return dataPluginEntry(
      application,
      [...selection.operations],
      await settings.read(who.ownerId)
    );
  };
  const target: ExecutionTarget = {
    id: 'keeco-data-chat',
    kind: 'local-trusted',
    trusted: true,
    canExecute: (id) => Object.hasOwn(dataChatSchemas, id),
    describeCapability: (id) => dataChatCapabilities.find((c) => c.id === id) ?? null,
    async execute(command, runtime) {
      const receipt = { attemptId: command.attemptId, leaseGeneration: command.leaseGeneration };
      const signal = runtime?.signal ?? AbortSignal.timeout(30000);
      const sideEffect =
        dataChatCapabilities.find((capability) => capability.id === command.capabilityId)
          ?.sideEffect ?? 'none';
      let completed = false;
      try {
        signal.throwIfAborted();
        const suppliedInvocation = z
          .object({
            runId: z.string(),
            callId: z.string().optional(),
            attemptId: z.string().optional(),
            bindingDigest: z.string(),
            generation: z.number().int()
          })
          .parse(command.input.invocation);
        if (
          (suppliedInvocation.callId !== undefined &&
            suppliedInvocation.callId !== command.callId) ||
          (suppliedInvocation.attemptId !== undefined &&
            suppliedInvocation.attemptId !== command.attemptId)
        )
          throw new Error('data_command_mismatch');
        const invocation = {
          ...suppliedInvocation,
          callId: command.callId,
          attemptId: command.attemptId
        };
        const run = await runs.getRun(invocation.runId);
        if (!run?.binding) throw new Error('data_run_binding_missing');
        const actor = actorOf(run.binding.principal);
        await runFor(actor, run.id);
        const bound = run.binding.tools.find((t) => t.capability === command.capabilityId);
        if (
          !bound ||
          command.target.id !== target.id ||
          command.target.kind !== target.kind ||
          bound.capabilityVersion !== command.capabilityVersion ||
          invocation.bindingDigest !== run.binding.closureDigest ||
          invocation.generation !== run.leaseGeneration ||
          command.leaseGeneration !== run.leaseGeneration ||
          command.authorization.subject !== `user:${actor.subjectId}` ||
          command.authorization.tenantId !== actor.tenantId ||
          command.authorization.workspaceId !== options.workspaceId
        )
          throw new Error('data_command_mismatch');
        const entry = run.binding.pluginComposition?.find((e) => isDataSelection(e.selection));
        if (
          !entry ||
          !entry.selection.operations.includes(command.capabilityId) ||
          !Object.hasOwn(dataChatSchemas, command.capabilityId)
        )
          throw new Error('data_operation_not_granted');
        const { invocation: _internal, ...args } = command.input;
        dataChatSchemas[command.capabilityId as DataChatTool].parse(args);
        const approvalCallId = dataApprovalCallId(command, invocation);
        await options.permissions.assertCall(run, command.capabilityId, args, approvalCallId);
        const application = await validateDataPluginBinding(requirePlugin(), actor, entry);
        const context = {
          installationId: application.installationId,
          revisionDigest: application.packageDigest
        };
        if (context.installationId !== application.installationId)
          throw new Error('data_plugin_scope_mismatch');
        await withDataApplicationPolicy(
          options.permissions,
          db,
          actor.subjectId,
          command.capabilityId as DataChatTool,
          async () => undefined
        );
        const callScope: DataCallAuthority = {
          runId: run.id,
          callId: command.callId,
          approvalCallId,
          parent: {
            capability: command.capabilityId,
            arguments: args,
            origin: {
              kind: 'executing',
              callId: command.callId,
              attemptId: command.attemptId,
              generation: command.leaseGeneration,
              bindingDigest: invocation.bindingDigest
            }
          }
        };
        if (command.capabilityId === 'data.directory.sync')
          callScope.directory = createDataDirectoryCallCompletion(run.id, callScope.parent, signal);
        try {
          const result = await callAuthority.run(callScope, () =>
            perform(
              { actor, runId: run.id, context, application },
              { tool: command.capabilityId, args },
              signal
            )
          );
          completed = true;
          const output = await requirePlugin().withCommit(actor, application, () =>
            withDataApplicationPolicy(
              options.permissions,
              db,
              actor.subjectId,
              command.capabilityId as DataChatTool,
              async () => {
                if (!callScope.validateResult) throw new Error('data_result_authority_missing');
                await callAuthority.run(callScope, callScope.validateResult);
                if (command.capabilityId === 'data.query') {
                  const who = await validActor(actor);
                  if (!who) throw new Error('data_account_unavailable');
                  await answerLedger.record(who.ownerId, run.id, run.binding!.bindingId, result);
                }
                if (
                  !callScope.sourceEvidence ||
                  !result ||
                  typeof result !== 'object' ||
                  Array.isArray(result)
                )
                  throw new Error('data_result_source_evidence_missing');
                const body = result as Record<string, unknown>;
                return { ...body, dataSourceEvidence: callScope.sourceEvidence(body) };
              }
            )
          );
          return {
            ...receipt,
            outcome: 'succeeded',
            output: JSON.parse(JSON.stringify(output)) as Record<string, unknown>,
            effectReport: { sideEffect, completed: true }
          };
        } finally {
          callScope.directory?.close();
        }
      } catch (error) {
        return {
          ...receipt,
          outcome: signal.aborted ? 'canceled' : 'failed',
          error: {
            code: 'data_call_failed',
            message: [
              error instanceof Error ? error.message : 'Data operation failed',
              ...(command.capabilityId === 'data.query'
                ? [
                    'DataMind 查询未完成，未产生可核验结果。需如实报告失败，不得将自行计算或附件预览作为成功核验。'
                  ]
                : [])
            ].join('。')
          },
          effectReport: {
            sideEffect,
            completed:
              completed ||
              (error instanceof Error &&
                (error as { dataOperationCompleted?: boolean }).dataOperationCompleted === true)
          }
        };
      }
    }
  };
  const validateBinding = async (entry: BoundSessionPlugin, principal: ExecutionPrincipal) => {
    const actor = actorOf(principal);
    if (!(await validActor(actor))) throw new Error('data_account_unavailable');
    await validateDataPluginModule(requirePlugin(), actor, entry);
  };
  const resolveAppSource = async (run: RunRecord, capability: string) => {
    const current = await runs.getRun(run.id);
    const tool = current?.binding?.tools.find((entry) => entry.capability === capability);
    if (
      !current?.binding ||
      !isBindingIntact(current.binding) ||
      !isDeepStrictEqual(current.binding, run.binding) ||
      !isDeepStrictEqual(current.input.principal, current.binding.principal) ||
      !tool?.plugin
    )
      throw new Error('data_model_binding_changed');
    return requirePlugin().resolveInvocation(actorOf(current.binding.principal), tool);
  };
  const resolveSourceOperation = async (run: RunRecord, capability: string) =>
    (await resolveAppSource(run, capability))?.operation ?? null;
  type SourceAccess =
    | { kind: 'run'; snapshot: RunRecord; history?: DataHistorySourceContext }
    | { kind: 'maintenance'; context: DataMaintenanceSourceContext };
  type SourceArguments =
    Parameters<DataModelSourcePorts<RunRecord>['consume']> extends [RunRecord, ...infer Arguments]
      ? Arguments
      : never;
  const sourceConsumer = async (
    access: SourceAccess,
    ...[tool, args, sources, signal, evidence, receipt]: SourceArguments
  ) => {
    const maintenance = access.kind === 'maintenance' ? access.context : undefined;
    const history = access.kind === 'run' ? access.history : undefined;
    const snapshot = access.kind === 'run' ? access.snapshot : undefined;
    if (snapshot && !snapshot.binding) throw new Error('data_model_binding_missing');
    const principal = maintenance?.request.principal ?? snapshot?.binding?.principal;
    if (!principal) throw new Error('data_model_source_scope_unavailable');
    const actor = actorOf(principal);
    const assertSourceScope = () => {
      signal?.throwIfAborted();
      if (maintenance)
        assertSessionMaintenanceEvidenceScope(
          maintenance.sourceScope,
          maintenance.request,
          maintenance.entry
        );
      else if (history && snapshot)
        assertSessionEvidenceSourceScope(history.sourceScope, snapshot, history.entry);
    };
    assertSourceScope();
    const run = snapshot ? await runFor(actor, snapshot.id) : undefined;
    if (run && !isDeepStrictEqual(run.binding, snapshot?.binding))
      throw new Error('data_model_binding_changed');
    const sourceRun = maintenance?.sourceRun ?? history?.sourceRun ?? run;
    if (!sourceRun?.binding) throw new Error('data_model_binding_missing');
    const expectedSource =
      history || maintenance ? structuredClone(dataHistorySourceAuthority(sourceRun)) : undefined;
    const parent: Parameters<CapabilityPermissions['withApplicationCallDependencies']>[1] = {
      capability: receipt.tool,
      arguments: args,
      origin: history
        ? {
            kind: 'historical',
            evidence: receipt,
            source: history.entry,
            sourceScope: history.sourceScope
          }
        : { kind: 'recorded', evidence: receipt }
    };
    const maintenanceParent = maintenance
      ? {
          capability: receipt.tool,
          arguments: args,
          evidence: receipt,
          source: maintenance.entry,
          sourceScope: maintenance.sourceScope
        }
      : undefined;
    const currentRun = () => {
      if (!run) throw new Error('data_model_access_run_required');
      return runFor(actor, run.id);
    };
    const withDependencies = async <T>(task: () => Promise<T>) => {
      assertSourceScope();
      return maintenance && maintenanceParent
        ? options.permissions.withApplicationMaintenanceDependencies(
            maintenance.request,
            maintenanceParent,
            task
          )
        : options.permissions.withApplicationCallDependencies(await currentRun(), parent, task);
    };
    const withResourceDependencies = <T>(task: () => Promise<T>) => {
      assertSourceScope();
      // History and maintenance already enclose the complete consumer below.
      // Keep resource checks in that original interval and its final revalidation.
      return history || maintenance ? task() : withDependencies(task);
    };
    const assertDependency = async (capability: string, arguments_: Record<string, unknown>) => {
      assertSourceScope();
      if (maintenance && maintenanceParent)
        await options.permissions.assertApplicationMaintenanceDependency(
          maintenance.request,
          maintenanceParent,
          capability,
          arguments_
        );
      else
        await options.permissions.assertApplicationDependency(
          await currentRun(),
          parent,
          capability,
          arguments_
        );
    };
    assertSourceScope();
    const application = await (async () => {
      if (sourceRun.binding?.tools.find((bound) => bound.capability === receipt.tool)?.plugin) {
        const resolved = await resolveAppSource(sourceRun, receipt.tool);
        if (!resolved || resolved.operation !== tool)
          throw new Error('data_model_operation_not_bound');
        return resolved.plugin;
      }
      const entry = sourceRun.binding!.pluginComposition?.find((item) =>
        isDataSelection(item.selection)
      );
      if (
        receipt.tool !== tool ||
        !entry ||
        !entry.selection.operations.includes(tool) ||
        !sourceRun.binding!.tools.some((item) => item.capability === tool)
      )
        throw new Error('data_model_operation_not_bound');
      const original = dataPluginContextOf(entry);
      if (!original) throw new Error('data_plugin_binding_required');
      return requirePlugin().resolveHistorical(actor, original);
    })();
    const scope = {
      installationId: application.installationId,
      revisionDigest: application.packageDigest
    };
    const who = await validActor(actor);
    const sessionId = sourceRun.input.sessionContext?.sessionId;
    if (!who || !sessionId) throw new Error('data_model_source_scope_unavailable');
    const controller = signal ?? new AbortController().signal;
    const invocation: DataInvocation = {
      subjectId: who.ownerId,
      operationId: sourceRun.id,
      installationId: scope.installationId,
      releaseDigest: scope.revisionDigest,
      sessionId,
      signal: controller
    };
    const validate = async () => {
      controller.throwIfAborted();
      assertSourceScope();
      if (run) {
        const current = await currentRun();
        if (!isDeepStrictEqual(current.binding, run.binding))
          throw new Error('data_model_binding_changed');
      }
      assertSourceScope();
      if (expectedSource) {
        const original = await runs.getRun(expectedSource.id);
        if (!original || !isDeepStrictEqual(dataHistorySourceAuthority(original), expectedSource))
          throw new Error('data_history_source_changed');
        assertSourceScope();
      }
      await requirePlugin().assert(actor, application);
      if (maintenance && (await validActor(actor))?.ownerId !== invocation.subjectId)
        throw new Error('data_account_unavailable');
      controller.throwIfAborted();
      assertSourceScope();
    };
    const documentActor = {
      tenantId: actor.tenantId,
      userId: actor.subjectId,
      admin: false,
      managementScope: 'own' as const
    };
    const consume = () =>
      requirePlugin().withCommit(actor, application, () =>
        withDataApplicationPolicy(options.permissions, db, actor.subjectId, tool, async () => {
          await validate();
          if (
            evidence &&
            !isDeepStrictEqual(evidence.invocation, {
              subjectId: invocation.subjectId,
              operationId: invocation.operationId,
              installationId: invocation.installationId,
              releaseDigest: invocation.releaseDigest,
              sessionId
            })
          )
            throw new Error('data_model_source_scope_invalid');
          if (evidence?.coverage === 'owner-result') {
            if (!options.skills || !Object.hasOwn(dataMethodSchemas, tool))
              throw new Error('data_skill_owner_unavailable');
            const owner = new PersonalSkillOwner<DataInvocation>(options.skills, async () => {
              await validate();
              const current = await validActor(actor);
              return current && current.ownerId === invocation.subjectId
                ? { subjectId: current.ownerId, tenantId: current.tenantId }
                : null;
            });
            const { dataSourceEvidence: _proof, ...original } = JSON.parse(
              receipt.result.content
            ) as Record<string, unknown>;
            await validateDataMethodResult(
              owner,
              invocation,
              tool as DataMethodTool,
              args,
              original
            );
            await validate();
            return;
          }
          const records: DataSourceEvidence['sources'] =
            evidence?.sources ??
            sources.map((source) => ({
              invocation: {
                subjectId: invocation.subjectId,
                operationId: invocation.operationId,
                installationId: invocation.installationId,
                releaseDigest: invocation.releaseDigest,
                sessionId
              },
              source
            }));
          const originalResult = JSON.parse(receipt.result.content) as Record<string, unknown>;
          const adapters = localDataResources({
            documents: options.documents,
            documentAccess: options.documentAccess,
            attachments: options.attachments,
            artifacts: options.artifacts,
            extractAttachmentText: options.extractAttachmentText,
            ...(options.projectFiles ? { projectFiles: options.projectFiles } : {}),
            actor: documentActor,
            sessionId,
            subjectId: invocation.subjectId,
            invocation,
            signal: controller,
            validate,
            authorizeProject: async (path, operation = 'read') => {
              await validate();
              await assertDependency(
                operation === 'list' ? 'workspace.files.list' : 'workspace.files.read',
                operation === 'list' ? { prefix: path } : { path }
              );
            }
          });
          if (evidence?.coverage === 'directory') {
            const facts = validateDataDirectoryEvidence(evidence, args, originalResult);
            if (!adapters.projectFiles) throw new Error('data_project_files_unavailable');
            const currentInvocation = facts.invocation.collectionId
              ? await resolveDataCollection(db, invocation, facts.invocation.collectionId)
              : invocation;
            const projectFiles = adapters.projectFiles;
            await withResourceDependencies(async () => {
              await consumeDataDirectoryCompletion(
                db,
                projectFiles,
                currentInvocation,
                facts,
                'recorded',
                async () => {
                  for (const record of evidence.sources)
                    await validateRecordedDataSource(
                      db,
                      adapters.resources,
                      currentInvocation,
                      record.source,
                      facts.after
                        ? { buildId: facts.after.buildId, digest: facts.after.buildDigest }
                        : undefined
                    );
                  await validate();
                }
              );
            });
            await validate();
            return;
          }
          for (const record of records) {
            const { collectionId, ...originalScope } = record.invocation;
            if (
              !isDeepStrictEqual(originalScope, {
                subjectId: invocation.subjectId,
                operationId: invocation.operationId,
                installationId: invocation.installationId,
                releaseDigest: invocation.releaseDigest,
                sessionId
              })
            )
              throw new Error('data_model_source_scope_invalid');
            let currentInvocation = invocation;
            if (collectionId) {
              if (args.collectionId !== collectionId)
                throw new Error('data_model_source_scope_invalid');
              currentInvocation = await resolveDataCollection(db, invocation, collectionId);
            }
            // Original resource owners retain current access. No read result or reference grants access.
            const consume = () =>
              validateRecordedDataSource(
                db,
                adapters.resources,
                currentInvocation,
                record.source,
                recordedDataSourceRetention(tool, args, originalResult, record.source)
              );
            if (
              record.source.resource.kind === 'keeco' &&
              record.source.resource.owner === 'project-file'
            ) {
              await withResourceDependencies(consume);
            } else {
              await consume();
            }
          }
          await validate();
        })
      );
    if (history || maintenance) {
      // Retain the original application/version SQL guards and host lifetime
      // throughout dependency selection as well as disclosure. Nested checks
      // can use that exact admission without rediscovering the installation.
      await requirePlugin().withCommit(actor, application, async () => {
        await validate();
        await withDependencies(consume);
        if (maintenance) await validate();
      });
    } else {
      await consume();
    }
  };
  const modelSourcePorts: DataModelSourcePorts<RunRecord> = {
    resolveOperation: resolveSourceOperation,
    readToolEvidence: (runId, callId) => {
      if (!runs.readToolEvidence) throw new Error('data_model_evidence_unavailable');
      return runs.readToolEvidence(runId, callId);
    },
    consume: (snapshot, ...args) => sourceConsumer({ kind: 'run', snapshot }, ...args)
  };
  const authorizeHistorySources = createDataHistorySourceAuthorizer({
    runs,
    resolveOperation: resolveSourceOperation,
    consume: (context, material, signal) =>
      db.withLifecycleCommitGuard(context.sourceScope, async () => {
        // Include the initial binding/owner awaits: their detached continuations
        // must lose SQL access when this original history read finishes.
        const current = await runFor(
          actorOf(context.accessRun.input.principal!),
          context.accessRun.id
        );
        await sourceConsumer(
          { kind: 'run', snapshot: current, history: context },
          material.tool,
          material.args,
          material.sources,
          signal,
          material.evidence,
          material.receipt
        );
      })
  });
  const authorizeMaintenanceSources = createDataMaintenanceSourceAuthorizer({
    runs,
    resolveOperation: resolveSourceOperation,
    consume: (context, material, signal) =>
      db.withLifecycleCommitGuard(context.sourceScope, () =>
        sourceConsumer(
          { kind: 'maintenance', context },
          material.tool,
          material.args,
          material.sources,
          signal,
          material.evidence,
          material.receipt
        )
      )
  });
  const validateModelSources = createNativeDataModelSourceValidator(modelSourcePorts);
  const validateLegacyModelSources = createLocalDataModelSourceValidator({
    ...modelSourcePorts,
    format: 'legacy',
    listCalls: (runId) => runs.listCalls(runId)
  });
  const compose = async (
    principal: ExecutionPrincipal,
    selection: SessionPluginSelection,
    metadataOnly = false
  ) => {
    const entry = await selected(principal, selection, metadataOnly);
    const pin = dataPluginContextOf(entry)!;
    return {
      product: dataProduct,
      composition: [entry],
      tools: dataChatCapabilities
        .filter((c) => selection.operations.includes(c.id))
        .map((capability) => ({
          capability: capability.id,
          capabilityVersion: capability.version,
          operations: [],
          plugin: {
            installationId: pin.installationId,
            installationControlVersion: pin.controlVersion,
            packageKey: pin.packageKey,
            packageVersion: `content:${pin.packageDigest}`,
            packageDigest: pin.packageDigest
          },
          sessionPlugin: selection,
          cordis: {
            sourceNamespace: 'keeco-data',
            packageKey: DATA_PACKAGE_NAME,
            version: entry.version,
            selectionOperations: [...selection.operations]
          },
          ...executorSealFacts([target], capability)
        }))
    };
  };
  const defaultSessionPlugins = async (
    principal: ExecutionPrincipal,
    metadataOnly = false
  ): Promise<SessionPluginSelection[]> => {
    if (principal.subject.kind !== 'user') return [];
    const actor = actorOf(principal);
    if (!options.plugin) return [];
    const application = await options.plugin.context(actor);
    if (!application) return [];
    if (metadataOnly)
      return [
        {
          cordis: { sourceNamespace: 'keeco-data', packageKey: DATA_PACKAGE_NAME },
          operations: Object.keys(dataChatSchemas)
        }
      ];
    await options.plugin.assert(actor, application);
    publish(true);
    const state = await options.permissions.contextsFor(
      actor.subjectId,
      Object.keys(dataChatSchemas),
      'builtin:assistant',
      undefined,
      false
    );
    const operations = dataSessionOperations(state.capabilities);
    return operations.length
      ? [{ cordis: { sourceNamespace: 'keeco-data', packageKey: DATA_PACKAGE_NAME }, operations }]
      : [];
  };
  const catalog = async (
    actor: StandardActor,
    metadataOnly = false
  ): Promise<CordisPluginDocument[]> => {
    if (!(await validActor(actor))) throw new Error('data_account_unavailable');
    const application = await options.plugin?.context(actor);
    if (application && !metadataOnly) await requirePlugin().assert(actor, application);
    const enabled = !!application;
    publish(enabled);
    const selection = {
      cordis: { sourceNamespace: 'keeco-data', packageKey: DATA_PACKAGE_NAME },
      operations: Object.keys(dataChatSchemas)
    };
    return [
      {
        schemaVersion: 'keeco.plugin.display/v4',
        product: dataProduct,
        release: null,
        context: {
          kind: 'public',
          installation: enabled ? 'installed' : 'not-installed',
          health: enabled ? 'available' : 'unavailable',
          admission: enabled ? 'session_available' : 'session_unavailable'
        },
        ...(enabled
          ? {
              sessionExecution: {
                selection,
                version: application!.packageDigest,
                defaultForSession: true
              }
            }
          : {}),
        actions: []
      }
    ];
  };
  const sweep = createDataReaderSweep(db);
  await sweep();
  let sweeping: Promise<void> | undefined;
  const timer = setInterval(() => {
    sweeping ??= sweep()
      .catch((error) => app.log.warn(error, 'data plugin recovery failed'))
      .finally(() => {
        sweeping = undefined;
      });
  }, 3000);
  timer.unref();
  app.addHook('onClose', async () => {
    clearInterval(timer);
    await sweeping;
  });
  return {
    onDispose(callback: () => void) {
      if (closed) {
        callback();
        return () => {};
      }
      disposeListeners.add(callback);
      return () => {
        disposeListeners.delete(callback);
      };
    },
    assertLive() {
      if (closed) throw new Error('data_host_unavailable');
    },
    executingDirectoryCompletion(
      run: RunRecord,
      capability: string,
      args: Record<string, unknown>,
      origin: Extract<
        Parameters<CapabilityPermissions['assertApplicationDependency']>[1]['origin'],
        { kind: 'executing' }
      >
    ) {
      if (closed) throw new Error('data_plugin_unavailable');
      const current = callAuthority.getStore();
      if (!current?.directory || capability !== 'data.directory.sync') return null;
      if (
        run.leaseGeneration !== origin.generation ||
        run.binding?.closureDigest !== origin.bindingDigest
      )
        throw new Error('data_directory_call_invalid');
      return current.directory.peek(run.id, capability, args, origin);
    },
    async probe() {
      if (
        closed ||
        target.id !== 'keeco-data-chat' ||
        target.kind !== 'local-trusted' ||
        !target.trusted ||
        dataChatCapabilities.some((capability) => !target.canExecute(capability.id))
      )
        throw new Error('data_host_unavailable');
      await db.query(`SELECT id FROM data_generations
        UNION ALL SELECT owner_id FROM data_settings
        UNION ALL SELECT owner_id FROM data_publication_heads
        UNION ALL SELECT owner_id FROM data_publications
        UNION ALL SELECT owner_id FROM data_publication_builds
        UNION ALL SELECT owner_id FROM data_publication_readers
        UNION ALL SELECT owner_id FROM data_publication_exports
        UNION ALL SELECT owner_id FROM data_chunk_vectors
        UNION ALL SELECT owner_id FROM data_collections
        UNION ALL SELECT owner_id FROM data_directories LIMIT 0`);
      if (closed) throw new Error('data_host_unavailable');
      return { version: '0.1.0', abi: 'keeco-data-local-v1', incarnation };
    },
    target,
    compose,
    validateBinding,
    validateModelSources,
    validateLegacyModelSources,
    authorizeHistorySources,
    authorizeMaintenanceSources,
    catalog,
    defaultSessionPlugins,
    registration: (
      entry: import('@keeco/agent-runtime').BoundSessionPlugin,
      binding: import('@keeco/agent-runtime').ExecutionBinding
    ) =>
      dataChatRegistration(entry, async () => {
        const who = await validActor(actorOf(binding.principal));
        if (!who) throw new Error('data_account_unavailable');
        return answerLedger.references(who.ownerId, binding.bindingId);
      }),
    sweep
  };
}

declare module '@keeco/cordis' {
  interface Context {
    dataPluginHost: import('@keeco/plugins/data').DataPluginHost & {
      service: Awaited<ReturnType<typeof mountLocalDataChat>>;
    };
  }
}
