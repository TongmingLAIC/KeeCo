import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { expect, it, vi } from 'vitest';
import { configSchema } from '@keeco/config';
import { modelSemanticDigest } from '@keeco/agent-protocol';
import {
  ProviderCredentialResolver,
  TenantScopeModelAccessPolicy,
  resolveAuthorizedModelById
} from '@keeco/model-gateway';
import type { SessionAutoCompactionInput } from '@keeco/execution-plane';
import { startPersonalLocal } from './helpers/warm-personal-local.js';
import { createLocalSessionAutoCompaction } from '../apps/api/src/local-session-compaction.js';

it('compacts through the SQLite model authority and retains original source on revoked access', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-local-compaction-'));
  let host: Awaited<ReturnType<typeof startPersonalLocal>> | undefined;
  const requests: Record<string, unknown>[] = [];
  let hold = false;
  let closed = false;
  const server = createServer(async (request, response) => {
    let body = '';
    for await (const chunk of request) body += chunk;
    const payload = JSON.parse(body);
    requests.push(payload);
    if (!body.includes('会话历史压缩器')) {
      if (payload.stream) {
        response.writeHead(200, { 'content-type': 'text/event-stream' });
        response.end(
          `data: ${JSON.stringify({ choices: [{ index: 0, delta: { role: 'assistant', content: '继续核对，尚未完成。' }, finish_reason: null }] })}\n\n` +
            `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } })}\n\ndata: [DONE]\n\n`
        );
        return;
      }
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(
        JSON.stringify({
          choices: [
            { message: { role: 'assistant', content: '解析器检查' }, finish_reason: 'stop' }
          ],
          usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 }
        })
      );
      return;
    }
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    if (hold) {
      response.write(': waiting\n\n');
      response.on('close', () => {
        closed = true;
      });
      return;
    }
    response.end(
      `data: ${JSON.stringify({ choices: [{ index: 0, delta: { role: 'assistant', content: '目标：修复解析器。测试失败，尚未发布；继续检查边界。' }, finish_reason: null }] })}\n\n` +
        `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 200, completion_tokens: 30, total_tokens: 230 } })}\n\n` +
        'data: [DONE]\n\n'
    );
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  try {
    const key = randomBytes(32);
    host = await startPersonalLocal(
      configSchema.parse({
        personal: {
          dataRoot: join(root, 'data'),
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
          cookieName: 'isolated_compaction'
        },
        logging: { level: 'silent' }
      }),
      {
        admissionRuns: true,
        hostKey: {
          id: 'compaction-fixture',
          state: async () => 'available',
          current: async () => ({ keyId: 'compaction-fixture', key }),
          historical: async () => null,
          close: async () => {}
        }
      }
    );
    const boot = await host.owners.bootstrap({
      ip: '127.0.0.1',
      userAgent: 'isolated-compaction'
    });
    const headers = {
      host: '127.0.0.1',
      origin: 'http://127.0.0.1',
      cookie: `isolated_compaction=${boot.token}`
    };
    const post = async (url: string, payload: object) => {
      const result = await host!.app.inject({ method: 'POST', url, payload, headers });
      expect(result.statusCode, result.body).toBeLessThan(300);
      return result.json();
    };
    const owner = (
      await host.runtime.context.sqliteDatabase.query(
        'SELECT tenant_id, owner_user_id FROM host_owners WHERE singleton = 1'
      )
    ).rows[0]!;
    const provider = await post('/api/v1/model-providers?scope=own', {
      providerKey: 'compaction',
      name: 'Isolated compaction',
      baseUrl: `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`,
      apiKey: 'fixture-only'
    });
    const model = await post('/api/v1/models?scope=own', {
      providerId: provider.data.id,
      modelId: 'summary',
      name: 'summary',
      upstreamModelId: 'summary',
      protocol: 'openai.chat',
      contextLength: 16384,
      maxOutputTokens: 4096
    });
    const catalog = host.runtime.context.personalLocalModelCatalog.catalog;
    const binding = await resolveAuthorizedModelById(
      catalog,
      new TenantScopeModelAccessPolicy(catalog, async (principal) => [principal]),
      { tenantId: String(owner.tenant_id), userId: String(owner.owner_user_id) },
      model.data.id
    );
    const identifier = 'compaction/summary';
    const persisted = vi.fn(async () => {});
    const input: SessionAutoCompactionInput = {
      principal: {
        tenantId: owner.tenant_id,
        subject: { kind: 'user', id: owner.owner_user_id }
      } as SessionAutoCompactionInput['principal'],
      model: {
        identifier,
        modelCatalogId: model.data.id,
        routeProtocol: binding.route.protocol,
        semanticDigest: modelSemanticDigest({
          identifier,
          modelCatalogId: model.data.id,
          providerId: binding.provider.id,
          routeId: binding.route.id,
          routeProtocol: binding.route.protocol,
          upstreamModelId: binding.route.upstreamModelId,
          providerBaseUrl: binding.provider.baseUrl
        })
      } as SessionAutoCompactionInput['model'],
      snapshot: {
        sections: [
          {
            seq: 1,
            role: 'input',
            text: '修复解析器',
            sourceItemId: null,
            inputId: null,
            runId: null,
            adoptedByRequest: null
          },
          {
            seq: 2,
            role: 'agent',
            text: '测试失败，尚未发布。'.repeat(3000),
            sourceItemId: null,
            inputId: null,
            runId: null,
            adoptedByRequest: null
          },
          {
            seq: 3,
            role: 'input',
            text: '继续检查边界',
            sourceItemId: null,
            inputId: null,
            runId: null,
            adoptedByRequest: null
          }
        ],
        digest: 'isolated-source',
        accounting: {
          inputs: { included: 2, droppedByBudget: 0 },
          agent: { included: 1, droppedByBudget: 0 },
          notices: 0,
          summaries: 0,
          compactedThroughSeq: 0
        }
      },
      prompt: '继续',
      sessionId: 'isolated-session',
      validate: async () => {},
      persist: persisted
    };
    const original = structuredClone(input.snapshot);
    const compact = createLocalSessionAutoCompaction({
      db: host.runtime.context.sqliteDatabase,
      catalog: () => catalog,
      credentials: async () => new ProviderCredentialResolver(await host!.secrets!.box())
    });
    expect(await compact(input)).toMatchObject({ throughSeq: 2, modelId: model.data.id });
    expect(requests.length).toBeGreaterThan(0);
    expect(persisted).toHaveBeenCalledOnce();
    expect(input.snapshot).toEqual(original);
    const count = requests.length;
    await expect(
      compact({
        ...input,
        validate: async () => {
          throw new Error('session_auto_compaction_unauthorized');
        }
      })
    ).rejects.toThrow('session_auto_compaction_unauthorized');
    expect(requests).toHaveLength(count);
    expect(persisted).toHaveBeenCalledOnce();
    hold = true;
    let stopped = false;
    const running = compact({
      ...input,
      validateControl: async () => {
        if (stopped) throw new Error('session_auto_compaction_unauthorized');
      }
    });
    const rejected = expect(running).rejects.toThrow('session_auto_compaction_unauthorized');
    await vi.waitFor(() => expect(requests.length).toBe(count + 1));
    stopped = true;
    await rejected;
    await vi.waitFor(() => expect(closed).toBe(true));
    expect(requests.length).toBe(count + 1);
    expect(persisted).toHaveBeenCalledOnce();
    expect(input.snapshot).toEqual(original);

    // Exercise the real Session execution adapter's control observer, not a caller callback.
    closed = false;
    hold = false;
    await post('/api/self/v1/models/default', { defaultModelId: model.data.id });
    const draft = await post('/api/v1/session-drafts', {});
    const accepted = await post('/api/v1/session-inputs', {
      submissionToken: draft.submissionToken,
      kind: 'advance',
      // Leave room for the first inference and cross the history threshold once a newer turn exists.
      text: '项目测试失败，禁止发布。'.repeat(1250)
    });
    const sessionId = accepted.sessionId;
    const settled = async (seq: number) =>
      vi.waitFor(
        async () => {
          const view = (
            await host!.app.inject({ url: `/api/v1/sessions/${sessionId}`, headers })
          ).json();
          expect(
            view.inputs.find((entry: { inputSeq: number }) => entry.inputSeq === seq)?.status
          ).toBe('processed');
        },
        { timeout: 10_000 }
      );
    await settled(1);
    await post('/api/v1/session-inputs', {
      sessionId,
      submissionToken: (await post('/api/v1/session-drafts', {})).submissionToken,
      kind: 'advance',
      text: '保留最新完整回合'
    });
    await settled(2);
    hold = true;
    closed = false;
    const wireBefore = requests.length;
    const summaries = () =>
      requests
        .slice(wireBefore)
        .filter((value) => JSON.stringify(value).includes('会话历史压缩器'));
    const before = summaries().length;
    const nextDraft = await post('/api/v1/session-drafts', {});
    const advancing = host.app.inject({
      method: 'POST',
      url: '/api/v1/session-inputs',
      headers,
      payload: {
        sessionId,
        submissionToken: nextDraft.submissionToken,
        kind: 'advance',
        text: '继续检查',
        modelId: model.data.id
      }
    });
    await vi.waitFor(() => expect(summaries().length).toBe(before + 1), { timeout: 10_000 });
    const view = (await host.app.inject({ url: `/api/v1/sessions/${sessionId}`, headers })).json();
    await post(`/api/v1/sessions/${sessionId}/controls`, {
      controlToken: 'isolated-compaction-stop',
      action: 'stop',
      expectedControlRevision: view.session.controlRevision,
      scope: 'session'
    });
    await vi.waitFor(() => expect(closed).toBe(true), { timeout: 5_000 });
    expect((await advancing).statusCode).toBeLessThan(500);
    expect(summaries().length).toBe(before + 1);
    expect(
      requests
        .slice(wireBefore)
        .filter(
          (value) =>
            !JSON.stringify(value).includes('会话历史压缩器') &&
            !JSON.stringify(value).includes('You name conversations')
        )
    ).toEqual([]);
    const stoppedView = (
      await host.app.inject({ url: `/api/v1/sessions/${sessionId}`, headers })
    ).json();
    expect(stoppedView.session.stopEpoch).toBeGreaterThan(view.session.stopEpoch);
    expect(
      stoppedView.inputs.find((entry: { inputSeq: number }) => entry.inputSeq === 3)?.targetRunId
    ).toBeNull();
  } finally {
    server.closeAllConnections();
    await host?.close();
    await new Promise<void>((done) => server.close(() => done()));
    await rm(root, { recursive: true, force: true });
  }
});
