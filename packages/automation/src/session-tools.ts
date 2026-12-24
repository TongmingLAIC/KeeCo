import {
  digest,
  applyCommand,
  AutomationError,
  assertAutomationDefinition,
  type AutomationActor
} from './types.js';
import type { AutomationHost } from './plugin.js';
import { automationSkill } from './skills.js';
import {
  runSubmitSchema,
  isResearchCapability,
  type AssetText,
  type RunSubmit
} from '@keeco/contracts';
import type { ExecutionBinding } from '@keeco/agent-runtime';
import type { AutomationResourceRef, TaskDefinition } from './contracts/index.js';
import { AGENT_GRAPH_SCHEMA_VERSION, type AgentSpec } from '@keeco/contracts/graph-definition';
import type { SubmissionResolver } from '@keeco/agent-runtime';
import {
  conversationAutomationSchema,
  automationTargetSchema,
  automationMutationSchema,
  automationUpdateSchema,
  automationRunsSchema
} from './creator.js';

// Nested because `name` is a reserved execution-envelope field. The model
// cannot supply ownership, write keys, notification channels or elevated access.
export { conversationAutomationSchema } from './creator.js';

export type ResolveAutomationResources = (
  actor: AutomationActor,
  resources: AutomationResourceRef[],
  submission: RunSubmit
) => Promise<ExecutionBinding>;

interface AutomationAccessOptions {
  resolveResources?: ResolveAutomationResources;
  lifecycle: {
    listInstallations(tenantId: string): Promise<readonly { agentId: string; status: string }[]>;
    resolveInstalledConfig(input: {
      tenantId: string;
      agentId: string;
      allowGraph: true;
    }): Promise<{
      installation: { id: string };
      canonicalSpec: AgentSpec | { metadata: { name: AssetText } };
    }>;
  } | null;
  resolver: SubmissionResolver | null;
  workspaceId: string;
}
export function createAutomationAccess(options: AutomationAccessOptions) {
  const authorizeAgent = async (actor: AutomationActor, agentId: string, prompt: string) => {
    if (!options.lifecycle || !options.resolver)
      throw new AutomationError('automation_unavailable', 503, '自动化服务暂不可用');
    const installed = await options.lifecycle.resolveInstalledConfig({
      tenantId: actor.tenantId,
      agentId,
      allowGraph: true
    });
    const principal = {
      tenantId: actor.tenantId,
      workspaceId: options.workspaceId,
      subject: { kind: 'user' as const, id: actor.userId },
      source: 'automation' as const,
      delegatedBy: null
    };
    const result = await options.resolver.resolveForSubmission({
      principal,
      scope: principal,
      submission: runSubmitSchema.parse({
        idempotencyKey: 'automation-admission-preview',
        prompt,
        approvalMode: 'always_ask'
      }),
      agent: { agentId, installationId: installed.installation.id },
      existing: null
    });
    if (!result.ok)
      throw new AutomationError(
        'automation_agent_unavailable',
        403,
        '执行智能体不可用，请检查安装与授权'
      );
    const spec = installed.canonicalSpec;
    const research =
      'research' in spec &&
      spec.graph?.schemaVersion === AGENT_GRAPH_SCHEMA_VERSION &&
      spec.research &&
      result.binding.tools.every((tool) => isResearchCapability(tool.capability)) &&
      !spec.executionRequirements.sandbox &&
      !spec.pluginBindings.length &&
      !spec.workflowId
        ? spec.research
        : undefined;
    return { agentId, name: spec.metadata.name, ...(research ? { research } : {}) };
  };
  async function checkExecution(
    actor: AutomationActor,
    task: Pick<
      TaskDefinition,
      'agentId' | 'resources' | 'prompt' | 'permission' | 'researchConsent' | 'modelId'
    >
  ) {
    if (task.resources) {
      if (!options.resolveResources)
        throw new AutomationError(
          'automation_resource_unavailable',
          409,
          '插件方案不可用，请检查插件和方案。'
        );
      await options.resolveResources(
        actor,
        task.resources,
        runSubmitSchema.parse({
          idempotencyKey: 'automation-admission-preview',
          prompt: task.prompt,
          approvalMode: 'always_ask',
          ...(task.modelId ? { modelPreference: task.modelId } : {})
        })
      );
      return;
    }
    const agent = await authorizeAgent(actor, task.agentId, task.prompt);
    if (
      task.permission === 'scoped_research' &&
      (!agent.research || digest(task.researchConsent) !== digest(agent.research))
    )
      throw new AutomationError(
        'automation_research_scope_changed',
        409,
        '研究来源或工具范围已变化，请重新确认授权。'
      );
  }

  return { authorizeAgent, checkExecution };
}

