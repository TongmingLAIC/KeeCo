import { createMcpToolServer, type McpToolServer } from '@keeco/protocol-mcp/sdk';
import { localizedAssetField } from '@keeco/contracts';

import { currentModelInvocationOrigin } from '@keeco/agent-runtime';
import { authoringRequirementsSchema } from '@keeco/authoring-guidance';
import { z } from 'zod';
import {
  creatorToolNames,
  CreatorError,
  type CreatorActor,
  type CreatorCreationContext,
  type CreatorPin,
  type CreatorRegistry,
  type CreatorService
} from '@keeco/creator-runtime';
import { creatorModelJob, creatorModelReceipt, modelPin } from './creator-receipt.js';
import type { BuiltinToolContribution } from '../../modules/types.js';

/**
 * Shared support for the agent and skill authoring modules: the creator
 * draft/evidence surface is generic over the registry contribution that
 * declares a command (`agent-creator`, `skill-creator`). The modules bind
 * their own command names; this file owns the definitions once.
 *
 * The pure pin/receipt PROJECTIONS moved to `creator-receipt.ts` (phase 5d,
 * 2026-10-23) so portable closures can load them without this module's
 * MCP/Node graph; re-exported below for every existing import path.
 */
export { creatorModelPins, creatorModelJob, creatorModelReceipt } from './creator-receipt.js';

export interface CreatorMcpOptions {
  registry: CreatorRegistry;
  service(): CreatorService;
  /** Live model, Skill and tool inventory under this user's actual authority. */
  catalog(actor: CreatorActor): Promise<Record<string, unknown>>;
  /** Host reads the actual admitted native/ledger dispatch; never a model parameter. */
  creation?: CreatorNativeCreationReader;
}

export type CreatorNativeCreationReader = (input: {
  run: Parameters<BuiltinToolContribution['run']>[1];
  arguments: Record<string, unknown>;
  dispatch: NonNullable<Parameters<BuiltinToolContribution['run']>[3]>;
  commandName: string;
  schema?: z.ZodObject;
}) => Promise<CreatorCreationContext>;

export const creatorCreationArgumentsSchema = z.strictObject({
  requestKey: z.string().min(1).max(200),
  input: z.record(z.string(), z.unknown())
});

/** All contributed tools stop at private drafts/evidence/confirmation proposals.
 * No human decision or domain commit is exposed by this catalog. */
export function creatorSessionOwnedTools(registry: CreatorRegistry): string[] {
  return registry.commands().flatMap((command) => creatorToolNames(command.name));
}

interface CreatorTool {
  display: { provider: string; operation: string };
  name: string;
  description: string;
  schema: z.ZodObject;
  mutates: boolean;
  run(
    actor: CreatorActor,
    input: Record<string, unknown>,
    signal?: AbortSignal,
    sourceInputSeq?: number,
    creation?: CreatorCreationContext
  ): Promise<Record<string, unknown>>;
}

/** Single definition for the actual MCP server and the in-process tool bridge.
 * There is intentionally no confirm/publish tool: only the authenticated
 * human interaction owner can consume a prepared publication decision. */
