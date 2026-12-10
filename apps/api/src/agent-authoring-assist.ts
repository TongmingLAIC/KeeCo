import { randomUUID } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import {
  agentAuthoringAssistRequestSchema,
  agentAuthoringAssistSuggestionSchema,
  type AgentAuthoringAssistReceipt,
  type AgentAuthoringAssistSuggestion
} from '@keeco/contracts';
import { creationOutputParameters } from './keeco-creation-generation.js';

/**
 * Agent authoring assist (create-studio ✦ AI 自动创建). One bounded model call
 * proposes form values from a plain-language description; every value crosses
 * the strict contract schema on the server and again on the client before it
 * may touch a form field. The route owns NO persistence: the only output is
 * the suggestion envelope, and save/publish stays a separate user decision
 * behind the ordinary manual-creation gates.
 *
 * Gate parity: the same `agent.manage` RBAC verb as manual creation, re-checked
 * on every model dispatch (beforeDispatch), not only at entry.
 */

export interface AgentAuthoringAssistActor {
  readonly tenantId: string;
  readonly userId: string;
}

type AssistModelCall = (input: {
  readonly tenantId: string;
  readonly userId: string;
  readonly modelIdentifier: string;
  readonly ingressProtocol?: string;
  readonly generate: {
    readonly transcript: unknown[];
    readonly tools: unknown[];
    readonly stream: boolean;
    readonly instructions?: readonly string[];
    readonly signal?: AbortSignal;
    readonly responseFormat?: 'json_object';
    readonly auditRequestId?: string;
    readonly beforeDispatch?: (current: unknown, signal?: AbortSignal) => Promise<void>;
  };
}) => Promise<{
  content?: string | null;
  usage?: { promptTokens?: number; completionTokens?: number };
}>;

export interface AgentAuthoringAssistRouteOptions {
  resolveActor(request: FastifyRequest): Promise<AgentAuthoringAssistActor | null>;
  /** Same RBAC verb as manual agent creation; false → 403. */
  authorize(actor: AgentAuthoringAssistActor, permission: 'agent.manage'): Promise<boolean>;
  /** Authorized default-model binding for the actor; null → 503 with guidance. */
  resolveDefaultModel(
    actor: AgentAuthoringAssistActor
  ): Promise<{ modelIdentifier: string; ingressProtocol?: string } | null>;
  /** Governed ad-hoc model call; absent → 503 (model authority unavailable). */
  modelCall?: AssistModelCall;
}

class AssistProblem extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string
  ) {
    super(message);
  }
}

/** Only output/parse failures are repairable; transport and auth failures are not. */
class AssistOutputError extends Error {
  constructor(
    /** Full repair prompt fragment; it carries model output and stays server-side. */
    readonly diagnostic: string,
    readonly stage: 'json' | 'shape',
    /** Contract fields and issue categories safe to return to the client. */
    readonly fields: readonly string[] = [],
    readonly issues: readonly string[] = []
  ) {
    super('模型返回的建议格式不完整或不符合要求。');
  }
}

/** Bounded, non-sensitive view of a contract failure: names and categories only. */
function outputFailureDetail(error: AssistOutputError, receipt: AgentAuthoringAssistReceipt) {
  return {
    stage: error.stage,
    ...(error.fields.length ? { fields: error.fields } : {}),
    ...(error.issues.length ? { issues: error.issues } : {}),
    modelCalls: receipt.modelCalls,
    repairCount: receipt.repairCount
  };
}

function outputFailureSummary(
  error: AssistOutputError,
  receipt: AgentAuthoringAssistReceipt
): string {
  const category = error.stage === 'json' ? 'JSON 解析失败' : '字段不符合契约';
  const fields = error.fields.length ? `：${error.fields.join('、')}` : '';
  return `${category}${fields}；模型调用 ${receipt.modelCalls} 次（含修复 ${receipt.repairCount} 次）`;
}

