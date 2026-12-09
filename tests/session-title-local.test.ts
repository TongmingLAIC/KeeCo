import { createServer, type ServerResponse } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { newEntityId } from '@keeco/ids';
import { configSchema } from '@keeco/config';
import { ProviderCredentialResolver } from '@keeco/model-gateway';
import { SessionTitleGeneration } from '@keeco/execution-plane';
import { startPersonalLocal } from './helpers/warm-personal-local.js';
import { setHostPluginEnabled, hostPluginBinding } from './helpers/host-plugin.js';

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

async function fixture(reply: () => Promise<string>) {
  const titleCalls: unknown[] = [];
  // Test-only transparent observation of the EXISTING public generate
  // (root 2026-11-01 correction A): the wrap invokes the exact original
  // implementation with the original this/args and only captures the actual
  // returned Promise. generate settles only after the original publication,
  // so awaiting it proves the job completed — including a refused publication
  // — without replacing any model result, authorization decision, or private
  // job state. Restored in cleanup; tests never overlap.
  type TitleGenerate = typeof SessionTitleGeneration.prototype.generate;
  const originalGenerate: TitleGenerate = SessionTitleGeneration.prototype.generate;
  const titleJobs: { sessionId: string; promise: Promise<unknown> }[] = [];
  SessionTitleGeneration.prototype.generate = function (
    this: SessionTitleGeneration,
    ...args: Parameters<TitleGenerate>
  ) {
    const promise = originalGenerate.apply(this, args);
    titleJobs.push({ sessionId: args[1]!, promise });
    return promise;
  } as TitleGenerate;
  cleanup.push(async () => {
    SessionTitleGeneration.prototype.generate = originalGenerate;
  });
  const wire = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
        stream?: boolean;
        messages?: { role: string; content: unknown }[];
      };
      const title = body.messages?.some(
        (m) => m.role === 'system' && String(m.content).includes('You name conversations.')
      );
      const answer = (text: string, target: ServerResponse) => {
        const choice = {
          index: 0,
          message: { role: 'assistant', content: text },
          finish_reason: 'stop'
        };
        if (body.stream) {
          target.writeHead(200, { 'content-type': 'text/event-stream' });
          target.write(
            `data: ${JSON.stringify({ id: 'protocol-response', object: 'chat.completion.chunk', choices: [{ index: 0, delta: { role: 'assistant', content: text }, finish_reason: null }] })}\n\n`
          );
          target.end(
            `data: ${JSON.stringify({ id: 'protocol-response', object: 'chat.completion.chunk', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`
          );
        } else {
          target.writeHead(200, { 'content-type': 'application/json' });
          target.end(
            JSON.stringify({
              id: 'protocol-response',
              object: 'chat.completion',
              choices: [choice],
              usage: { prompt_tokens: 8, completion_tokens: 4, total_tokens: 12 }
            })
          );
        }
      };
      if (title) {
        titleCalls.push(body);
        void reply().then(
          (text) => answer(text, response),
          () => {
            response.writeHead(503, { 'content-type': 'application/json' });
            response.end(JSON.stringify({ error: { message: 'isolated provider failure' } }));
          }
        );
      } else answer('正文回答', response);
    });
  });
  await new Promise<void>((done) => wire.listen(0, '127.0.0.1', done));
  cleanup.push(async () => {
    wire.closeAllConnections();
    await new Promise<void>((done) => wire.close(() => done()));
  });
  const address = wire.address();
  if (!address || typeof address === 'string') throw Error('provider failed to bind');
  const directory = await mkdtemp(join(tmpdir(), 'keeco-title-local-'));
  cleanup.push(() => rm(directory, { recursive: true, force: true }));
  const key = randomBytes(32);
  const config = configSchema.parse({
    identity: {
      mode: 'local-default',
      localOrigin: 'http://127.0.0.1',
      cookieName: `title_${randomBytes(5).toString('hex')}`
    },
    personal: { dataRoot: join(directory, 'data') },
    artifacts: { directory: join(directory, 'attachments') },
    logging: { level: 'silent' }
  });
  const options = {
    admissionRuns: true,
    hostKey: {
      id: 'isolated-title',
      state: async () => 'available' as const,
      current: async () => ({ keyId: 'isolated-title', key }),
      historical: async () => null,
      close: async () => {}
    }
  };
  let host = await startPersonalLocal(config, options);
  cleanup.push(async () => {
    await host.close();
  });
  const boot = await host.owners.bootstrap({ ip: '127.0.0.1', userAgent: 'isolated-title' });
  const headers = {
    host: '127.0.0.1',
    origin: 'http://127.0.0.1',
    cookie: `${config.identity.cookieName}=${boot.token}`
  };
  // /api/v1/me is the local-owner view: no root account id, the trusted
  // identity facts come from scope (and the bootstrap owner). Assert the real
  // shape instead of assuming a cloud-account `id` that no longer exists.
  const me = (await host.app.inject({ method: 'GET', url: '/api/v1/me', headers })).json();
  expect(me.kind).toBe('local-owner');
  expect(me.scope).toEqual({ tenantId: boot.owner.tenantId, userId: boot.owner.userId });
  const setupUserId = me.scope.userId;
  const catalog = host.runtime.context.personalLocalModelCatalog.catalog;
  const providerId = newEntityId(),
    modelId = newEntityId();
  await catalog.createProvider({
    id: providerId,
    tenantId: boot.owner.tenantId,
    providerKey: 'isolated-title',
    name: 'Title protocol stand-in',
    baseUrl: `http://127.0.0.1:${address.port}`,
    credentialRef: new ProviderCredentialResolver(await host.secrets!.box()).seal(
      'isolated-provider-key'
    ),
    rpmLimit: null,
    tpmLimit: null,
    spendLimitMicros: null,
    status: 'active',
    ownerUserId: null
  });
  await catalog.createModel({
    id: modelId,
    tenantId: boot.owner.tenantId,
    providerId,
    ownerUserId: null,
    modelId: 'isolated-title-model',
    legacyModelIds: [],
    upstreamModelId: 'isolated-title-model',
    upstreamModelName: null,
    baseModelName: null,
    name: 'Title protocol stand-in',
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
  await catalog.createManualRoute({
    tenantId: boot.owner.tenantId,
    modelCatalogId: modelId,
    providerId,
    upstreamModelId: 'isolated-title-model',
    priority: 100,
    weight: 100,
    complianceTags: [],
    protocolCapabilities: null,
    protocol: 'openai.chat',
    status: 'enabled'
  });
  await catalog.setCatalogDefault(boot.owner.tenantId, modelId, setupUserId);
  const read = async (sessionId: string) => {
    const response = await host.app.inject({
      method: 'GET',
      url: `/api/v1/sessions/${sessionId}`,
      headers
    });
    expect(response.statusCode).toBe(200);
    return response.json().session as {
      id: string;
      title: string;
      revision: number;
      mainRunId: string | null;
    };
  };
  const send = async (sessionId?: string) => {
    const draft = await host.app.inject({ method: 'POST', url: '/api/v1/session-drafts', headers });
    expect(draft.statusCode).toBe(201);
    const response = await host.app.inject({
      method: 'POST',
      url: '/api/v1/session-inputs',
      headers,
      payload: {
        submissionToken: draft.json().submissionToken,
        kind: 'advance',
        text: '帮我整理季度复盘计划',
        ...(sessionId ? { sessionId } : {})
      }
    });
    expect([200, 202]).toContain(response.statusCode);
    return response.json().sessionId as string;
  };
  const rename = async (sessionId: string, title: string) => {
    const session = await read(sessionId);
    const response = await host.app.inject({
      method: 'PATCH',
      url: `/api/v1/sessions/${sessionId}`,
      headers,
      payload: { title, expectedRevision: session.revision }
    });
    expect(response.statusCode).toBe(200);
  };
  return {
    read,
    send,
    rename,
    titleCalls,
    headers,
    setPolicy: async (policy: object) => {
      await host.runtime.context.sqliteDatabase.query(
        'INSERT INTO gateway_security_policies(tenant_id,policy) VALUES(?,?) ON CONFLICT(tenant_id) DO UPDATE SET policy=excluded.policy',
        [boot.owner.tenantId, JSON.stringify(policy)]
      );
    },
    disableSessions: async () => {
      const sessions = await hostPluginBinding(host, 'sessions');
      await setHostPluginEnabled(host, sessions.installationId, false);
    },
    // Trusted test-side observation under the ORIGINAL owner scope (root
    // 2026-11-01): /api/v1/me is the local-owner view with no root tenantId
    // field — reading `.json().tenantId` bound undefined into SQLite params.
    // Use the verified boot.owner scope instead.
    ownerTenantId: boot.owner.tenantId,
    trustedRead: async (sessionId: string) =>
      host.runtime.context.personalLocalSessions.store.getSession(
        { tenantId: boot.owner.tenantId },
        sessionId
      ),
    // Await the ACTUAL generation job(s) for one session. A missing capture is
    // a failure, never success: the observer must have seen the original job.
    awaitTitleJob: async (sessionId: string) => {
      const jobs = titleJobs.filter((job) => job.sessionId === sessionId);
      expect(jobs.length).toBeGreaterThan(0);
      await Promise.all(jobs.map((job) => job.promise));
      return jobs.length;
    },
    renamedEvents: async (sessionId: string) => {
      const events = await host.runtime.context.personalLocalSessions.store.listEvents(
        { tenantId: boot.owner.tenantId },
        sessionId,
        { afterSeq: -1 }
      );
      return events.events
        .filter((event) => event.type === 'session.renamed')
        .map((event) => event.payload as { title: string; source: string });
    },
    host: () => host,
    restart: async () => {
      await host.close();
      host = await startPersonalLocal(config, options);
    }
  };
}

describe('shared automatic title through the SQLite HTTP composition', () => {
  it('applies durable DLP to both titles and messages and retries after the resource policy permits them', async () => {
    const h = await fixture(async () => '季度复盘计划');
    await h.setPolicy({
      dlpEnabled: true,
      dlpRules: [{ name: 'isolated', kind: 'contains', pattern: '季度复盘' }]
    });
    const id = await h.send();
    await expect
      .poll(
        async () => {
          const runId = (await h.read(id)).mainRunId;
          return runId ? (await h.host().runs!.store.getRun(runId))?.status : null;
        },
        { timeout: 10_000 }
      )
      .toBe('failed');
    expect(h.titleCalls).toHaveLength(0);
    expect((await h.read(id)).title).toBe('新的会话');
    await h.restart();
    // Assert the real local-owner scope after restart and read the policy
    // under it — the old root `.json().tenantId` field no longer exists and
    // bound undefined as the catalog's first parameter (root 2026-11-01).
    const meAfterRestart = (
      await h.host().app.inject({ method: 'GET', url: '/api/v1/me', headers: h.headers })
    ).json();
    expect(meAfterRestart.kind).toBe('local-owner');
    expect(meAfterRestart.scope.tenantId).toBe(h.ownerTenantId);
    expect(
      (
        await h
          .host()
          .runtime.context.personalLocalModelCatalog.catalog.getSecurityPolicy(h.ownerTenantId)
      ).dlpEnabled
    ).toBe(true);
    await h.setPolicy({});
    await h.send(id);
    await expect.poll(async () => (await h.read(id)).title).toBe('季度复盘计划');
  });
  it('retries on a later send when the model leaves the default title unchanged', async () => {
    let title = '新的会话';
    const h = await fixture(async () => title);
    const id = await h.send();
    await expect.poll(() => h.titleCalls.length).toBe(1);
    await expect.poll(async () => (await h.read(id)).mainRunId).not.toBeNull();
    title = '季度复盘计划';
    await h.send(id);
    await expect.poll(async () => (await h.read(id)).title).toBe(title);
    expect(h.titleCalls).toHaveLength(2);
  });
  it('accepts without waiting, survives run revision changes, and persists title/events across restart', async () => {
    let finish!: (title: string) => void;
    const gate = new Promise<string>((done) => {
      finish = done;
    });
    const h = await fixture(() => gate);
    const id = await h.send();
    await expect.poll(() => h.titleCalls.length).toBe(1);
    expect((await h.read(id)).title).toBe('新的会话');
    await expect.poll(async () => (await h.read(id)).mainRunId).not.toBeNull();
    finish('季度复盘计划');
    await expect.poll(async () => (await h.read(id)).title).toBe('季度复盘计划');
    const list = await h
      .host()
      .app.inject({ method: 'GET', url: '/api/v1/sessions', headers: h.headers });
    expect(list.json().sessions.find((s: { id: string }) => s.id === id).title).toBe(
      '季度复盘计划'
    );
    await h.restart();
    expect((await h.read(id)).title).toBe('季度复盘计划');
    await h.send(id);
    expect(h.titleCalls).toHaveLength(1);
  });

  it('protects a manual rename made while an automatic title is in flight', async () => {
    let finish!: (title: string) => void;
    const gate = new Promise<string>((done) => {
      finish = done;
    });
    const h = await fixture(() => gate);
    const id = await h.send();
    await expect.poll(() => h.titleCalls.length).toBe(1);
    await h.rename(id, '人工确定的标题');
    finish('模型标题');
    await h.restart();
    expect((await h.read(id)).title).toBe('人工确定的标题');
    expect(await h.renamedEvents(id)).toEqual([
      expect.objectContaining({ title: '人工确定的标题', source: 'manual' })
    ]);
  });

  // ---- Task8 §4 final boundary over the real wire -------------------------------

  it('publishes an authorized automatic title observed through the settled job', async () => {
    let finish!: (title: string) => void;
    const gate = new Promise<string>((done) => {
      finish = done;
    });
    const h = await fixture(() => gate);
    const id = await h.send();
    await expect.poll(() => h.titleCalls.length).toBe(1);
    finish('季度复盘计划');
    // Same observation as the refusal cases: the authorized positive proves
    // the observer sees real publication, so a refusal test cannot pass
    // merely because publication was suppressed.
    await h.awaitTitleJob(id);
    expect((await h.trustedRead(id))!.title).toBe('季度复盘计划');
    expect(await h.renamedEvents(id)).toEqual([
      expect.objectContaining({ title: '季度复盘计划', source: 'auto' })
    ]);
    expect(h.titleCalls).toHaveLength(1);
  });

  it('refuses the automatic title when the sessions plugin is disabled while the model answers', async () => {
    let finish!: (title: string) => void;
    const gate = new Promise<string>((done) => {
      finish = done;
    });
    const h = await fixture(() => gate);
    const id = await h.send();
    await expect.poll(() => h.titleCalls.length).toBe(1);
    await h.disableSessions();
    finish('模型标题');
    await h.awaitTitleJob(id);
    expect((await h.trustedRead(id))!.title).toBe('新的会话');
    expect(await h.renamedEvents(id)).toEqual([]);
    expect(h.titleCalls).toHaveLength(1);
  });
});
