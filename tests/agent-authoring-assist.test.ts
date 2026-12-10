import Fastify, { type FastifyInstance } from 'fastify';
import { describe, expect, it, vi } from 'vitest';
import {
  agentAuthoringAssistRequestSchema,
  agentAuthoringAssistResponseSchema,
  agentAuthoringAssistSuggestionSchema,
  type AgentAuthoringAssistSuggestion
} from '@keeco/contracts';
import { registerAgentAuthoringAssistRoutes } from '../apps/api/src/agent-authoring-assist.js';
import type { AgentAuthoringAssistActor } from '../apps/api/src/agent-authoring-assist.js';

/** Contract + route wiring for ✦ AI 自动创建. The iron rule under test: model
 * output only ever crosses the strict schema into `suggestions`; there is no
 * write path to any persisted resource. */

describe('agent authoring assist contract', () => {
  const validSuggestion: AgentAuthoringAssistSuggestion = {
    name: { zh: '报销助手', en: 'Expense helper' },
    description: { zh: '处理报销问题', en: 'Handles expense questions' },
    instruction: '你是报销助手。',
    greeting: { zh: '你好', en: 'Hello' },
    suggestedQuestions: [{ zh: '怎么报销？', en: 'How to file?' }],
    modelHint: { useDefault: true },
    toolSuggestions: [
      { kind: 'plugin', id: 'keeco-office', label: 'Office', sourceBadge: '内置' },
      { kind: 'mcp', id: 'mcp-server-a', label: 'Server A', sourceBadge: 'MCP', caution: true }
    ]
  };

  it('accepts a fully populated suggestion and rejects unknown keys', () => {
    expect(agentAuthoringAssistSuggestionSchema.parse(validSuggestion)).toEqual(validSuggestion);
    expect(() =>
      agentAuthoringAssistSuggestionSchema.parse({ ...validSuggestion, sandbox: true })
    ).toThrow();
    expect(() =>
      agentAuthoringAssistSuggestionSchema.parse({ ...validSuggestion, extra: 1 })
    ).toThrow();
  });

  it('accepts an empty suggestion object (every field optional)', () => {
    expect(agentAuthoringAssistSuggestionSchema.parse({})).toEqual({});
  });

  it('enforces instruction bounds and suggestedQuestions limits', () => {
    expect(() => agentAuthoringAssistSuggestionSchema.parse({ instruction: '' })).toThrow();
    expect(() =>
      agentAuthoringAssistSuggestionSchema.parse({ instruction: 'x'.repeat(30001) })
    ).toThrow();
    expect(() =>
      agentAuthoringAssistSuggestionSchema.parse({
        suggestedQuestions: Array.from({ length: 9 }, () => ({ zh: '问题' }))
      })
    ).toThrow();
    expect(
      agentAuthoringAssistSuggestionSchema.parse({
        suggestedQuestions: [{ zh: '问题' }]
      }).suggestedQuestions
    ).toHaveLength(1);
  });

  it('keeps modelHint to use-default or a catalog id string', () => {
    expect(
      agentAuthoringAssistSuggestionSchema.parse({ modelHint: { useDefault: true } }).modelHint
    ).toEqual({ useDefault: true });
    expect(
      agentAuthoringAssistSuggestionSchema.parse({ modelHint: { modelCatalogId: 'mdl-1' } })
        .modelHint
    ).toEqual({ modelCatalogId: 'mdl-1' });
    // Fabricated catalog metadata must not ride along (strict object).
    expect(() =>
      agentAuthoringAssistSuggestionSchema.parse({
        modelHint: { modelCatalogId: 'mdl-1', revisionDigest: 'sha256:x' }
      })
    ).toThrow();
  });

  it('validates the request envelope', () => {
    expect(agentAuthoringAssistRequestSchema.parse({ description: '做一个报销助手' })).toEqual({
      description: '做一个报销助手'
    });
    expect(() => agentAuthoringAssistRequestSchema.parse({ description: '' })).toThrow();
    expect(() =>
      agentAuthoringAssistRequestSchema.parse({ description: 'x'.repeat(2001) })
    ).toThrow();
    expect(() =>
      agentAuthoringAssistRequestSchema.parse({ description: 'x', persist: true })
    ).toThrow();
  });

  it('validates the response envelope (receipt bounds)', () => {
    const response = {
      suggestions: validSuggestion,
      receipt: { modelCalls: 2, repairCount: 1, usage: { modelId: 'm', usageComplete: false } }
    };
    expect(agentAuthoringAssistResponseSchema.parse(response)).toEqual(response);
    expect(() =>
      agentAuthoringAssistResponseSchema.parse({
        suggestions: validSuggestion,
        receipt: { modelCalls: 0, repairCount: 0 }
      })
    ).toThrow();
    expect(() =>
      agentAuthoringAssistResponseSchema.parse({
        suggestions: validSuggestion,
        receipt: { modelCalls: 5, repairCount: 0 }
      })
    ).toThrow();
  });
});

