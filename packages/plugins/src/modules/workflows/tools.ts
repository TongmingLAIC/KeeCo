import { z } from 'zod';
import type { RunRecord } from '@keeco/agent-runtime';
import {
  AgentPlatformError,
  emptyGraphWorkflow,
  workflowEditingCatalog,
  workflowPatchSchema,
  isGraphWorkflowSpec,
  type WorkflowAuthoringService,
  type WorkflowRecord
} from '@keeco/agent-platform';
import { compileGraphSource } from '@keeco/agent-runtime/graph';
import type { BuiltinToolContribution } from '../types.js';
import type { AuthoringActor, AuthoringActorGate } from '../../libraries/authoring/gate.js';

/**
 * `workflow-authoring.*`: draft operations the agent may call.
 * Publication, admission decisions and execution stay separate human-owned
 * workflows — saving a draft never publishes or runs it.
 */

export interface WorkflowAuthoringHost {
  workflows: Pick<
    WorkflowAuthoringService,
    | 'listWorkflows'
    | 'getWorkflow'
    | 'getDraft'
    | 'createWorkflow'
    | 'saveDraft'
    | 'patchDraft'
    | 'validateDraft'
  >;
  actor: AuthoringActorGate;
  /** Optional resource-owner narrowing beyond the execution-context gate. */
  canAccess?: (actor: AuthoringActor, workflow: WorkflowRecord) => boolean | Promise<boolean>;
}

const title = '工作流设计';
const operations: Record<string, string> = {
  list: '查找',
  read: '读取草稿',
  create: '创建草稿',
  update_draft: '修改草稿',
  validate: '校验草稿',
  catalog: '编辑能力',
  snapshot: '结构快照',
  patch: '增量修改',
  check: '编译检查'
};