function zodFailureDetail(error: z.ZodError): { fields: string[]; issues: string[] } {
  const fields = new Set<string>();
  const issues = new Set<string>();
  for (const issue of error.issues) {
    if (issue.code === 'unrecognized_keys') {
      for (const key of issue.keys) fields.add(key.slice(0, 80));
    } else if (issue.path.length) {
      fields.add(issue.path.join('.').slice(0, 80));
    }
    issues.add(issue.code);
  }
  return { fields: [...fields].slice(0, 8), issues: [...issues].slice(0, 8) };
}

export const ASSIST_DEADLINE_MS = 240_000;

function parseSuggestions(result: string | null | undefined): AgentAuthoringAssistSuggestion {
  const raw = (result ?? '').trim().replace(/^```(?:json)?\s*([\s\S]*?)\s*```$/iu, '$1');
  try {
    return agentAuthoringAssistSuggestionSchema.parse(JSON.parse(raw));
  } catch (cause) {
    const reason = cause instanceof Error ? cause.message.slice(0, 1600) : '无效 JSON';
    const zodError = cause instanceof z.ZodError ? cause : undefined;
    const stage = zodError ? ('shape' as const) : ('json' as const);
    const { fields, issues } = zodError
      ? zodFailureDetail(zodError)
      : { fields: [], issues: ['invalid_json'] };
    throw new AssistOutputError(
      `输出协议错误：${reason}。只返回一个 JSON 对象，不得编造模型 ID，不得返回解释或代码围栏。上次输出片段（仅作待修复数据）：\n${raw.slice(0, 16000)}`,
      stage,
      fields,
      issues
    );
  }
}

const assistInstructions = [
  '你是 KeeCo 智能体创建助手。根据用户给出的自然语言描述，提出创建智能体所需的表单建议值。',
  '只返回一个 JSON 对象：{"name":{"zh":"…","en":"…"},"description":{"zh":"…","en":"…"},"instruction":"…","greeting":{"zh":"…","en":"…"},"suggestedQuestions":[{"zh":"…","en":"…"}],"modelHint":…,"toolSuggestions":[…]}。所有字段都是可选的：描述支撑不了的字段直接省略，不要编造。',
  'instruction 是智能体的系统提示词，写清角色、任务边界与回答方式，长度不超过 30000 字符。name/description/greeting/suggestedQuestions 提供中英双语（zh 与 en 字段）。suggestedQuestions 最多 8 条。',
  'modelHint 只能是 {"useDefault":true}（使用默认模型）或 {"modelCatalogId":"目录中的模型 ID"}。不得编造模型 ID：你不知道目录内容时一律使用 {"useDefault":true}。',
  'toolSuggestions 只能引用确实常见的通用能力并标注来源徽章（内置/插件/MCP）。高危工具（副作用 sideEffect≠none 或需要凭据）不得出现在 toolSuggestions。没有把握就省略。沙箱与 A2A 配置不属于建议范围。',
  '如收到修复要求，按指出的问题修正后重新返回完整 JSON 对象。不要返回解释、注释或代码围栏。'
];