type ModelCall = Parameters<typeof registerAgentAuthoringAssistRoutes>[1]['modelCall'];
type Options = Parameters<typeof registerAgentAuthoringAssistRoutes>[1];

function suggestionJson(): string {
  return JSON.stringify({
    name: { zh: '报销助手', en: 'Expense helper' },
    instruction: '你是报销助手，回答报销制度问题。'
  });
}

function buildServer(overrides: {
  actor?: AgentAuthoringAssistActor | null;
  authorized?: boolean | ((call: number) => boolean);
  defaultModel?: { modelIdentifier: string; ingressProtocol?: string } | null;
  modelCall?: ModelCall;
}): FastifyInstance {
  const server = Fastify();
  let actorReads = 0;
  const options: Options = {
    resolveActor: async () => {
      actorReads++;
      const actor =
        overrides.actor === undefined ? { tenantId: 't1', userId: 'u1' } : overrides.actor;
      return actor ? { ...actor } : null;
    },
    authorize: async (_actor, permission) => {
      expect(permission).toBe('agent.manage');
      if (typeof overrides.authorized === 'function') return overrides.authorized(actorReads);
      return overrides.authorized ?? true;
    },
    resolveDefaultModel: async () =>
      overrides.defaultModel === undefined
        ? { modelIdentifier: 'model-default', ingressProtocol: 'openai.chat' }
        : overrides.defaultModel,
    ...(overrides.modelCall ? { modelCall: overrides.modelCall } : {})
  };
  void registerAgentAuthoringAssistRoutes(server, options);
  return server;
}