export function creatorMcpTools(options: CreatorMcpOptions, commandName: string): CreatorTool[] {
  const command = options.registry.commands().find((entry) => entry.name === commandName);
  if (!command) throw new CreatorError('creator_command_unavailable');
  const inputSchema = options.registry.resolve(command.capability, command.pin).schema;
  const prefix = commandName.replaceAll('-', '_');
  const entityId = z.string().uuid();
  const versioned = z.strictObject({
    jobId: entityId,
    expectedVersion: z.number().int().nonnegative()
  });
  const ownJob = async (actor: CreatorActor, id: string) => {
    const job = await options.service().get(actor, id);
    if (job.command !== commandName) throw new CreatorError('creator_command_mismatch');
    return job;
  };
  const available = () => {
    if (!options.registry.commands().some((entry) => entry.name === commandName))
      throw new CreatorError('creator_command_unavailable');
  };
  const definitions: CreatorTool[] = [
    {
      name: `${prefix}_catalog`,
      display: { provider: command.title, operation: '查看可用资源' },
      mutates: false,
      schema: z.strictObject({}),
      description: `读取 /${commandName} 已授权的创建资源与操作指令。参数为 {}，不传 input。${command.description}。先从此处开始，全程留在当前会话。`,
      async run(actor) {
        const { testModels, ...resources } = await options.catalog(actor);
        return {
          command: options.registry.commands().find((entry) => entry.name === commandName),
          resources:
            ['skill-creator'].includes(commandName) && Array.isArray(testModels)
              ? { ...resources, models: testModels }
              : resources
        };
      }
    },
    {
      name: `${prefix}_create`,
      display: { provider: command.title, operation: '保存草稿' },
      mutates: true,
      schema: creatorCreationArgumentsSchema.extend({ input: inputSchema }),
      description: `通过 /${commandName} 保存一个私有草稿。按 ${prefix}_catalog 返回的 command.inputSchema 和指令填写 input。每个草稿调用一次；重试时复用同一个 requestKey（非秘密请求别名，不是实体 ID）。以返回的草稿回执为准，此操作不会发布。`,
      async run(actor, input, signal, sourceInputSeq, creation) {
        return {
          creation: await options
            .service()
            .create(
              actor,
              commandName,
              input['input'] as Record<string, unknown>,
              String(input['requestKey']),
              signal,
              sourceInputSeq,
              creation
            )
        };
      }
    },
    {
      name: `${prefix}_read`,
      display: { provider: command.title, operation: '读取创建进度' },
      mutates: false,
      schema: z.strictObject({
        jobId: entityId.optional(),
        detail: z.enum(['summary', 'full']).optional()
      }),
      description: `读取本会话已保存的创建草稿、测试结论、待用户确认事项和发布回执。默认返回当前可编辑内容及逐项评价，不重复原始创建输入、测试输出、网页正文及修复历史全文。需要排查具体测试或取得完整修订输入时，指定 jobId 和 detail="full" 读取完整证据；后续历史回放仍使用摘要，原始记录保留。省略 jobId 可找回已有工作，避免重复创建。`,
      async run(actor, input) {
        if (input['detail'] === 'full' && !input['jobId'])
          throw new CreatorError('creator_job_required');
        return input['jobId']
          ? { creation: await ownJob(actor, String(input['jobId'])) }
          : {
              creations: (await options.service().list(actor)).filter(
                (job) => job.command === commandName
              )
            };
      }
    },
    {
      name: `${prefix}_record_requirements`,
      display: { provider: command.title, operation: '记录需求' },
      description: `保存本会话简短的任务需求、约束、待澄清项、用户明确拒答的事项及假设。这些是模型整理的笔记，不是发布授权或长期偏好。jobId 必须来自 create 或 read 返回的已有草稿，不能使用 runId；尚无草稿时先 create。先读取已有笔记，不重复追问已拒答的问题，不写入秘密或隐藏评测用例。修改笔记会使旧测试及确认失效。此操作不会向用户提问。`,
      schema: z.strictObject({
        jobId: z.string().uuid(),
        expectedVersion: z.number().int().nonnegative(),
        requirements: authoringRequirementsSchema
      }),
      mutates: true,
      async run(actor, input) {
        await ownJob(actor, String(input['jobId']));
        return {
          creation: creatorModelJob(
            await options
              .service()
              .recordRequirements(
                actor,
                String(input['jobId']),
                Number(input['expectedVersion']),
                authoringRequirementsSchema.parse(input['requirements'])
              )
          )
        };
      }
    },
    {
      name: `${prefix}_revise`,
      display: { provider: command.title, operation: '修订草稿' },
      mutates: true,
      schema: versioned.extend({ input: inputSchema }),
      description: `按命令输入结构修订已有私有草稿，保留实体身份，使旧测试及确认失效。input 是完整替换而非局部补丁：先用 read(jobId, detail="full") 取得完整 input 和实时版本，再只修改必要字段；必须保留未要求修改的 newSkills、skillIds、研究范围和样例，省略未发布技能会移除其关联。仅发布技能后仍可修订保留的智能体：保持已发布 newSkills 项不变以复用精确修订，修改技能草稿则使用新的 key。不会覆盖已发布内容，省略的已发布资源仍在结果中显示。未确定结果的写入必须先收敛。`,
      async run(actor, input, signal) {
        await ownJob(actor, String(input['jobId']));
        return {
          creation: await options
            .service()
            .revise(
              actor,
              String(input['jobId']),
              Number(input['expectedVersion']),
              input['input'] as Record<string, unknown>,
              signal
            )
        };
      }
    },
    {
      name: `${prefix}_test`,
      display: { provider: command.title, operation: '测试草稿' },
      mutates: true,
      schema: versioned.extend({ automaticRepair: z.boolean().default(false) }),
      description: `通过已授权运行环境执行冻结的草稿样例，先测试新增依赖技能，再测试智能体。默认只测试并保留失败证据，不修改草稿；仅在用户允许自动修复时设置 automaticRepair=true，要求只测试或不自动优化时必须为 false。这可能消耗模型预算；只有返回的执行证据才能证明结果。`,
      async run(actor, input, signal) {
        await ownJob(actor, String(input['jobId']));
        return {
          creation: await options
            .service()
            .test(actor, String(input['jobId']), Number(input['expectedVersion']), signal, {
              automaticRepair: input['automaticRepair'] === true
            })
        };
      }
    },
    {
      name: `${prefix}_prepare_publication`,
      display: { provider: command.title, operation: '准备发布确认' },
      mutates: true,
      schema: versioned.extend({
        artifactKeys: z.array(z.string().min(1).max(200)).min(1).max(100).optional()
      }),
      description: `准备可供用户审阅的个人库发布。省略 artifactKeys 表示全部未发布产物；也可填写 read 返回的精确产物 key，仅审阅所选产物，例如先发布技能并保留智能体草稿。必需且未发布的依赖会自动纳入并显示。确认卡显示在当前会话右侧“产物与变更”中；窄屏也通过顶部同名入口打开。成功后结束当前回复，让用户操作卡片，不再调用 session.question，也不再创建草稿或确认。此操作不会确认或发布，持久回执返回前不得声称已发布。`,
      async run(actor, input) {
        await ownJob(actor, String(input['jobId']));
        return {
          creation: await options
            .service()
            .prepare(
              actor,
              String(input['jobId']),
              Number(input['expectedVersion']),
              input['artifactKeys'] as string[] | undefined,
              'model'
            )
        };
      }
    }
  ];
  return definitions.map((tool) => ({
    ...tool,
    async run(...args) {
      available();
      const result = await tool.run(...args);
      const command = result['command'] as { pin: CreatorPin } | undefined;
      if (command) result['command'] = { ...command, pin: modelPin(command.pin) };
      return creatorModelReceipt(tool.name, result, args[1]['detail'] === 'full') as Record<
        string,
        unknown
      >;
    }
  }));
}