export function createSessionAutomationTools(
  options: AutomationAccessOptions & {
    sessionProjects?(
      actor: AutomationActor,
      ids: readonly string[]
    ): Promise<Record<string, string>>;
    service():
      | (Pick<AutomationHost, 'list' | 'write' | 'get' | 'setEnabled' | 'delete' | 'listRuns'> &
          Partial<Pick<AutomationHost, 'listResources'>>)
      | null;
  }
) {
  const service = () => {
    const value = options.service();
    if (!value) throw new Error('automation_unavailable');
    return value;
  };
  const { authorizeAgent, checkExecution } = createAutomationAccess(options);
  return {
    async guide(_actor: AutomationActor, _input: unknown = {}) {
      service();
      return { skill: automationSkill };
    },
    async get(actor: AutomationActor, input: unknown) {
      const { taskId } = automationTargetSchema.parse(input);
      return {
        task: await service().get(actor, taskId),
        href: '/automations/edit?id=' + encodeURIComponent(taskId)
      };
    },
    async runs(actor: AutomationActor, input: unknown) {
      const { taskId, limit } = automationRunsSchema.parse(input);
      return {
        runs: await service().listRuns(actor, taskId, limit),
        href: '/automations?tab=runs' + (taskId ? '&taskId=' + encodeURIComponent(taskId) : '')
      };
    },
    async update(actor: AutomationActor, input: unknown, key: string) {
      const { taskId, expectedDefinitionDigest, changes } = automationUpdateSchema.parse(input);
      const host = service();
      const current = await host.get(actor, taskId);
      const next = applyCommand(
        { ...changes, patchFields: Object.keys(changes) as Array<keyof typeof changes> },
        current
      );
      if (next.enabled) await checkExecution(actor, next);
      const saved = await host.write(
        actor,
        {
          ...changes,
          patchFields: Object.keys(changes) as Array<keyof typeof changes>,
          expectedDefinitionDigest,
          idempotencyKey: key
        },
        taskId
      );
      return {
        saved: true,
        task: saved,
        href: '/automations/edit?id=' + encodeURIComponent(taskId)
      };
    },
    async pause(actor: AutomationActor, input: unknown, key: string) {
      const { taskId, expectedDefinitionDigest } = automationMutationSchema.parse(input);
      const task = await service().setEnabled(actor, taskId, false, {
        expectedDefinitionDigest,
        idempotencyKey: key
      });
      return { saved: true, task, href: '/automations', cancellation: 'requested' };
    },
    async resume(actor: AutomationActor, input: unknown, key: string) {
      const { taskId, expectedDefinitionDigest } = automationMutationSchema.parse(input);
      const host = service();
      const current = await host.get(actor, taskId);
      assertAutomationDefinition(current, expectedDefinitionDigest);
      await checkExecution(actor, current);
      if (current.schedule.kind === 'once' && Date.parse(current.schedule.runAt!) <= Date.now())
        throw new AutomationError(
          'automation_schedule_exhausted',
          409,
          '执行时间已过，请先修改时间。'
        );
      return {
        saved: true,
        task: await host.setEnabled(actor, taskId, true, {
          expectedDefinitionDigest,
          idempotencyKey: key
        }),
        href: '/automations'
      };
    },
    async delete(actor: AutomationActor, input: unknown) {
      const { taskId, expectedDefinitionDigest } = automationMutationSchema.parse(input);
      const canceledInFlight = await service().delete(actor, taskId, expectedDefinitionDigest);
      return {
        deleted: true,
        taskId,
        canceledInFlight,
        historyRetained: true,
        href: '/automations?tab=runs&taskId=' + encodeURIComponent(taskId)
      };
    },
    async catalog(actor: AutomationActor) {
      service();
      const agents = [];
      for (const installation of (await options.lifecycle?.listInstallations(actor.tenantId)) ??
        []) {
        if (installation.status !== 'installed') continue;
        try {
          agents.push(await authorizeAgent(actor, installation.agentId, '定时任务能力检查'));
        } catch {
          /* No inaccessible agent metadata is exposed. Creation rechecks. */
        }
      }
      return {
        agents,
        resources: (await service().listResources?.(actor)) ?? [],
        resultLocation: '/automations',
        externalNotifications: false,
        guidance:
          '用户已明确任务内容、执行方案或智能体、时间和时区时直接提交创建，由工具审批确认具体参数；只在关键内容缺失或有歧义时提问。用户拒绝后停止，不再要求重新确认，除非用户主动提出重试。只报告任务名称、时间和实际状态，不展示内部 ID 或工具调用过程。结果保存在任务运行记录，不自动发送外部通知。每次运行重新解析当前安装的 Agent/Skill 版本，开始后的执行绑定保持固定。'
      };
    },
    async list(actor: AutomationActor) {
      return { tasks: await service().list(actor, 50, true), href: '/automations' };
    },
    async create(actor: AutomationActor, input: unknown, key: string, sourceSessionId?: string) {
      const {
        task: { unattendedResearch, researchConsent, ...task }
      } = conversationAutomationSchema.parse(input);
      const host = service();
      if (unattendedResearch && task.resources)
        throw new Error('automation_scoped_research_required');
      if (task.resources)
        await checkExecution(actor, {
          ...task,
          agentId: '',
          modelId: '',
          permission: 'request_approval'
        });
      const agent = task.agentId
        ? await authorizeAgent(actor, task.agentId, task.prompt)
        : undefined;
      if (
        unattendedResearch &&
        (!agent?.research || !researchConsent || digest(researchConsent) !== digest(agent.research))
      )
        throw new Error('automation_scoped_research_required');
      const projectId = sourceSessionId
        ? (await options.sessionProjects?.(actor, [sourceSessionId]))?.[sourceSessionId]
        : undefined;
      const saved = await host.write(actor, {
        ...task,
        ...(projectId ? { projectId } : {}),
        source: 'conversation',
        enabled: true,
        permission: unattendedResearch ? 'scoped_research' : 'request_approval',
        ...(unattendedResearch ? { researchConsent: researchConsent! } : {}),
        idempotencyKey: key
      });
      return {
        task: saved,
        saved: true,
        href: '/automations',
        note: unattendedResearch
          ? `已确认限定来源的无人值守研究${researchConsent?.htmlReports ? '与站内 HTML 保存' : ''}；来源或工具扩大时拒绝执行，需重新确认。nextDueAt 是真实调度时间，未来执行尚未发生。结果保存在任务运行记录，不发送外部通知。`
          : 'nextDueAt 是真实调度时间；尚未发生的定时执行不算验证成功。需要工具审批时执行会等待用户。结果保存在任务运行记录，未开启外部发送。'
      };
    }
  };
}