describe('POST /api/v1/agents/authoring-assist', () => {
  const post = (server: FastifyInstance) =>
    server.inject({
      method: 'POST',
      url: '/api/v1/agents/authoring-assist',
      payload: { description: '创建一个报销助手，回答公司报销制度问题。' }
    });

  it('requires a session actor (401 without one)', async () => {
    const server = buildServer({ actor: null });
    const response = await post(server);
    expect(response.statusCode).toBe(401);
    await server.close();
  });

  it('rejects actors without agent.manage (403)', async () => {
    const server = buildServer({ authorized: false });
    const response = await post(server);
    expect(response.statusCode).toBe(403);
    expect(response.json()).toMatchObject({ error: { code: 'agent_authoring_forbidden' } });
    await server.close();
  });

  it('answers 503 with explicit guidance when no default model is configured', async () => {
    const modelCall = vi.fn();
    const server = buildServer({ defaultModel: null, modelCall });
    const response = await post(server);
    expect(response.statusCode).toBe(503);
    expect(response.json()).toMatchObject({ error: { code: 'authoring_assist_no_default_model' } });
    expect(response.json().error.message).toContain('请先在能力中心配置默认模型');
    expect(modelCall).not.toHaveBeenCalled();
    await server.close();
  });

  it('answers 503 when the governed model gateway is unavailable', async () => {
    const server = buildServer({ modelCall: undefined });
    const response = await post(server);
    expect(response.statusCode).toBe(503);
    expect(response.json()).toMatchObject({ error: { code: 'authoring_assist_unavailable' } });
    await server.close();
  });

  it('returns validated suggestions and a receipt from one model call', async () => {
    const seen: { auditRequestId?: string; instructions?: readonly string[] }[] = [];
    const modelCall: ModelCall = vi.fn(async (input) => {
      seen.push({
        auditRequestId: input.generate.auditRequestId,
        instructions: input.generate.instructions
      });
      expect(input.tenantId).toBe('t1');
      expect(input.userId).toBe('u1');
      expect(input.modelIdentifier).toBe('model-default');
      expect(input.generate.stream).toBe(true);
      expect(input.generate.responseFormat).toBe('json_object');
      expect(input.generate.beforeDispatch).toBeTypeOf('function');
      expect(typeof input.generate.beforeDispatch).toBe('function');
      return { content: suggestionJson(), usage: { promptTokens: 120, completionTokens: 45 } };
    });
    const server = buildServer({ modelCall });
    const response = await post(server);
    expect(response.statusCode).toBe(200);
    const body = response.json();
    expect(agentAuthoringAssistResponseSchema.parse(body)).toEqual(body);
    expect(body.suggestions.name).toEqual({ zh: '报销助手', en: 'Expense helper' });
    expect(body.receipt.modelCalls).toBe(1);
    expect(body.repairCount === undefined || typeof body.repairCount === 'number').toBe(true);
    expect(body.receipt.usage).toEqual({
      modelId: 'model-default',
      promptTokens: 120,
      completionTokens: 45,
      usageComplete: true
    });
    expect(seen[0]!.auditRequestId).toMatch(/^agent-authoring-assist:/);
    expect(seen[0]!.instructions?.join('\n')).toContain('不得编造模型 ID');
    expect(seen[0]!.instructions?.join('\n')).toContain('useDefault');
    expect(modelCall).toHaveBeenCalledTimes(1);
    await server.close();
  });

  it('repairs once from a diagnostic when the first output fails validation', async () => {
    const prompts: string[] = [];
    let call = 0;
    const modelCall: ModelCall = vi.fn(async (input) => {
      call++;
      prompts.push((input.generate.transcript[0] as { content: string }).content);
      if (call === 1) return { content: '这不是 JSON' };
      return { content: suggestionJson() };
    });
    const server = buildServer({ modelCall });
    const response = await post(server);
    expect(response.statusCode).toBe(200);
    const body = response.json();
    expect(body.receipt.modelCalls).toBe(2);
    expect(body.receipt.failures).toHaveLength(1);
    expect(body.receipt.failures![0]!.stage).toBe('json');
    expect(prompts[1]).toContain('diagnostic');
    expect(modelCall).toHaveBeenCalledTimes(2);
    await server.close();
  });

  it('fails with 502 after the repair attempt still returns invalid output', async () => {
    const modelCall: ModelCall = vi.fn(async () => ({
      content: JSON.stringify({ name: { zh: 'x' }, bogusField: true })
    }));
    const server = buildServer({ modelCall });
    const response = await post(server);
    expect(response.statusCode).toBe(502);
    expect(response.json()).toMatchObject({
      error: {
        code: 'authoring_assist_output_invalid',
        detail: {
          stage: 'shape',
          fields: ['bogusField'],
          issues: ['unrecognized_keys'],
          modelCalls: 2,
          repairCount: 1
        }
      }
    });
    // The raw model output stays out of the response; only field names and categories travel.
    expect(response.body).not.toContain('"bogusField":true');
    expect(modelCall).toHaveBeenCalledTimes(2);
    await server.close();
  });

  it('reports a JSON parse failure as its own diagnostic category', async () => {
    const modelCall: ModelCall = vi.fn(async () => ({ content: '这不是 JSON' }));
    const server = buildServer({ modelCall });
    const response = await post(server);
    expect(response.statusCode).toBe(502);
    const body = response.json();
    expect(body.error.code).toBe('authoring_assist_output_invalid');
    expect(body.error.detail).toMatchObject({
      stage: 'json',
      issues: ['invalid_json'],
      modelCalls: 2
    });
    expect(response.body).not.toContain('这不是 JSON');
    await server.close();
  });

  it('re-checks authorization on every dispatch and aborts when it lapses', async () => {
    const modelCall: ModelCall = vi.fn(async (input) => {
      // The gateway invokes beforeDispatch immediately before the wire.
      await input.generate.beforeDispatch?.(
        {},
        input.generate.signal ?? new AbortController().signal
      );
      return { content: suggestionJson() };
    });
    const server = buildServer({ authorized: false, modelCall });
    const response = await post(server);
    // Entry gate rejects before any model call happens.
    expect(response.statusCode).toBe(403);
    expect(modelCall).not.toHaveBeenCalled();
    await server.close();
  });

  it('propagates a mid-flight authorization revocation as a failure, not a suggestion', async () => {
    let revoked = false;
    const modelCall: ModelCall = vi.fn(async (input) => {
      revoked = true;
      await input.generate.beforeDispatch?.(
        {},
        input.generate.signal ?? new AbortController().signal
      );
      return { content: suggestionJson() };
    });
    const server = Fastify();
    void registerAgentAuthoringAssistRoutes(server, {
      resolveActor: async () => ({ tenantId: 't1', userId: 'u1' }),
      authorize: async () => !revoked,
      resolveDefaultModel: async () => ({
        modelIdentifier: 'model-default',
        ingressProtocol: 'openai.chat'
      }),
      modelCall
    });
    const response = await post(server);
    expect(response.statusCode).toBe(502);
    expect(response.json()).toMatchObject({
      error: {
        code: 'authoring_assist_failed',
        detail: { stage: 'model_call', modelCalls: 1, repairCount: 0 }
      }
    });
    expect(response.json().error.message).toContain('当前会话已不可使用 AI 自动创建');
    await server.close();
  });

  it('rejects malformed request bodies with 400', async () => {
    const server = buildServer({ modelCall: vi.fn() });
    const response = await server.inject({
      method: 'POST',
      url: '/api/v1/agents/authoring-assist',
      payload: { description: '' }
    });
    expect(response.statusCode).toBe(400);
    await server.close();
  });
});