/** The host binds an authenticated principal and Session for this connection. */
export function createCreatorMcpServer(
  options: CreatorMcpOptions,
  commandName: string,
  actor: CreatorActor
): McpToolServer {
  const server = createMcpToolServer({ name: `keeco-${commandName}`, version: '0.1.0' });
  for (const tool of creatorMcpTools(options, commandName))
    server.registerTool(
      tool.name,
      {
        title: `${localizedAssetField(tool.display, 'provider')} · ${localizedAssetField(tool.display, 'operation')}`,
        description: tool.description,
        inputSchema: tool.schema,
        annotations: { readOnlyHint: !tool.mutates, destructiveHint: false }
      },
      async (args, context) => {
        try {
          const result = await tool.run(actor, tool.schema.parse(args), context.signal);
          return {
            structuredContent: result,
            content: [{ type: 'text' as const, text: JSON.stringify(result) }]
          };
        } catch (error) {
          return {
            isError: true,
            content: [
              {
                type: 'text' as const,
                text: error instanceof Error ? error.message : '创建操作失败'
              }
            ]
          };
        }
      }
    );
  return server;
}

/**
 * The native tool bridge for the given registry commands. Callers name the
 * commands their module owns (`agent-creator`, `skill-creator`) so each module
 * contributes only its own operations.
 */
export function createCreatorNativeTools(
  options: CreatorMcpOptions,
  commandNames: readonly string[]
): BuiltinToolContribution[] {
  // A composition may mount only a subset of the registry's commands; an
  // unmounted command contributes nothing (never a construction failure).
  const mounted = new Set(options.registry.commands().map((command) => command.name));
  return commandNames
    .filter((commandName) => mounted.has(commandName))
    .flatMap((commandName) =>
      creatorMcpTools(options, commandName).map((tool) => ({
        id: tool.name,
        display: tool.display,
        description: tool.description,
        schema: tool.schema,
        sideEffect: tool.mutates ? ('idempotent' as const) : ('none' as const),
        parallelRead: false,
        // One test operation includes dependency tests and bounded automatic
        // repairs. The generic 60-second command window cannot own that work.
        ...(tool.name.endsWith('_test') ? { executionTimeoutMs: 15 * 60_000 } : {}),
        async run(input, run, signal, dispatch) {
          input = structuredClone(tool.schema.parse(input));
          run = structuredClone(run);
          const principal = run.input.principal;
          const sessionId = run.input.sessionContext?.sessionId;
          if (!principal || principal.subject.kind !== 'user' || !sessionId)
            throw new CreatorError('creator_session_required');
          const modelOrigin = currentModelInvocationOrigin();
          let creation: CreatorCreationContext | undefined;
          if (tool.name === `${commandName.replaceAll('-', '_')}_create`) {
            if (!options.creation) throw new CreatorError('creator_creation_origin_unavailable');
            if (!dispatch) throw new CreatorError('creator_creation_execution_unverifiable');
            creation = await options.creation({
              run,
              arguments: input,
              dispatch,
              commandName,
              schema: tool.schema
            });
          }
          return tool.run(
            {
              tenantId: principal.tenantId,
              userId: principal.subject.id,
              sessionId,
              ...(modelOrigin ? { modelOrigin } : {})
            },
            input,
            signal,
            run.input.sessionContext?.answeringInputSeq,
            creation
          );
        }
      }))
    );
}