export function workflowAuthoringTools(host: WorkflowAuthoringHost): BuiltinToolContribution[] {
  const key = z.strictObject({ id: z.string().uuid() });
  const accessible = async (who: AuthoringActor, id: string) => {
    const record = await host.workflows.getWorkflow(who.tenantId, id);
    if (host.canAccess && !(await host.canAccess(who, record)))
      throw new AgentPlatformError('workflow_not_found', 'workflow not found');
  };
  const definition = (
    operation: string,
    description: string,
    schema: z.ZodObject,
    mutates: boolean,
    execute: (
      input: Record<string, unknown>,
      who: AuthoringActor,
      dispatch?: { readonly callId: string },
      run?: RunRecord
    ) => Promise<Record<string, unknown>>
  ): BuiltinToolContribution => ({
    id: `workflow-authoring.${operation}`,
    display: { provider: title, operation: operations[operation]! },
    description,
    schema,
    sideEffect: mutates ? 'idempotent' : 'none',
    parallelRead: !mutates,
    async run(input, run, signal, dispatch) {
      signal?.throwIfAborted();
      const who = await host.actor(run);
      const parsed = schema.parse(input) as Record<string, unknown>;
      if (host.canAccess && typeof parsed.id === 'string') await accessible(who, parsed.id);
      const result = await execute(parsed, who, dispatch, run);
      // A membership removal while reading must not publish the content.
      await host.actor(run);
      signal?.throwIfAborted();
      // Domain rows carry Dates; native/MCP results must be lossless JSON.
      // Omit optional undefined fields and preserve timestamps as ISO strings.
      return JSON.parse(JSON.stringify(result)) as Record<string, unknown>;
    }
  });
  return [
    definition(
      'list',
      `发现当前执行资源范围内可管理的${title}，返回最新记录；不会执行或发布。`,
      z.strictObject({ limit: z.number().int().min(1).max(200).default(50) }),
      false,
      async (input, who) => {
        const records = await host.workflows.listWorkflows(who.tenantId, { limit: 200 });
        const items = [];
        for (const record of records)
          if (!host.canAccess || (await host.canAccess(who, record))) items.push(record);
        return { items: items.slice(0, Number(input.limit)) };
      }
    ),
    definition(
      'read',
      `读取${title}元数据和当前草稿，包括修改必需的 version。`,
      key,
      false,
      async (input, who) => ({
        record: await host.workflows.getWorkflow(who.tenantId, String(input.id)),
        draft: await host.workflows.getDraft(who.tenantId, String(input.id))
      })
    ),
    definition(
      'create',
      `按需创建${title}草稿，智能体不必使用工作流。spec 省略时创建可增量编辑的 Graph 草稿；先用 catalog 查询格式。返回后端分配的 ID；不发布、不启动。`,
      z.strictObject({
        displayName: z.string().trim().min(1).max(256),
        spec: z.record(z.string(), z.unknown()).optional()
      }),
      true,
      async (input, who, dispatch, run) => {
        if (!dispatch || !run) throw new Error('authoring_call_required');
        const args = {
          ...who,
          name: String(input.displayName),
          spec: input.spec ?? emptyGraphWorkflow(String(input.displayName)),
          idempotencyKey: `system-authoring:${run.id}:${dispatch.callId}`
        };
        return await host.workflows.createWorkflow(args);
      }
    ),
    definition(
      'update_draft',
      `整体替换${title}草稿；优先使用 patch 做增量修改。expectedVersion 必须来自最近读取，冲突时重新读取。不绕过发布审批。`,
      key.extend({
        expectedVersion: z.number().int().positive(),
        spec: z.record(z.string(), z.unknown())
      }),
      true,
      async (input, who) => ({
        draft: await host.workflows.saveDraft({
          ...who,
          workflowId: String(input.id),
          expectedVersion: Number(input.expectedVersion),
          spec: input.spec
        })
      })
    ),
    definition(
      'validate',
      `校验${title}当前草稿，返回真实规范诊断；不等于测试运行或准入通过。`,
      key,
      false,
      async (input, who) => ({
        issues: await host.workflows.validateDraft(who.tenantId, String(input.id))
      })
    ),
    definition(
      'catalog',
      '读取工作流定义语法、增量修改格式和起始示例。工作流按需使用；目录不代表已授权或可执行。',
      z.strictObject({}),
      false,
      async () => workflowEditingCatalog()
    ),
    definition(
      'snapshot',
      '读取草稿的紧凑结构、版本和依赖。指定 nodeId 时返回该节点完整定义；修改必须使用本次 version。',
      key.extend({ nodeId: z.string().min(1).max(128).optional() }),
      false,
      async (input, who) => {
        const draft = await host.workflows.getDraft(who.tenantId, String(input.id));
        if (!isGraphWorkflowSpec(draft.spec))
          throw new AgentPlatformError(
            'workflow_patch_graph_required',
            '旧格式草稿请使用 read 读取。'
          );
        const spec = draft.spec;
        const node = input.nodeId
          ? spec.graph.nodes.find((item) => item.id === input.nodeId)
          : undefined;
        if (input.nodeId && !node)
          throw new AgentPlatformError('workflow_patch_invalid', '节点不存在。');
        return {
          workflowId: draft.workflowId,
          version: draft.version,
          digest: draft.digest,
          metadata: spec.metadata,
          interface: spec.interface,
          entryNodeId: spec.graph.entryNodeId,
          nodes: spec.graph.nodes.map(({ id, kind, displayName, inputs, outputs }) => ({
            id,
            kind,
            displayName,
            inputs: inputs.map(({ name, schemaRef }) => ({ name, schemaRef })),
            outputs
          })),
          controlEdges: spec.graph.controlEdges,
          schemas: spec.graph.schemas,
          dependencies: spec.dependencyRequirements,
          executionRequirements: spec.executionRequirements,
          ...(node ? { node } : {})
        };
      }
    ),
    definition(
      'patch',
      '原子修改 Graph 工作流草稿。expectedVersion 必须来自读取，冲突后重新读取。删除节点会删除关联控制边；数据引用需显式修复。保存不等于执行或发布。',
      key.extend({ expectedVersion: z.number().int().positive(), operations: workflowPatchSchema }),
      true,
      async (input, who) => {
        const draft = await host.workflows.patchDraft({
          ...who,
          workflowId: String(input.id),
          expectedVersion: Number(input.expectedVersion),
          operations: input.operations
        });
        return {
          workflowId: draft.workflowId,
          version: draft.version,
          digest: draft.digest,
          status: 'draft_saved'
        };
      }
    ),
    definition(
      'check',
      '用真实 Graph 编译器检查当前草稿的类型、引用、控制流和依赖声明。只证明静态编译，不调用模型或工具，不代表运行、准入或发布通过。',
      key,
      false,
      async (input, who) => {
        const draft = await host.workflows.getDraft(who.tenantId, String(input.id));
        if (!isGraphWorkflowSpec(draft.spec))
          throw new AgentPlatformError(
            'workflow_patch_graph_required',
            '编译检查需要 Graph 工作流草稿。'
          );
        const result = compileGraphSource(draft.spec);
        return {
          workflowId: draft.workflowId,
          version: draft.version,
          digest: draft.digest,
          compiled: result.ok,
          executionStatus: 'not_run',
          publicationStatus: 'not_checked',
          ...(result.ok
            ? { planDigest: result.plan.digest, requiredNodeKinds: result.plan.requiredNodeKinds }
            : { issues: result.diagnostics })
        };
      }
    )
  ];
}
