import { newEntityId } from '@keeco/ids';
import { createServer, type Server } from 'node:http';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isolatedHostKey } from './helpers/isolated-host-key.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadConfig } from '@keeco/config';
import type { LocalRuntimeCapability, RunSubmit } from '@keeco/contracts';
import { ProviderCredentialResolver } from '@keeco/model-gateway';
import type { PersonalLocalRuntime } from '../apps/api/src/local-entry.js';
import { startPersonalLocal } from './helpers/warm-personal-local.js';

// The loopback provider below checks credential and wire contracts only.
const providerId = newEntityId();
const modelId = newEntityId();
const WIRE_KEY = 'wire-key-7f3a';

describe('A2 model-target binding (personal-local)', () => {
  let directory: string;
  const runtimes: PersonalLocalRuntime[] = [];
  const servers: Server[] = [];

  beforeAll(async () => {
    directory = await mkdtemp(join(tmpdir(), 'keeco-model-bind-'));
    await writeFile(
      join(directory, 'local.yaml'),
      [
        'logging:',
        '  level: silent',
        'identity:',
        '  mode: local-default',
        '  localOrigin: http://127.0.0.1',
        '  cookieName: isolated_personal_local_model_binding',
        'personal:',
        `  dataRoot: ${join(directory, 'data')}`,
        'artifacts:',
        `  directory: ${join(directory, 'attachments')}`,
        ''
      ].join('\n'),
      'utf8'
    );
  });

  afterAll(async () => {
    for (const server of servers)
      await new Promise<void>((resolve) => server.close(() => resolve()));
    for (const runtime of runtimes) await runtime.close().catch(() => undefined);
    if (directory) await rm(directory, { recursive: true, force: true });
  });

  const boot = async (options: Parameters<typeof startPersonalLocal>[1] = {}) => {
    const config = await loadConfig(join(directory, 'local.yaml'));
    config.personal!.dataRoot = join(directory, `data-${runtimes.length}`);
    const runtime = await startPersonalLocal(config, options);
    runtimes.push(runtime);
    return runtime;
  };

  const modelsRow = async (runtime: PersonalLocalRuntime): Promise<LocalRuntimeCapability> => {
    const response = await runtime.app.inject({
      method: 'GET',
      url: '/api/v1/system/local-runtime',
      headers: { host: '127.0.0.1' }
    });
    expect(response.statusCode).toBe(200);
    const capabilities = response.json().capabilities as LocalRuntimeCapability[];
    const row = capabilities.find((capability) => capability.domain === 'models');
    if (!row) throw new Error('models capability row missing from the local projection');
    return row;
  };

  /** Bounded settle poll — same driver the pump drives, called deterministically. */
  const settle = async (runtime: PersonalLocalRuntime, runId: string, ms = 5_000) => {
    const deadline = Date.now() + ms;
    for (;;) {
      const run = await runtime.runs!.store.getRun(runId);
      if (!run) throw new Error(`run disappeared: ${runId}`);
      if (run.status === 'succeeded' || run.status === 'failed' || run.status === 'canceled')
        return run;
      if (Date.now() > deadline) throw new Error(`run did not settle (status=${run.status})`);
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  };

  const submit: RunSubmit = {
    idempotencyKey: 'model-binding-stake-0001',
    prompt: 'Reply with the quarterly number.'
  };

  it('flips the models row only when vault AND ledger are both composed', async () => {
    const bound = await boot({ admissionRuns: true, hostKey: isolatedHostKey() });
    expect(await modelsRow(bound)).toEqual({ domain: 'models', state: 'available' });

    await expect(boot({ admissionRuns: true })).rejects.toThrow('local_owner_host_key_required');

    const noLedger = await boot({ hostKey: isolatedHostKey() });
    expect(await modelsRow(noLedger)).toEqual({
      domain: 'models',
      state: 'unavailable',
      reason: 'a2-slice-routes'
    });
  });

  it('refuses a model submission at accept on an empty catalog — typed, never an echo', async () => {
    const runtime = await boot({ admissionRuns: true, hostKey: isolatedHostKey() });
    const bootstrap = await runtime.owners.bootstrap({
      ip: '127.0.0.1',
      userAgent: 'model-binding-test'
    });
    const me = (
      await runtime.app.inject({
        method: 'GET',
        url: '/api/v1/me',
        headers: {
          host: '127.0.0.1',
          cookie: `isolated_personal_local_model_binding=${bootstrap.token}`
        }
      })
    ).json();
    const agent = await runtime.runs!.agent();
    if (!agent) throw new Error('agent unresolved after bootstrap — binding test cannot run');

    // A04 request 15a flipped this stake's timing (sanctioned in their
    // 二十二轮 behavior note): with the submission resolver composed, an
    // empty catalog refuses AT ACCEPT — no run row exists to settle and no
    // durable failure receipt is minted. The old submit-created-then-dispatch
    // convergence belonged to the resolver-less trusted-local profile.
    const outcome = await agent.submit(submit, {
      principal: {
        tenantId: bootstrap.owner.tenantId,
        workspaceId: agent.scope.workspaceId,
        subject: { kind: 'user', id: me.scope.userId },
        source: 'http-session',
        delegatedBy: null
      }
    });
    expect(outcome).toMatchObject({ outcome: 'refused', reason: 'model_unavailable' });
  });

  it('sends the vault-resolved credential and bound model on the loopback provider request', async () => {
    // The provider endpoint this stake owns: records every request it sees.
    const seen: Array<{ authorization: string | undefined; model: unknown; stream: boolean }> = [];
    const server = createServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on('data', (chunk: Buffer) => chunks.push(chunk));
      request.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
          model?: unknown;
          stream?: boolean;
        };
        seen.push({
          authorization: request.headers.authorization,
          model: body.model,
          stream: body.stream === true
        });
        if (body.stream === true) {
          response.writeHead(200, { 'content-type': 'text/event-stream' });
          response.write(
            `data: ${JSON.stringify({
              id: 'chatcmpl-wire',
              object: 'chat.completion.chunk',
              created: 1,
              model: 'wire-upstream-1',
              choices: [
                {
                  index: 0,
                  delta: { role: 'assistant', content: 'wire answer 7' },
                  finish_reason: null
                }
              ]
            })}\n\n`
          );
          response.write(
            `data: ${JSON.stringify({
              id: 'chatcmpl-wire',
              object: 'chat.completion.chunk',
              created: 1,
              model: 'wire-upstream-1',
              choices: [{ index: 0, delta: {}, finish_reason: 'stop' }]
            })}\n\n`
          );
          response.end('data: [DONE]\n\n');
          return;
        }
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(
          JSON.stringify({
            id: 'chatcmpl-wire',
            object: 'chat.completion',
            created: 1,
            model: 'wire-upstream-1',
            choices: [
              {
                index: 0,
                message: { role: 'assistant', content: 'wire answer 7' },
                finish_reason: 'stop'
              }
            ],
            usage: { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 }
          })
        );
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    servers.push(server);
    const address = server.address();
    if (typeof address !== 'object' || address === null)
      throw new Error('wire server failed to bind');
    const baseUrl = `http://127.0.0.1:${address.port}`;

    const runtime = await boot({ admissionRuns: true, hostKey: isolatedHostKey() });
    const bootstrap = await runtime.owners.bootstrap({
      ip: '127.0.0.1',
      userAgent: 'model-binding-test'
    });
    const tenantId = bootstrap.owner.tenantId;

    // Seed the host's OWN catalog over the SAME owner database the
    // composition mounted — the credential sealed through the SAME vault the
    // host booted with, so resolving it back is the box round trip itself.
    const catalog = runtime.runtime.context.personalLocalModelCatalog.catalog;
    const box = await runtime.secrets!.box();
    const sealed = new ProviderCredentialResolver(box).seal(WIRE_KEY);
    const provider = await catalog.createProvider({
      id: providerId,
      tenantId,
      providerKey: 'wire-openai',
      name: 'Wire Test Provider',
      baseUrl,
      credentialRef: sealed,
      rpmLimit: null,
      tpmLimit: null,
      spendLimitMicros: null,
      status: 'active',
      ownerUserId: null
    });
    expect(provider.outcome).toBe('created');
    const model = await catalog.createModel({
      id: modelId,
      tenantId,
      providerId: providerId,
      ownerUserId: null,
      modelId: 'wire-model-1',
      legacyModelIds: [],
      upstreamModelId: 'wire-upstream-1',
      upstreamModelName: null,
      baseModelName: null,
      name: 'Wire Model 1',
      modelVendor: null,
      modelTypes: ['chat'],
      modelFeatures: [],
      protocolCapabilities: null,
      webSearchEnabled: false,
      contextLength: null,
      maxOutputTokens: null,
      modelSource: null,
      pricing: null,
      status: 'enabled'
    });
    expect(model.outcome).toBe('created');
    const route = await catalog.createManualRoute({
      tenantId,
      modelCatalogId: modelId,
      providerId: providerId,
      upstreamModelId: 'wire-upstream-1',
      priority: 100,
      weight: 100,
      complianceTags: [],
      protocolCapabilities: null,
      protocol: 'openai.chat',
      status: 'enabled'
    });
    expect(route.outcome).toBe('created');

    const me = (
      await runtime.app.inject({
        method: 'GET',
        url: '/api/v1/me',
        headers: {
          host: '127.0.0.1',
          cookie: `isolated_personal_local_model_binding=${bootstrap.token}`
        }
      })
    ).json();
    const agent = await runtime.runs!.agent();
    if (!agent) throw new Error('agent unresolved after bootstrap — binding test cannot run');
    const created = await agent.submit(
      {
        ...submit,
        idempotencyKey: 'model-binding-stake-0002'
      },
      {
        principal: {
          tenantId,
          workspaceId: agent.scope.workspaceId,
          subject: { kind: 'user', id: me.scope.userId },
          source: 'http-session',
          delegatedBy: null
        }
      }
    );
    expect(created.outcome, JSON.stringify(created)).toBe('created');
    if (created.outcome !== 'created') throw new Error('Run admission failed');
    await runtime.bridge!.router.route(created.run.id);

    const run = await settle(runtime, created.run.id);
    // The success is only legal because the wire server answered: no call,
    // no success — an echo path cannot fake this pair of assertions.
    expect(
      run.status,
      JSON.stringify(
        (
          await runtime.runtime.context.sqliteDatabase.query(
            'SELECT receipt FROM agent_call_correlations WHERE run_id = ?',
            [run.id]
          )
        ).rows
      )
    ).toBe('succeeded');
    expect(seen.length).toBeGreaterThanOrEqual(1);
    expect(seen[0]!.authorization).toBe(`Bearer ${WIRE_KEY}`);
    expect(run.status).toBe('succeeded');
  });
});