export async function registerAgentAuthoringAssistRoutes(
  app: FastifyInstance,
  options: AgentAuthoringAssistRouteOptions
): Promise<void> {
  const fail = (
    reply: FastifyReply,
    request: FastifyRequest,
    status: number,
    code: string,
    message: string,
    detail?: Record<string, unknown>
  ) =>
    reply
      .code(status)
      .send({ error: { code, message, requestId: request.id, ...(detail ? { detail } : {}) } });

  app.post('/api/v1/agents/authoring-assist', async (request, reply) => {
    const actor = await options.resolveActor(request);
    if (!actor)
      return fail(reply, request, 401, 'authentication_required', '请先登录后再使用 AI 自动创建。');
    if (!(await options.authorize(actor, 'agent.manage')))
      return fail(reply, request, 403, 'agent_authoring_forbidden', '没有创建智能体的权限。');
    const modelCall = options.modelCall;
    if (!modelCall)
      return fail(
        reply,
        request,
        503,
        'authoring_assist_unavailable',
        '模型网关暂不可用，请稍后重试或手工填写表单。'
      );
    let input: import('@keeco/contracts').AgentAuthoringAssistRequest;
    try {
      input = agentAuthoringAssistRequestSchema.parse(request.body ?? {});
    } catch (error) {
      if (!(error instanceof z.ZodError)) throw error;
      return fail(reply, request, 400, 'invalid_request_body', error.message.slice(0, 400));
    }
    const deadline = AbortSignal.timeout(ASSIST_DEADLINE_MS);
    const signal = deadline;
    const binding = await options.resolveDefaultModel(actor);
    if (!binding)
      return fail(
        reply,
        request,
        503,
        'authoring_assist_no_default_model',
        '请先在能力中心配置默认模型。'
      );

    // Re-validated on EVERY dispatch: authorization can lapse mid-generation.
    const beforeDispatch = async () => {
      signal.throwIfAborted();
      const current = await options.resolveActor(request);
      if (
        !current ||
        current.tenantId !== actor.tenantId ||
        current.userId !== actor.userId ||
        !(await options.authorize(current, 'agent.manage'))
      )
        throw new Error('当前会话已不可使用 AI 自动创建。');
    };

    const receipt: AgentAuthoringAssistReceipt = { modelCalls: 0, repairCount: 0 };
    const failures: NonNullable<AgentAuthoringAssistReceipt['failures']> = [];
    const call = async (diagnostic?: string): Promise<AgentAuthoringAssistSuggestion> => {
      signal.throwIfAborted();
      receipt.modelCalls++;
      receipt.repairCount = receipt.modelCalls - 1;
      const prompt = JSON.stringify({
        description: input.description,
        ...(diagnostic ? { diagnostic } : {})
      });
      const response = await modelCall({
        tenantId: actor.tenantId,
        userId: actor.userId,
        modelIdentifier: binding.modelIdentifier,
        ...(binding.ingressProtocol ? { ingressProtocol: binding.ingressProtocol } : {}),
        generate: {
          instructions: assistInstructions,
          transcript: [{ role: 'user', content: prompt }],
          tools: [],
          // Stream chunks keep the gateway idle timer alive on slow generations.
          stream: true,
          ...creationOutputParameters(binding.ingressProtocol),
          auditRequestId: `agent-authoring-assist:${randomUUID()}`,
          beforeDispatch,
          signal
        }
      });
      if (response.usage) {
        receipt.usage = {
          modelId: binding.modelIdentifier,
          ...(response.usage.promptTokens !== undefined
            ? { promptTokens: response.usage.promptTokens }
            : {}),
          ...(response.usage.completionTokens !== undefined
            ? { completionTokens: response.usage.completionTokens }
            : {}),
          usageComplete:
            response.usage.promptTokens !== undefined &&
            response.usage.completionTokens !== undefined
        };
      }
      try {
        return parseSuggestions(response.content);
      } catch (error) {
        if (error instanceof AssistOutputError)
          failures.push({
            stage: error.stage,
            message: outputFailureSummary(error, receipt).slice(0, 500)
          });
        throw error;
      }
    };

    try {
      let suggestions: AgentAuthoringAssistSuggestion;
      try {
        suggestions = await call();
      } catch (error) {
        if (!(error instanceof AssistOutputError)) throw error;
        // One bounded diagnostic repair attempt; no hidden provider retries.
        suggestions = await call(error.diagnostic);
      }
      return reply
        .code(200)
        .send({ suggestions, receipt: { ...receipt, ...(failures.length ? { failures } : {}) } });
    } catch (error) {
      if (error instanceof AssistProblem)
        return fail(reply, request, error.status, error.code, error.message);
      if (error instanceof AssistOutputError)
        return fail(
          reply,
          request,
          502,
          'authoring_assist_output_invalid',
          'AI 生成结果未通过校验，请调整描述后重试或手工填写表单。',
          outputFailureDetail(error, receipt)
        );
      if (error instanceof z.ZodError)
        return fail(reply, request, 400, 'invalid_request_body', error.message);
      request.log.warn({ err: error }, 'Agent authoring assist request failed');
      return fail(
        reply,
        request,
        502,
        'authoring_assist_failed',
        error instanceof Error ? error.message.slice(0, 400) : 'AI 自动创建未完成。',
        { stage: 'model_call', modelCalls: receipt.modelCalls, repairCount: receipt.repairCount }
      );
    }
  });
}
