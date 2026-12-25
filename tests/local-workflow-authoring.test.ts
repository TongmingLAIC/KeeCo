import {
  approveLocalToolCall,
  setLocalPluginAvailability
} from './helpers/local-application-permissions.js';
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { expect, it } from 'vitest';
import { callableTools } from '../scripts/acceptance/native-tool-result.mjs';
import type { RunRecord } from '@keeco/agent-runtime';
import { configSchema } from '@keeco/config';
import { WorkflowAuthoringService, openSqliteAgentPlatformStore } from '@keeco/agent-platform';
import { startPersonalLocal } from './helpers/warm-personal-local.js';

it('authors an optional workflow through authorized session calls, audit and isolated SQLite recovery', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-local-workflow-'));
  let host: Awaited<ReturnType<typeof startPersonalLocal>> | undefined;
  let operation = 'create';
  let argumentsForCall: Record<string, unknown> = { displayName: 'Optional isolated workflow' };
  let beforeToolCall: (() => Promise<void>) | undefined;
  const errors: string[] = [];
  const observed: string[][] = [];
  const receipts: string[] = [];
  const wire = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString()) as {
      stream?: boolean;
      tools?: { function: { name: string } }[];
      messages: { role: string; tool_call_id?: string; content?: string }[];
    };
    errors.push(
      ...body.messages
        .filter(
          (m) =>
            m.role === 'tool' &&
            (m.content?.startsWith('[tool_error: true]') || m.content?.startsWith('Error:'))
        )
        .map((m) => m.content!)
    );
    observed.push(callableTools(body).map((t) => t.function.name));
    receipts.push(...body.messages.filter((m) => m.role === 'tool').map((m) => m.content ?? ''));
    const done = body.messages.some(
      (m) => m.role === 'tool' && m.tool_call_id === `work-${operation}`
    );
    const tool = callableTools(body).find(
      (t) => t.function.name.includes('workflow') && t.function.name.endsWith(`_${operation}`)
    );
    if (tool && !done && beforeToolCall) {
      const hook = beforeToolCall;
      beforeToolCall = undefined;
      await hook();
    }
    const discover = callableTools(body).find((t) => t.function.name === 'tools_load');
    const call = !done && (tool ?? discover);
    const fn = call
      ? {
          name: call.function.name,
          arguments: JSON.stringify(
            tool ? argumentsForCall : { names: [`workflow-authoring.${operation}`] }
          )
        }
      : undefined;
    const toolCalls = fn
      ? [
          {
            index: 0,
            id: tool ? `work-${operation}` : `discover-${operation}`,
            type: 'function',
            function: fn
          }
        ]
      : undefined;
    const usage = { prompt_tokens: 6, completion_tokens: 3, total_tokens: 9 };
    if (!body.stream) {
      response.setHeader('content-type', 'application/json');
      response.end(
        JSON.stringify({
          choices: [
            {
              message: {
                role: 'assistant',
                content: toolCalls ? null : '草稿处理完成，尚未运行或发布。',
                ...(toolCalls ? { tool_calls: toolCalls } : {})
              },
              finish_reason: toolCalls ? 'tool_calls' : 'stop'
            }
          ],
          usage
        })
      );
    } else {
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.end(
        `data: ${JSON.stringify({ choices: [{ index: 0, delta: toolCalls ? { tool_calls: toolCalls } : { content: '草稿处理完成，尚未运行或发布。' }, finish_reason: null }] })}\n\ndata: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: toolCalls ? 'tool_calls' : 'stop' }], usage })}\n\ndata: [DONE]\n\n`
      );
    }
  });
  await new Promise<void>((resolve) => wire.listen(0, '127.0.0.1', resolve));
  const config = configSchema.parse({
    personal: {
      dataRoot: root,
      externalAgents: {
        codex: null,
        claudeCode: null,
        opencode: null,
        zcode: null,
        workbuddy: null
      }
    },
    artifacts: { directory: join(root, 'attachments') },
    identity: {
      mode: 'local-default',
      localOrigin: 'http://127.0.0.1',
      cookieName: 'isolated_workflow_authoring'
    },
    logging: { level: 'silent' }
  });
  const key = randomBytes(32);
  const options = {
    admissionRuns: true,
    hostKey: {
      id: 'isolated-workflow',
      state: async () => 'available' as const,
      current: async () => ({ keyId: 'isolated-workflow', key }),
      historical: async () => null,
      close: async () => {}
    }
  };
  try {
    host = await startPersonalLocal(config, options);
    const login = await host.owners.bootstrap({
      ip: '127.0.0.1',
      userAgent: 'isolated-workflow'
    });
    const headers = {
      host: '127.0.0.1',
      origin: 'http://127.0.0.1',
      cookie: `${config.identity.cookieName}=${login.token}`
    };
    const api = async (method: 'GET' | 'POST', url: string, payload?: object, status = 200) => {
      const response = await host!.app.inject({
        method,
        url,
        headers,
        ...(payload ? { payload } : {})
      });
      expect(response.statusCode, response.body).toBe(status);
      return response.json();
    };
    await setLocalPluginAvailability(host, headers, login.owner.ownerId, 'sessions', [
      'sessions.create',
      'sessions.send',
      'sessions.read'
    ]);
    const provider = await api(
      'POST',
      '/api/v1/model-providers?scope=own',
      {
        providerKey: 'workflow-fixture',
        name: 'Workflow fixture',
        baseUrl: `http://127.0.0.1:${(wire.address() as { port: number }).port}/v1`,
        apiKey: 'isolated-only'
      },
      201
    );
    const model = await api(
      'POST',
      '/api/v1/models?scope=own',
      {
        providerId: provider.data.id,
        modelId: 'fixture',
        name: 'Fixture',
        upstreamModelId: 'fixture',
        protocol: 'openai.chat',
        contextLength: 32768,
        maxOutputTokens: 512
      },
      201
    );
    await api('POST', '/api/self/v1/models/default', { defaultModelId: model.data.id });
    const required = [
      ...['create', 'patch', 'check', 'snapshot', 'catalog'].map((op) => `workflow-authoring.${op}`)
    ];
    const capabilities = (
      await api('GET', '/api/v1/account/permission-activity')
    ).capabilities.filter((c: { id: string }) => required.includes(c.id));
    expect(capabilities).toHaveLength(required.length);
    const service = new WorkflowAuthoringService(
      await openSqliteAgentPlatformStore(host.runtime.context.sqliteDatabase)
    );
    let tenantId = '';
    const execute = async (op: string, args: Record<string, unknown>) => {
      operation = op;
      argumentsForCall = args;
      const draft = await api('POST', '/api/v1/session-drafts', {}, 201);
      const turn = await api(
        'POST',
        '/api/v1/session-inputs',
        {
          submissionToken: draft.submissionToken,
          kind: 'advance',
          text: `在当前会话${op}可选工作流草稿，仅保存和检查，不发布。`
        },
        202
      );
      let lastRun: RunRecord | null = null;
      for (let i = 0; i < 1000; i++) {
        const row = (
          await host!.runtime.context.sqliteDatabase.query(
            'SELECT id FROM agent_runs WHERE session_id=? ORDER BY created_at DESC LIMIT 1',
            [turn.sessionId]
          )
        ).rows[0];
        lastRun = row ? await host!.runs!.store.getRun(String(row.id)) : null;
        if (lastRun) {
          tenantId = lastRun.tenantId;
          if (lastRun.status === 'running')
            await approveLocalToolCall(host!, headers, lastRun.id, `workflow-authoring.${op}`);
          if (['succeeded', 'failed', 'canceled'].includes(lastRun.status)) break;
        }
        await new Promise((resolve) => setTimeout(resolve, 30));
      }
      expect(lastRun?.status, JSON.stringify({ failure: lastRun?.failure, errors })).toBe(
        'succeeded'
      );
      const calls = (
        await host!.runtime.context.sqliteDatabase.query(
          'SELECT provider_or_tool, dispatch_state, intent, receipt FROM agent_call_correlations WHERE run_id=? AND kind=?',
          [lastRun!.id, 'tool']
        )
      ).rows;
      const called = calls.find((c) => c.provider_or_tool === `workflow-authoring.${op}`);
      expect(called, JSON.stringify({ calls, observed, receipts, errors })).toBeDefined();
      const receipt = JSON.parse(String(called!.receipt));
      const intent = JSON.parse(String(called!.intent));
      expect(called!.dispatch_state).toBe('completed');
      expect(receipt.outcome, JSON.stringify(receipt)).toBe('succeeded');
      expect(intent.executionPin.capability).toBe(`workflow-authoring.${op}`);
      return receipt;
    };
    await execute('create', { displayName: 'Optional isolated workflow' });
    const [workflow] = await service.listWorkflows(tenantId);
    expect(workflow!.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7/);
    const catalog = await api('POST', '/api/v1/session-catalog/search', {
      kinds: ['workflow', 'model']
    });
    expect(catalog.items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: 'workflow',
          id: workflow!.id,
          status: 'listed',
          workflow: expect.objectContaining({ releaseStatus: 'not_released', installed: false })
        }),
        expect.objectContaining({
          kind: 'model',
          id: model.data.id,
          status: 'ready',
          model: expect.objectContaining({ protocols: ['openai.chat'], contextLength: 32768 })
        })
      ])
    );
    expect(JSON.stringify(catalog)).not.toContain('isolated-only');
    await execute('patch', {
      id: workflow!.id,
      expectedVersion: 1,
      operations: [{ op: 'describe', description: 'Only used when the Agent benefits.' }]
    });
    const check = await execute('check', { id: workflow!.id });
    expect(JSON.stringify(check.result)).toContain('"compiled":true');
    expect(JSON.stringify(check.result)).toContain('"executionStatus":"not_run"');
    expect(errors).toEqual([]);
    expect(await service.listRevisions(tenantId, workflow!.id)).toEqual([]);
    const beforePatch = await service.getDraft(tenantId, workflow!.id);
    beforeToolCall = async () => {
      await host!.runtime.context.sqliteDatabase.query(
        "INSERT INTO account_capability_settings(owner_id,executor_key,capability,enabled,revision,mode,updated_at) VALUES (?,'system:keeco','workflow-authoring.patch',0,1,'deny',?)",
        [login.owner.ownerId, new Date().toISOString()]
      );
    };
    await execute('patch', {
      id: workflow!.id,
      expectedVersion: beforePatch.version,
      operations: [
        { op: 'describe', description: 'A legacy deny cannot stop this authorized edit.' }
      ]
    });
    expect(beforeToolCall).toBeUndefined();
    const saved = await service.getDraft(tenantId, workflow!.id);
    expect(saved.version).toBe(beforePatch.version + 1);

    const originalHost = host;
    host = undefined;
    await originalHost.close();
    host = await startPersonalLocal(config, options);
    const restored = new WorkflowAuthoringService(
      await openSqliteAgentPlatformStore(host.runtime.context.sqliteDatabase)
    );
    expect(await restored.getDraft(tenantId, workflow!.id)).toEqual(saved);
  } finally {
    await host?.close();
    await new Promise<void>((resolve) => wire.close(() => resolve()));
    await rm(root, { recursive: true, force: true });
  }
}, 120_000);
