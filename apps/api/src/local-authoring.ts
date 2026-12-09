import { assetLocalization, keecoCreationPlugin } from '@keeco/contracts';
import { createLocalAuthoringBrowser } from './local-authoring-browser.js';
import {
  createLocalAuthoringComputer,
  type AuthoringComputerDriver
} from './local-authoring-computer.js';
import { join } from 'node:path';
import { toolUserArguments, type ExecutionPrincipal } from '@keeco/agent-runtime';
import { newEntityId } from '@keeco/ids';
import type { FastifyInstance } from 'fastify';
import type { SqliteDatabase } from '@keeco/storage';
import type { ArtifactService } from '@keeco/artifacts';
import type { ModelCatalogStore } from '@keeco/model-gateway';
import {
  SqlModelPublicationRevisionStore,
  PersonalLocalModelAccessPolicy,
  resolveAuthorizedModelById,
  resolveDefaultModelIdentifier
} from '@keeco/model-gateway';
import type { SessionStore } from '@keeco/plugins/sessions';
import {
  createCreatorRegistryPlugin,
  CreatorRegistry,
  CreatorError,
  type CreatorPin,
  SqlCreatorStore
} from '@keeco/creator-runtime';
import {
  createOptimizationRegistryPlugin,
  OptimizationRegistry,
  OptimizationError,
  SqlOptimizationStore
} from '@keeco/optimization-runtime';
import { createAgentOptimizerPlugin, agentOptimizerContribution } from '@keeco/agent-optimizer';
import { createSkillOptimizerPlugin, skillOptimizerContribution } from '@keeco/skill-optimizer';
import {
  createAgentCreatorPlugin,
  agentCreatorContribution,
  creatorAgentSpec
} from '@keeco/agent-creator';
import { createSkillCreatorPlugin, skillCreatorContribution } from '@keeco/skill-creator';
import {
  ownKeeCoCreationTools,
  createCreatorNativeTools,
  creatorSessionOwnedTools,
  createOptimizationNativeTools
} from '@keeco/plugins/authoring';
import {
  createAuthoringCodingExecution,
  combineAuthoringExecutions,
  type AuthoringExecutionPort,
  CreatorCodeArchive,
  OptimizationCodeArchive,
  createPersonalCreatorServices,
  createPersonalOptimizationServices,
  combineDevelopmentServices,
  type createGovernedAdHocModelCall,
  SqlCreatorTestLedger
} from '@keeco/execution-plane';
import type { openLocalAgents } from './local-agents.js';
import type { openLocalSkills } from './local-skills.js';
import { SqlSkillPublicationStore, type AkoService, type SqlAkoStore } from '@keeco/plugins/skills';
import { workflowAuthoringTools } from '@keeco/plugins/workflows';
import type {
  Composition,
  PluginRegistration,
  RuntimePluginControls
} from '@keeco/plugins/composition';
import { sessionCapabilityModule } from '@keeco/plugin-metadata';
import { retainedAuthoringMounts } from './local-authoring-mounts.js';
import { registerKeeCoCreationRoutes } from './keeco-creation.js';
import { keecoCreationPublisher } from './keeco-creation-publisher.js';
import { creationGuidance } from './keeco-creation-materials.js';
import {
  creationOutputParameters,
  parseCreationOutput,
  creationAgentDraftSchema,
  materializeCreationAgent,
  materializeCreationSkill,
  materializeCreationWorkflow
} from './keeco-creation-generation.js';
import { z } from 'zod';
import {
  compactWorkflowExample,
  creationPluginExample,
  creationWorkflowExample
} from './keeco-creation-templates.js';
import { workflowEditingCatalog } from '@keeco/plugins/agents';
import { isConnectedModel, type LocalConnectedModels } from './local-connected-models.js';
import type { ProductDomains } from './shared-domains.js';
import {
  applyCreatorSchema,
  applyModelPublicationRevisionSchema,
  applyOptimizationSchema,
  applySkillPublicationSchema
} from '@keeco/local-schema';
import { sqliteEngine } from '@keeco/storage/driver';

export async function openLocalAuthoring(options: {
  product: Pick<ProductDomains, 'sessionCreator' | 'sessionOptimization'>;
  composition: Composition;
  controls: RuntimePluginControls;
  publishCreationTools(tools: ReturnType<typeof ownKeeCoCreationTools>): void;
  app: FastifyInstance;
  db: SqliteDatabase;
  artifacts: ArtifactService;
  root: string;
  execution?: AuthoringExecutionPort;
  plugins?: AuthoringExecutionPort;
  sandbox?: import('@keeco/agent-runtime/graph').SandboxedGraphRuntime;
  resolvePluginExecution?: Parameters<
    typeof createPersonalCreatorServices
  >[0]['resolvePluginExecution'];
  sandboxImage?: string;
  computerDriver?: AuthoringComputerDriver;
  ownerId?: (actor: { tenantId: string; userId: string }) => Promise<string>;
  catalog: ModelCatalogStore;
  sessions: SessionStore;
  skills: Awaited<ReturnType<typeof openLocalSkills>>;
  agents: Awaited<ReturnType<typeof openLocalAgents>>;
  actor(): Promise<{ tenantId: string; userId: string } | null>;
  creationProofActive?: Parameters<typeof createPersonalCreatorServices>[0]['creationProofActive'];
  creation?: Parameters<typeof createCreatorNativeTools>[0]['creation'];
  modelCall: ReturnType<typeof createGovernedAdHocModelCall>;
  ako: { store: SqlAkoStore; service: AkoService };
  creationWorkspace?: {
    workspaceId: string;
    connectedModels: Pick<LocalConnectedModels, 'completeText'>;
    plugins(): import('@keeco/plugin-platform').StandardPluginService;
  };
  additionalTestModels?: Parameters<
    typeof createPersonalCreatorServices
  >[0]['additionalTestModels'];
}) {
  const { app, db } = options;
  let creationTools: ReturnType<typeof ownKeeCoCreationTools> = [];
  const creationAvailable = () =>
    options.composition
      .snapshot()
      .some((row) => row.id === keecoCreationPlugin.entryId && row.active);
  if (options.creationWorkspace) {
    const { connectedModels, ...workspace } = options.creationWorkspace;
    const publisher = keecoCreationPublisher({
      skills: options.skills.service,
      agents: options.agents,
      artifacts: options.artifacts,
      ...workspace
    });
    const policy = new PersonalLocalModelAccessPolicy(options.catalog, async (principal) => [
      principal
    ]);
    const ownsSession = async (actor: { tenantId: string; userId: string }, sessionId: string) => {
      const current = await options.actor();
      if (current?.tenantId !== actor.tenantId || current.userId !== actor.userId) return false;
      const session = await options.sessions.getSession(actor, sessionId);
      return (
        session?.ownerType === 'human' &&
        session.ownerId === actor.userId &&
        session.lifecycle === 'open'
      );
    };
    const creationService = await registerKeeCoCreationRoutes({
      app,
      db,
      publisher,
      actor: async (request) => {
        const actor = request.localActor;
        const current = await options.actor();
        return actor && current?.tenantId === actor.tenantId && current.userId === actor.userId
          ? actor
          : null;
      },
      available: creationAvailable,
      ownsSession,
      generate: async ({
        actor,
        sessionId,
        kind,
        targetKind,
        mode,
        brief,
        files,
        requestId,
        diagnostic,
        memberTarget,
        signal,
        onUsage
      }) => {
        const guidance = creationGuidance({ kind: targetKind, packageKind: kind, mode });
        const identifier =
          (await resolveDefaultModelIdentifier(options.catalog, policy, actor)) ??
          (!(await options.catalog.getCatalogDefault(actor.tenantId))
            ? await options.additionalTestModels?.defaultIdentifier({ ...actor, sessionId })
            : null);
        if (!identifier) throw Error('请先在能力中心配置可用的默认模型。');
        const binding = isConnectedModel(identifier)
          ? null
          : await resolveAuthorizedModelById(options.catalog, policy, actor, identifier);
        // Connection models can generate text, but Agent releases require a local model revision.
        if (!binding && targetKind === 'Agent' && mode === 'create')
          throw Error('创建智能体需要可固定版本的本地模型。请在能力中心添加模型并设为默认后重试。');
        const compactAgent = kind === 'Agent' && mode === 'create' && !memberTarget;
        const compactSkill = kind === 'Skill' && mode === 'create';
        const compactWorkflow =
          kind === 'Workflow' &&
          mode === 'create' &&
          !/自定义图|循环|并行|以事件触发|定时触发|Webhook|子工作流|\b(?:SubWorkflow|ModelCall|Loop|Parallel)\b/iu.test(
            brief
          );
        let agentModel: { id: string; catalogId: string; revisionDigest: string } | undefined;
        const example: { agent?: unknown; workflow?: unknown; plugin?: unknown } = {};
        const templateKind = mode === 'create' ? targetKind : undefined;
        const bundledAgent =
          kind === 'Plugin' && mode === 'create' && /智能体|\bagents?\b/iu.test(brief);
        const bundledWorkflow =
          kind === 'Plugin' && mode === 'create' && /工作流|\bworkflow/iu.test(brief);
        if (binding && (templateKind === 'Agent' || bundledAgent)) {
          const pin = await options.agents.models.capture(actor, binding.model.id);
          agentModel = {
            id: pin.modelId,
            catalogId: pin.catalogId,
            revisionDigest: pin.revisionDigest
          };
          const graphTemplate = creatorAgentSpec({
            key: 'my-agent',
            content: {
              name: '我的智能体',
              description: '',
              instruction: '根据用户输入执行已声明的任务。',
              existingSkillIds: [],
              pluginSelections: [],
              sandbox: false
            },
            resources: {
              model: {
                id: pin.modelId,
                catalogId: pin.catalogId,
                revisionDigest: pin.revisionDigest
              },
              skills: [],
              plugins: []
            },
            newSkills: [],
            output: 'text'
          });
          example.agent = compactAgent
            ? {
                preferredOutput: z.toJSONSchema(creationAgentDraftSchema),
                ...(/自定义图|执行图|\bgraph\b/iu.test(brief) ? { graphTemplate } : {})
              }
            : graphTemplate;
        }
        if (compactWorkflow) example.workflow = compactWorkflowExample();
        else if (templateKind === 'Workflow' || bundledWorkflow)
          example.workflow = {
            nodeKinds: workflowEditingCatalog().nodeKinds,
            example: creationWorkflowExample()
          };
        if (kind === 'Plugin' && mode === 'create') example.plugin = creationPluginExample();
        const instructions = compactSkill
          ? [
              '只返回一个 JSON 对象 {"skill":{"key":"小写英文短名","name":"名称","description":"适用场景","instruction":"技能正文"}}。四个值都是字符串，Markdown 的换行和引号按 JSON 转义。宿主生成清单和 frontmatter。',
              guidance.instructions[0]!
            ]
          : compactWorkflow
            ? [
                '返回一个与 example.workflow 同形状的 JSON 对象。构建手动、确定性的文本处理和顺序分支。宿主生成 workflow.json、清单及原生执行图。',
                'input/output 各用 string、integer、number、boolean 或字段到类型的对象。steps 可省略，支持 trim、upper、lower。$ref 是 input、input.字段或已定义的步骤名。branches 按数组顺序只命中第一个，when.ref 不带 $，op 支持 eq、ne、lt、lte、gt、gte；otherwise 用于未命中。所有 result（包括 otherwise）都要符合 output。只有不同逻辑需要不同节点，不要修改或凭空加业务字段。',
                '保留 brief 的优先级和不允许的副作用。不要照搬示例业务。超出简写能力时按 KeeCo 原生图返回完整 files，定义正文必须是 JSON 而非 YAML。diagnostic 非空时修复指出的问题。'
              ]
            : [
                compactAgent
                  ? '返回 {"agent":{"key":"英文小写短名","name":"名称","description":"用途","instruction":"完整业务指令和示例"}}。宿主使用已授权模型组装图，并原样返回智能体文本。用户要求 JSON 时，在指令中列出所需字段、类型、枚举和缺失值，要求输出可解析的 JSON。自定义图才按提供的 graphTemplate 返回完整 files。模型与授权引用由宿主提供。'
                  : '你是 KeeCo-Creation 的候选产物生成器。仅返回 JSON 对象 {"files":[{"path":"keeco.yaml","text":"…"}]}，包含完整可编辑文本文件。不得发起工具调用、声明测试通过、安装或发布。',
                '保留 brief 的业务范围及原话所表达的限制。例子只用于验证规则，不能据此增加默认人名、期限、分类、字段或副作用。只分析实现所需的决策，输出一份精简候选。',
                '完整文件模式的 keeco.yaml 使用 keeco.dev/v1alpha1，kind 与请求一致，metadata 声明 DNS name、version、title。独立资源仅包含清单和 spec.path 指向的定义；Agent/Workflow 定义必须是 JSON 正文，metadata.name 与清单标题一致。',
                ...(kind === 'Plugin'
                  ? [
                      '原生模块由 package.json 提供真实入口，用 spec.patches.insert 和 spec.operations 声明模块、输入输出、副作用和权限。存在成员时用多文档 keeco.yaml、spec.contains 声明归属、spec.uses 声明实际引用；纯代码插件无需成员。'
                    ]
                  : []),
                '如果收到 diagnostic，修复校验错误并返回完整替代候选。',
                ...(mode === 'optimize'
                  ? [
                      '保留根资源名、包名、现有行为与授权引用，只修改需求范围内的文件。版本未改时由宿主递增，不需要专门修改 keeco.yaml。',
                      '局部改进优先返回 {"edits":[{"path":"已有文件路径","find":"唯一且完全匹配的原文片段","replace":"新片段"}]}。宿主按顺序应用，保留其他原文。find 是字面片段，缩进换行都必须匹配。不重复未修改文件。新增、删除文件或重构全包时可以返回完整 files。'
                    ]
                  : []),
                ...(memberTarget
                  ? [
                      'memberTarget 限定本次操作。返回完整根插件包，保留根标识和其他成员及文件。除必须更新的根版本外，不修改共享发布配置、权限和依赖声明。',
                      'create 仅在 parentKey 下添加一个指定 kind 的直接成员及其确实需要的子成员。保留已有成员，仅补该父级的 contains 和必要的 uses。optimize 只更新 memberKey 的定义和专属文件，保持成员身份及包内归属。',
                      '新成员文件放在其声明的 spec.path 或专属目录。约定目录为 plugins、agents、workflows 或 skills 下的成员名称，非默认命名空间放在名称前。共享文件需要用户选择改进整包。'
                    ]
                  : []),
                ...guidance.instructions
              ];
        const prompt = JSON.stringify({
          skill: guidance.key,
          kind,
          brief,
          ...(files.length ? { files } : {}),
          ...(Object.keys(example).length ? { example } : {}),
          diagnostic,
          memberTarget
        });
        const beforeDispatch = async () => {
          signal?.throwIfAborted();
          const current = await options.actor();
          if (
            current?.tenantId !== actor.tenantId ||
            current.userId !== actor.userId ||
            !(await ownsSession(actor, sessionId)) ||
            !creationAvailable()
          )
            throw Error('当前会话已不可创作。');
        };
        let result: string | null | undefined;
        if (binding) {
          const response = await options.modelCall({
            tenantId: actor.tenantId,
            userId: actor.userId,
            modelIdentifier: binding.model.id,
            ingressProtocol: binding.route.protocol,
            generate: {
              instructions,
              transcript: [{ role: 'user', content: prompt }],
              tools: [],
              auditRequestId: `keeco-creation:${guidance.key}:${sessionId}:${requestId}`,
              // The gateway assembles the final response while stream chunks keep its idle timer alive.
              stream: true,
              ...(signal ? { signal } : {}),
              ...creationOutputParameters(binding.route.protocol),
              beforeDispatch
            }
          });
          onUsage({ modelId: binding.model.id, ...response.usage });
          result = response.content;
        } else {
          result = await connectedModels.completeText(actor, identifier, {
            instruction: instructions.join('\n'),
            prompt,
            signal: signal
              ? AbortSignal.any([signal, AbortSignal.timeout(180_000)])
              : AbortSignal.timeout(180_000),
            beforeDispatch
          });
          onUsage({ modelId: identifier });
        }
        if (compactSkill) return materializeCreationSkill(result);
        if (compactWorkflow) return materializeCreationWorkflow(result);
        return compactAgent && agentModel
          ? materializeCreationAgent(result, agentModel)
          : parseCreationOutput(result, files);
      }
    });
    const registration = {
      name: keecoCreationPlugin.packageName,
      projection: {
        key: keecoCreationPlugin.uiKey,
        version: keecoCreationPlugin.version,
        uiService: 'keecoCreation',
        management: {
          name: 'KeeCo 创作',
          consequence: '停用后，会话暂停使用创作工具。重新启用后可以继续审阅已有候选。',
          href: '/market/plugins?plugin=' + encodeURIComponent(keecoCreationPlugin.packageName)
        }
      },
      plugin: {
        name: keecoCreationPlugin.entryId,
        session: sessionCapabilityModule(
          'keeco-creation-session',
          [
            'creation.catalog',
            'creation.read',
            'creation.import',
            'creation.generate',
            'creation.edit'
          ],
          ['creation.catalog']
        ),
        apply(ctx) {
          ctx.provide('keecoCreation', { available: true });
          const tools = ownKeeCoCreationTools(ctx, {
            service: creationService,
            async actor(run) {
              const principal = run.input.principal;
              const sessionId = run.input.sessionContext?.sessionId;
              const current = await options.actor();
              if (
                !principal ||
                principal.subject.kind !== 'user' ||
                !sessionId ||
                principal.tenantId !== run.tenantId ||
                current?.tenantId !== run.tenantId ||
                current.userId !== principal.subject.id ||
                !(await ownsSession(current, sessionId))
              )
                throw new CreatorError('creator_unauthorized');
              return {
                ...current,
                ownerId: (await options.ownerId?.(current)) ?? current.userId,
                sessionId
              };
            }
          });
          creationTools = tools;
          ctx.effect(() => () => {
            creationTools = [];
            options.publishCreationTools([]);
          });
          options.publishCreationTools(tools);
        }
      }
    } satisfies PluginRegistration;
    await options.composition.mount(
      options.controls.registration(keecoCreationPlugin.uiKey, registration)
    );
  }
  // Runtime code is a host cache, not a user's uploaded material or a second human account.
  await db.migrate('authoring-code-owner', 1, [
    {
      sql: 'CREATE TABLE authoring_code_owner(singleton INTEGER PRIMARY KEY CHECK(singleton=1),id TEXT NOT NULL UNIQUE)'
    }
  ]);
  const codeOwner = await db.coordinate('authoring-code-owner', async () => {
    await db.query(
      'INSERT INTO authoring_code_owner VALUES(1,?) ON CONFLICT(singleton) DO NOTHING',
      [newEntityId()]
    );
    return String(
      (await db.query('SELECT id FROM authoring_code_owner WHERE singleton=1')).rows[0]!.id
    );
  });
  const codeArtifacts = {
    open: options.artifacts.open.bind(options.artifacts),
    findLiveByDigest: async (tenantId: string, digest: string) => {
      const record = await options.artifacts.findLiveByDigest(tenantId, digest);
      return record?.createdBy === codeOwner ? record : null;
    },
    put: (input: Parameters<ArtifactService['put']>[0]) =>
      options.artifacts.put({
        ...input,
        createdBy: codeOwner,
        ...(input.idempotencyKey
          ? { idempotencyKey: `host-code:${codeOwner}:${input.idempotencyKey}` }
          : {})
      })
  };
  const registry = new CreatorRegistry();
  const optimizers = new OptimizationRegistry();
  const creators = retainedAuthoringMounts(registry);
  const strategies = retainedAuthoringMounts(optimizers);
  await options.composition.mountAll([
    {
      name: '@keeco/creator-runtime',
      plugin: createCreatorRegistryPlugin(registry, creators.mount)
    },
    {
      name: '@keeco/optimization-runtime',
      plugin: createOptimizationRegistryPlugin(optimizers, strategies.mount)
    },
    { name: '@keeco/skill-creator', plugin: createSkillCreatorPlugin() },
    { name: '@keeco/agent-creator', plugin: createAgentCreatorPlugin() },
    { name: '@keeco/skill-optimizer', plugin: createSkillOptimizerPlugin() },
    { name: '@keeco/agent-optimizer', plugin: createAgentOptimizerPlugin() }
  ]);
  let closed = false;
  const recoveries = new Set<Promise<unknown>>();
  const recovering = async <T>(task: () => Promise<T>): Promise<T> => {
    if (closed) throw new CreatorError('creator_code_binding_required');
    const pending = task();
    recoveries.add(pending);
    try {
      return await pending;
    } finally {
      recoveries.delete(pending);
    }
  };
  app.addHook('onClose', async () => {
    closed = true;
    await Promise.allSettled([...archives.values(), ...recoveries]);
  });
  const archives = new Map<
    string,
    Promise<{ creator: CreatorCodeArchive; optimization: OptimizationCodeArchive }>
  >();
  const archiveFor = (actor: { tenantId: string; userId: string }) => {
    if (closed) throw new CreatorError('creator_code_binding_required');
    const key = JSON.stringify([actor.tenantId, actor.userId]);
    let pending = archives.get(key);
    if (!pending) {
      pending = db.coordinate(`creator-code:${key}`, async () => {
        const archive = new CreatorCodeArchive({
          artifacts: codeArtifacts,
          tenantId: actor.tenantId,
          createdBy: codeOwner,
          directory: join(options.root, 'creator-code')
        });
        const skill = await archive.retain(skillCreatorContribution());
        const agent = await archive.retain(agentCreatorContribution());
        const optimizer = new OptimizationCodeArchive({
          artifacts: codeArtifacts,
          tenantId: actor.tenantId,
          createdBy: codeOwner,
          directory: join(options.root, 'optimization-code')
        });
        const skillOptimizer = await optimizer.retain(skillOptimizerContribution());
        const agentOptimizer = await optimizer.retain(agentOptimizerContribution());
        creators.retain(skill);
        creators.retain(agent);
        strategies.retain(skillOptimizer);
        strategies.retain(agentOptimizer);
        return { creator: archive, optimization: optimizer };
      });
      archives.set(key, pending);
      void pending.catch(() => {
        if (archives.get(key) === pending) archives.delete(key);
      });
    }
    return pending;
  };
  const canAuthor = async (actor: { tenantId: string; userId: string }) => {
    const current = await options.actor();
    if (current?.tenantId !== actor.tenantId || current.userId !== actor.userId) return false;
    await archiveFor(actor);
    return true;
  };
  // The API host retains the builtin creator/optimizer code under its startup
  // lock. The personal host can only start retention once the owner exists.
  // Preparing a cold archive builds its deployment closure, stages the install
  // and imports the pinned code, so warm it outside the message delivery path.
  //
  // A creator command or a session with an existing job can join the same
  // verified archive load if the warmup is still running. Ordinary messages
  // with no authoring state can proceed while the archives are warming.
  const warmup = setInterval(() => {
    void options
      .actor()
      .then((actor) => (actor ? archiveFor(actor) : null))
      .then((pending) => {
        if (pending) clearInterval(warmup);
      })
      .catch(() => {
        /* retry on the next tick; authoring requests also retry a failed retain */
      });
  }, 2000);
  warmup.unref();
  app.addHook('onClose', () => clearInterval(warmup));
  await applyCreatorSchema(db);
  await applyModelPublicationRevisionSchema(db);
  await applySkillPublicationSchema(db);
  await applyOptimizationSchema(db);
  const engine = sqliteEngine(db);
  const jobs = new SqlCreatorStore(engine);
  const tests = new SqlCreatorTestLedger(engine);
  const models = new SqlModelPublicationRevisionStore(engine);
  const publications = new SqlSkillPublicationStore(engine);
  const authorizeExecution: AuthoringExecutionPort['validate'] = async (actor) => {
    if (!(await canAuthor(actor))) throw new CreatorError('creator_unauthorized');
    const session = await options.sessions.getSession(actor, actor.sessionId);
    if (
      !session ||
      session.ownerType !== 'human' ||
      session.ownerId !== actor.userId ||
      session.lifecycle !== 'open'
    )
      throw new CreatorError('creator_not_found');
  };
  const coding = createAuthoringCodingExecution({
    ...(options.sandboxImage ? { image: options.sandboxImage } : {}),
    authorize: authorizeExecution
  });
  const execution =
    options.execution ??
    combineAuthoringExecutions([
      coding,
      ...(options.plugins ? [options.plugins] : []),
      ...(options.ownerId
        ? [
            createLocalAuthoringBrowser({
              authorize: authorizeExecution,
              subjectId: options.ownerId
            }),
            createLocalAuthoringComputer({
              authorize: authorizeExecution,
              subjectId: options.ownerId,
              ...(options.computerDriver ? { driver: options.computerDriver } : {})
            })
          ]
        : [])
    ]);
  app.get('/api/v1/sessions/:sessionId/authoring-tool-approvals', async (request, reply) => {
    const actor = request.localActor;
    const { sessionId } = request.params as { sessionId: string };
    if (!actor || !(await canAuthor(actor)))
      return reply.code(401).send({ error: { code: 'authentication_required' } });
    try {
      await authorizeExecution({ ...actor, sessionId }, { tools: [], maxToolCalls: 1 });
    } catch (error) {
      if (error instanceof CreatorError && error.code === 'creator_not_found')
        return reply.code(404).send({ error: { code: 'creator_not_found' } });
      throw error;
    }
    const rows = await db.query(
      `SELECT r.id AS run_id, c.id AS call_id, c.capability_id, c.input, c.approval
      FROM agent_runs r JOIN agent_calls c ON c.run_id=r.id
      WHERE r.tenant_id=? AND json_extract(r.input,'$.principal.subject.id')=?
      AND json_extract(r.driver_state,'$.version')='authoring-tools/v1'
      AND json_extract(r.driver_state,'$.ownerSessionId')=? AND r.status='running'
      AND c.status='intended' AND json_extract(c.approval,'$.status')='pending'`,
      [actor.tenantId, actor.userId, sessionId]
    );
    return {
      approvals: rows.rows.map((row) => ({
        runId: String(row.run_id),
        callId: String(row.call_id),
        capability: String(row.capability_id),
        arguments: toolUserArguments(JSON.parse(String(row.input))),
        requestDigest: JSON.parse(String(row.approval)).requestDigest as string
      }))
    };
  });
  const host = createPersonalCreatorServices({
    ...(options.creationProofActive ? { creationProofActive: options.creationProofActive } : {}),
    execution,
    ...(options.sandbox
      ? {
          sandbox: () => ({
            id: options.sandbox!.target.id,
            osIsolation: options.sandbox!.available,
            capabilityIds: []
          }),
          graphDriver: (
            plan: import('@keeco/agent-runtime/graph').GraphPlan,
            signal: AbortSignal
          ) => options.sandbox!.driver(plan, signal)
        }
      : {}),
    ...(options.resolvePluginExecution
      ? { resolvePluginExecution: options.resolvePluginExecution }
      : {}),
    registry,
    optimizers,
    models: options.catalog,
    modelPolicy: new PersonalLocalModelAccessPolicy(options.catalog, async (p) => [p]),
    modelCall: options.modelCall,
    ...(options.additionalTestModels ? { additionalTestModels: options.additionalTestModels } : {}),
    skills: options.skills.service,
    code: {
      async load(pin: CreatorPin) {
        return recovering(async () => {
          const actor = await options.actor();
          if (!actor || !pin.code || pin.code.artifacts.some((a) => a.tenantId !== actor.tenantId))
            throw new CreatorError('creator_code_binding_required');
          return (await archiveFor(actor)).creator.load(pin);
        });
      }
    },
    storage: {
      sessions: options.sessions,
      agents: options.agents.store,
      models,
      skills: publications,
      jobs,
      tests,
      canAuthor,
      selectedModel: async (tenantId, runId) => {
        const row = (
          await db.query('SELECT binding FROM agent_runs WHERE id=? AND tenant_id=?', [
            runId,
            tenantId
          ])
        ).rows[0];
        return row?.binding ? JSON.parse(String(row.binding)).model : undefined;
      },
      hasQuestions: async (actor) =>
        (
          await db.query(
            "SELECT 1 FROM session_questions WHERE tenant_id=? AND session_id=? AND status='asked' LIMIT 1",
            [actor.tenantId, actor.sessionId]
          )
        ).rows.length > 0,
      pendingApproval: async (tenantId, sessionId) =>
        (
          await db.query(
            `SELECT 1 FROM agent_runs r WHERE r.tenant_id=? AND r.session_id=? AND (
        EXISTS(SELECT 1 FROM agent_calls c WHERE c.run_id=r.id AND json_extract(c.approval,'$.status')='pending')
        OR EXISTS(SELECT 1 FROM agent_run_tool_approvals a WHERE a.run_id=r.id AND a.status='pending')) LIMIT 1`,
            [tenantId, sessionId]
          )
        ).rows.length > 0
    }
  });
  optimizers.setRecovery((pin) =>
    recovering(async () => {
      const actor = await options.actor();
      if (!actor || !pin.code || pin.code.artifacts.some((a) => a.tenantId !== actor.tenantId))
        throw new OptimizationError('optimization_code_binding_required');
      return (await (await archiveFor(actor)).optimization.load(pin)).contribution;
    })
  );
  const ako = options.ako.store;
  const optimization = createPersonalOptimizationServices({
    execution,
    ...(options.sandbox
      ? {
          sandbox: () => ({
            id: options.sandbox!.target.id,
            osIsolation: options.sandbox!.available,
            capabilityIds: []
          }),
          graphDriver: (
            plan: import('@keeco/agent-runtime/graph').GraphPlan,
            signal: AbortSignal
          ) => options.sandbox!.driver(plan, signal)
        }
      : {}),
    ...(options.resolvePluginExecution
      ? { resolvePluginExecution: options.resolvePluginExecution }
      : {}),
    registry: optimizers,
    models: options.catalog,
    modelPolicy: new PersonalLocalModelAccessPolicy(options.catalog, async (p) => [p]),
    modelCall: options.modelCall,
    skills: options.skills.service,
    ako: options.ako.service,
    storage: {
      sessions: options.sessions,
      agents: options.agents.store,
      models,
      skills: publications,
      jobs: new SqlOptimizationStore(engine),
      ako,
      canAuthor,
      selectedModel: async (tenantId, runId) => {
        const row = (
          await db.query('SELECT binding FROM agent_runs WHERE id=? AND tenant_id=?', [
            runId,
            tenantId
          ])
        ).rows[0];
        return row?.binding ? JSON.parse(String(row.binding)).model : undefined;
      },
      suites: (actor) => ako.listSuites(actor.tenantId, actor.userId),
      recoverUsage: async (actor, operationId) => {
        const row = (
          await db.query(
            `SELECT json_extract(record,'$.totalTokens') AS tokens FROM data_model_traces
          WHERE request_id=? AND json_extract(record,'$.tenantId')=? AND json_extract(record,'$.userId')=?
          AND json_extract(record,'$.completedAt') IS NOT NULL AND json_extract(record,'$.promptTokens')>0
          AND json_extract(record,'$.completionTokens')>0 AND json_extract(record,'$.totalTokens') >= json_extract(record,'$.promptTokens')+json_extract(record,'$.completionTokens')`,
            [operationId, actor.tenantId, actor.userId]
          )
        ).rows[0];
        return row ? Number(row.tokens) : undefined;
      }
    }
  });
  options.product.sessionCreator({
    registry,
    service: host.service,
    authorizeCommands: host.authorizeActor,
    hasOtherInteraction: host.hasOtherInteraction,
    additionalCommands: () =>
      optimizers.list().map((s) => ({
        id: s.command,
        command: `/${s.command}`,
        ...assetLocalization({
          name: s.command,
          description: s.description,
          i18n: {
            defaultLocale: 'zh-CN',
            translations: {
              'zh-CN': { name: s.title, description: s.description },
              en: { name: s.titleEn ?? s.command }
            }
          }
        })
      }))
  });
  options.product.sessionOptimization({
    host: optimization,
    hasOtherInteraction: host.hasOtherInteraction
  });
  const workflowTools = workflowAuthoringTools({
    workflows: options.agents.workflows,
    canAccess: (who, workflow) => workflow.createdBy === who.actor,
    actor: async (run) => {
      const principal = run.input.principal;
      const sessionId = run.input.sessionContext?.sessionId;
      if (
        !principal ||
        principal.subject.kind !== 'user' ||
        !sessionId ||
        principal.tenantId !== run.tenantId
      )
        throw new CreatorError('creator_unauthorized');
      await authorizeExecution(
        { tenantId: run.tenantId, userId: principal.subject.id, sessionId },
        { tools: [], maxToolCalls: 1 }
      );
      const members = await options.sessions.listMemberships({ tenantId: run.tenantId }, sessionId);
      if (
        members.some(
          (member) =>
            member.status === 'active' &&
            member.principalType === 'human' &&
            member.principalId !== principal.subject.id
        )
      )
        throw new CreatorError('creator_unauthorized');
      return { tenantId: run.tenantId, actor: principal.subject.id };
    }
  });
  const development = combineDevelopmentServices(host, optimization);
  return {
    ...host,
    ...development,
    ...(options.creationWorkspace
      ? { commands: { ...development.commands, resolve: async () => null } }
      : {}),
    async contextNotices(principal: ExecutionPrincipal, sessionId: string) {
      if (principal.subject.kind !== 'user') return [];
      // An ordinary chat has no authoring context. Check existence before opening
      // the verified code archives. The owning services still authorize every notice.
      const scope = [principal.tenantId, principal.subject.id, sessionId];
      const tasks = await db.query(
        `SELECT 1 FROM session_creations WHERE tenant_id=? AND owner_user_id=? AND session_id=?
         UNION ALL
         SELECT 1 FROM session_optimizations WHERE tenant_id=? AND owner_user_id=? AND session_id=?
         LIMIT 1`,
        [...scope, ...scope]
      );
      return tasks.rows.length ? development.contextNotices(principal, sessionId) : [];
    },
    registry,
    optimization,
    tools: [
      ...creationTools,
      ...workflowTools,
      ...createCreatorNativeTools(
        {
          registry,
          service: () => host.service,
          catalog: (actor) => host.catalog(actor),
          ...(options.creation ? { creation: options.creation } : {})
        },
        ['skill-creator', 'agent-creator']
      ),
      ...createOptimizationNativeTools(optimization, ['skill-optimize', 'agent-optimize'])
    ],
    sessionOwnedTools: () => [
      ...creationTools.map((tool) => tool.id),
      ...creatorSessionOwnedTools(registry),
      ...createOptimizationNativeTools(optimization, ['skill-optimize', 'agent-optimize']).map(
        (t) => t.id
      )
    ]
  };
}
