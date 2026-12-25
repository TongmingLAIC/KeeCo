import { recordedResultFacts } from '@keeco/plugins/composition/recorded-results';
import { allowedSessionApplication } from './helpers/session-application.js';
import { LocalBootstrapProofs } from '../apps/api/src/local-host-auth.js';
import { Context } from '@keeco/cordis';
import { openTestLocalOwner } from './helpers/local-owner.js';
import { ArtifactService, InMemoryArtifactMetaStore, InMemoryBlobStore } from '@keeco/artifacts';
import { openSqliteStandardPluginStore, StandardPluginService } from '@keeco/plugin-platform';
import { SessionCommandPlugins } from '../apps/api/src/session-command-plugins.js';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { resolvePersonalDataRoot, SqliteDatabase } from '@keeco/storage/local';
import { newEntityId } from '@keeco/ids';
import {
  SessionContextService,
  openSqliteSessionStore,
  type SqlSessionStore
} from '@keeco/session';
import { unavailableSessionRunPorts } from '@keeco/plugins';
import type { LocalRuntimeStatus } from '@keeco/contracts';
import { readLocalReport } from '../apps/api/src/local-file-artifacts.js';
import { REPORT_MEDIA_TYPE } from '@keeco/plugins/research';
import { createLocalHttpApp, mountLocalArtifactRoutes } from '../apps/api/src/app-core.js';
import { createSessionService, sessionRouteOptions } from '../apps/api/src/session-host.js';
import { registerSessionRoutes } from '../apps/api/src/sessions.js';
import type { FastifyInstance } from 'fastify';
import { localSessionAdmission } from './helpers/local-stores.js';

/**
 * Personal-local HTTP base (app-core, interfaces.md §7) — sources only, never
 * executed during development (write-only until A05's unified isolated
 * verification). Fastify inject against a fresh OS-temp SQLite database with
 * the A1 honest run ports: the local-default boundary, the capability
 * projection, the session-cookie gate, and the invariant that a host without
 * a run ledger NEVER reports an accepted submission.
 */

const HOST = '127.0.0.1';
const ORIGIN = `http://${HOST}`;
const COOKIE = 'keeco_session';
let TOKEN: string;
let TENANT: string;
let USER: string;
let OWNER: string;

describe('personal-local HTTP base', () => {
  let directory: string;
  let database: SqliteDatabase;
  let app: FastifyInstance;
  let store: SqlSessionStore;
  const reportMeta = new InMemoryArtifactMetaStore();
  const reportArtifacts = new ArtifactService(reportMeta, new InMemoryBlobStore());
  let allowFileRead = true;
  const automaticRequests: Array<{ modelId: string; userId: string; sessionId: string }> = [];

  const bootstrapProofs = new LocalBootstrapProofs();
  beforeAll(async () => {
    directory = await mkdtemp(join(tmpdir(), 'keeco-local-api-'));
    database = await SqliteDatabase.open(resolvePersonalDataRoot(directory).databaseFile);
    // The production A1 wiring: honest no-ledger ports over the real SQLite
    // adapters, so the refusal under test is the one users will see.
    const runPorts = unavailableSessionRunPorts();
    store = await openSqliteSessionStore(database);
    const admission = localSessionAdmission(database, runPorts.admission);

    const owners = await openTestLocalOwner(database);
    const boot = await owners.bootstrap({ ip: null, userAgent: null });
    TOKEN = boot.token;
    TENANT = boot.owner.tenantId;
    USER = boot.owner.userId;
    OWNER = boot.owner.ownerId;
    const status = (): LocalRuntimeStatus => ({
      mode: 'personal-local',
      stage: 'data',
      capabilities: [
        { domain: 'identity', state: 'available' },
        { domain: 'sessions', state: 'available' },
        { domain: 'execution', state: 'unavailable', reason: 'execution_service_conflict' }
      ]
    });

    const staticRoot = join(directory, 'ui');
    await mkdir(staticRoot);
    await writeFile(join(staticRoot, 'index.html'), '<title>KeeCo</title>');
    app = await createLocalHttpApp({
      bootstrapProofs,
      staticRoot,
      loggingLevel: 'silent',
      host: HOST,
      origin: ORIGIN,
      cookie: { name: COOKIE, secure: false },
      status,
      owners,
      resolveActor: () => owners.current()
    });
    mountLocalArtifactRoutes(app, {
      service: reportArtifacts,
      withReportRead: (_request, actor, id, read) =>
        readLocalReport(
          reportMeta,
          async (_invocation, _actor, capability, args, action) => {
            if (!allowFileRead || capability !== 'files.read' || args['id'] !== id)
              throw Object.assign(new Error('read denied'), { statusCode: 403 });
            return action();
          },
          {
            kind: 'human',
            principal: {
              kind: 'local-owner',
              ownerId: OWNER,
              deviceId: boot.owner.deviceId,
              scope: actor,
              proof: { kind: 'loopback', channel: 'loopback', verifiedAt: new Date().toISOString() }
            }
          },
          actor,
          id,
          read
        )
    });
    const context = new SessionContextService({
      recordedResults: recordedResultFacts,
      store,
      admission,
      runs: { getRun: async () => null }
    });
    const commandRoot = new Context();
    const commandPlugins = new SessionCommandPlugins(commandRoot);
    commandPlugins.setService(
      new StandardPluginService(
        await openSqliteStandardPluginStore(database, async (tenantId) => ({
          kind: 'enterprise',
          id: tenantId
        })),
        {
          artifacts: new ArtifactService(new InMemoryArtifactMetaStore(), new InMemoryBlobStore()),
          authority: { authorize: async () => true },
          owners: { 'session-command': commandPlugins }
        }
      )
    );
    app.addHook('onClose', () => commandRoot.fiber.dispose());
    registerSessionRoutes(
      app,
      sessionRouteOptions(
        { workspaceId: 'ws-1', actor: (request) => request.localActor ?? null },
        {
          service: createSessionService(app, {
            application: allowedSessionApplication,
            commandPlugins,
            store,
            admission
          }),
          application: allowedSessionApplication,
          commandPlugins,
          store,
          admission,
          context,
          compactAutomatically: async (input) => {
            automaticRequests.push(input);
            return { status: 'unchanged' };
          }
        }
      )
    );
    await app.ready();
  });

  afterAll(async () => {
    await app?.close().catch(() => undefined);
    await database?.close().catch(() => undefined);
    if (directory) await rm(directory, { recursive: true, force: true });
  });

  it('redirects local documentation links to the standalone site', async () => {
    const page = await app.inject({ url: '/docs/app/changelog', headers: { host: HOST } });
    expect(page.statusCode).toBe(302);
    expect(page.headers.location).toBe('https://keeco.ac.cn/docs/app/changelog');
  });

  it('admits previews and downloads of the owner’s published reports through file authorization', async () => {
    const headers = { host: HOST, cookie: `${COOKIE}=${TOKEN}` };
    const publish = async (idempotencyKey: string) =>
      (
        await reportArtifacts.put({
          tenantId: TENANT,
          createdBy: USER,
          name: 'report.html',
          mediaType: REPORT_MEDIA_TYPE,
          idempotencyKey,
          content: (async function* () {
            yield Buffer.from('<h1>Report</h1>');
          })()
        })
      ).record.id;
    const id = await publish(`research-report:${USER}:example`);
    const internalId = await publish('another-producer');
    for (const mode of ['preview', 'download']) {
      const url = `/api/v1/reports/${id}/${mode}`;
      expect((await app.inject({ url, headers: { host: HOST } })).statusCode).toBe(401);
      const report = await app.inject({ url, headers });
      expect(report.statusCode).toBe(200);
      expect(report.body).toBe('<h1>Report</h1>');
      expect(report.headers['content-disposition']).toContain(
        mode === 'preview' ? 'inline' : 'attachment'
      );
      expect(report.headers['content-security-policy']).toContain('sandbox');
      expect(
        (await app.inject({ url: `/api/v1/reports/${internalId}/${mode}`, headers })).statusCode
      ).toBe(404);
      allowFileRead = false;
      try {
        expect((await app.inject({ url, headers })).statusCode).toBe(403);
      } finally {
        allowFileRead = true;
      }
    }
  });

  it('serves the sandboxed HTML preview to the signed-in desktop session', async () => {
    const url = '/api/self/v1/files/render-html';
    const frame = await app.inject({ url, headers: { host: HOST, cookie: `${COOKIE}=${TOKEN}` } });
    expect(frame.statusCode).toBe(200);
    expect(frame.headers['content-type']).toContain('text/html');
    expect(frame.headers['content-security-policy']).toContain('sandbox allow-scripts');
    expect(frame.body).toContain('keeco-html-ready');
    expect((await app.inject({ url, headers: { host: HOST } })).statusCode).toBe(401);
  });

  it('serves the SPA with the same defensive headers as the Web entry', async () => {
    // Without helmet the loopback origin answered every page with no CSP, no
    // MIME-sniffing guard and no frame policy. These headers are the baseline
    // the Web composition root (app.ts) already ships.
    const page = await app.inject({ url: '/', headers: { host: HOST } });
    expect(page.statusCode).toBe(200);
    expect(page.body).toBe('<title>KeeCo</title>');
    const probe = await app.inject({ method: 'HEAD', url: '/', headers: { host: HOST } });
    expect(probe.statusCode).toBe(200);
    expect(probe.headers['content-type']).toBe(page.headers['content-type']);
    expect(probe.body).toBe('');
    expect(page.headers['content-security-policy']).toContain("default-src 'self'");
    expect(page.headers['content-security-policy']).toContain("script-src 'self'");
    expect(page.headers['content-security-policy']).not.toContain("'unsafe-eval'");
    expect(page.headers['x-content-type-options']).toBe('nosniff');
    expect(page.headers['x-frame-options']).toBe('SAMEORIGIN');
    expect(page.headers['referrer-policy']).toBe('no-referrer');
    // HSTS is intentionally absent: the Node origin is plain HTTP.
    expect(page.headers['strict-transport-security']).toBeUndefined();
  });

  it('opens local Web directly with the same owner and session contract as desktop', async () => {
    const bootstrap = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/local-host',
      headers: { host: HOST, origin: ORIGIN, 'x-keeco-local-bootstrap': '1' }
    });
    expect(bootstrap.statusCode).toBe(200);
    expect(bootstrap.json()).toMatchObject({ kind: 'local-owner', ownerId: OWNER });
    const cookie = String(bootstrap.headers['set-cookie']).split(';')[0]!;
    const headers = { host: HOST, origin: ORIGIN, cookie };
    expect((await app.inject({ url: '/api/v1/sessions', headers })).statusCode).toBe(200);
    const resumed = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/local-host',
      headers: { ...headers, 'x-keeco-local-bootstrap': '1' }
    });
    expect(resumed.json()).toEqual(bootstrap.json());
    expect(resumed.headers['set-cookie']).toBeUndefined();
    // No desktop-issued tickets or approval endpoints remain.
    for (const action of ['authorize', 'exchange', 'revoke']) {
      expect(
        (await app.inject({ method: 'POST', url: `/api/v1/auth/browser/${action}`, headers }))
          .statusCode
      ).toBe(404);
    }
  });

  it('migrates a retired browser cookie without changing the owner or requiring desktop approval', async () => {
    const response = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/local-host',
      headers: {
        host: HOST,
        origin: ORIGIN,
        'x-keeco-local-bootstrap': '1',
        cookie: `${COOKIE}=browser.legacy-split-cookie`
      }
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ kind: 'local-owner', ownerId: OWNER });
    const cookies = response.headers['set-cookie'] as string[];
    expect(cookies).toHaveLength(2);
    expect(cookies[0]).toContain('Path=/api; HttpOnly; SameSite=Strict; Max-Age=0');
    expect(cookies[1]).toContain('Path=/; HttpOnly; SameSite=Strict');
    const cookie = cookies[1]!.split(';')[0]!;
    expect(cookie).not.toContain('browser.');
    expect(
      (await app.inject({ url: '/api/v1/sessions', headers: { host: HOST, cookie } })).statusCode
    ).toBe(200);
  });

  it('mounts context compaction over SQLite, retains history and rejects unauthorized or stale ranges', async () => {
    const scope = { tenantId: TENANT };
    const sessionId = newEntityId();
    await store.createSession({
      ...scope,
      sessionId,
      workspaceId: 'ws-1',
      ownerType: 'human',
      ownerId: USER,
      title: '临时会话',
      now: new Date()
    });
    const sourceId = newEntityId();
    await store.appendEvents(scope, sessionId, [
      {
        eventId: sourceId,
        type: 'agent.message.committed',
        actor: { type: 'service', id: 'test' },
        source: { kind: 'test', id: sourceId, eventId: sourceId },
        payload: { text: '需要保留的原始消息' },
        occurredAt: new Date()
      }
    ]);
    const throughSeq = await store.eventHead(scope, sessionId);
    const headers = { host: HOST, origin: ORIGIN, cookie: `${COOKIE}=${TOKEN}` };
    const response = await app.inject({
      method: 'POST',
      url: `/api/v1/sessions/${sessionId}/context/compact`,
      headers,
      payload: { throughSeq, summaryText: '已确认的要点' }
    });
    expect(response.statusCode).toBe(200);
    const events = (await store.listEvents(scope, sessionId, { afterSeq: -1, limit: 100 })).events;
    expect(events.some((event) => event.eventId === sourceId)).toBe(true);
    expect(events.find((event) => event.type === 'context.compacted')?.payload).toMatchObject({
      summary: '已确认的要点',
      throughSeq
    });
    const stale = await app.inject({
      method: 'POST',
      url: `/api/v1/sessions/${sessionId}/context/compact`,
      headers,
      payload: { throughSeq: throughSeq + 100, summaryText: '无效范围' }
    });
    expect(stale.statusCode).toBe(400);
    const otherSession = newEntityId();
    await store.createSession({
      ...scope,
      sessionId: otherSession,
      workspaceId: 'ws-1',
      ownerType: 'human',
      ownerId: 'another-owner',
      title: '另一会话',
      now: new Date()
    });
    const forbidden = await app.inject({
      method: 'POST',
      url: `/api/v1/sessions/${otherSession}/context/compact`,
      headers,
      payload: { throughSeq: 0, summaryText: '不应写入' }
    });
    expect([403, 404]).toContain(forbidden.statusCode);
  });

  it('exposes the mounted standard command catalog only to authenticated callers', async () => {
    const url = '/api/v1/session-commands/standard';
    expect((await app.inject({ method: 'GET', url, headers: { host: HOST } })).statusCode).toBe(
      401
    );
    const response = await app.inject({
      method: 'GET',
      url,
      headers: { host: HOST, cookie: `${COOKIE}=${TOKEN}` }
    });
    expect(response.statusCode).toBe(200);
    expect(response.json().commands.map((command: { command: string }) => command.command)).toEqual(
      ['/ask', '/plan', '/execute', '/goal', '/compact']
    );
    expect(response.json().reservedCommands).toContain('/permission');
    expect(response.json().commands[0].action).toEqual({ type: 'task-mode', mode: 'ask' });
  });

  it('routes authenticated automatic compaction by selected model and refuses client-supplied summaries', async () => {
    const sessionId = newEntityId();
    await store.createSession({
      tenantId: TENANT,
      sessionId,
      workspaceId: 'ws-1',
      ownerType: 'human',
      ownerId: USER,
      title: '摘要验收',
      now: new Date()
    });
    const headers = { host: HOST, origin: ORIGIN, cookie: `${COOKIE}=${TOKEN}` };
    const result = await app.inject({
      method: 'POST',
      url: `/api/v1/sessions/${sessionId}/context/compact/automatic`,
      headers,
      payload: { modelId: 'selected' }
    });
    expect(result.statusCode).toBe(200);
    expect(result.json()).toEqual({ status: 'unchanged' });
    expect(automaticRequests).toEqual([
      expect.objectContaining({ modelId: 'selected', userId: USER, sessionId })
    ]);
    const rejected = await app.inject({
      method: 'POST',
      url: `/api/v1/sessions/${sessionId}/context/compact/automatic`,
      headers,
      payload: { modelId: 'selected', summaryText: '不接受客户端摘要' }
    });
    expect(rejected.statusCode).toBe(400);
    expect(automaticRequests).toHaveLength(1);
  });

  it('publishes the auth mode and the honest capability projection', async () => {
    const mode = await app.inject({
      method: 'GET',
      url: '/api/public/v1/auth-mode',
      headers: { host: HOST }
    });
    expect(mode.statusCode).toBe(200);
    expect(mode.json()).toEqual({ mode: 'local-host' });

    const status = await app.inject({
      method: 'GET',
      url: '/api/v1/system/local-runtime',
      headers: { host: HOST }
    });
    expect(status.statusCode).toBe(200);
    const body = status.json() as LocalRuntimeStatus;
    expect(body.mode).toBe('personal-local');
    const execution = body.capabilities.find((capability) => capability.domain === 'execution');
    expect(execution?.state).toBe('unavailable');
    expect(execution?.reason).toBe('execution_service_conflict');
  });

  it('rejects the local-default bootstrap outside its origin contract', async () => {
    const forged = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/local-default',
      headers: { host: HOST, origin: 'https://evil.example' }
    });
    expect(forged.statusCode).toBe(403);
  });

  it('bootstraps the host owner, sets the cookie, and gates business routes on it', async () => {
    const bootstrap = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/local-default',
      headers: {
        host: HOST,
        origin: ORIGIN,
        'x-keeco-local-bootstrap': '1',
        'x-keeco-local-proof': bootstrapProofs.issue()
      }
    });
    expect(bootstrap.statusCode).toBe(200);
    expect(bootstrap.json()).toMatchObject({ kind: 'local-owner', ownerId: OWNER });
    expect(bootstrap.json()).not.toHaveProperty('accountId');
    expect(String(bootstrap.headers['set-cookie'])).toContain(COOKIE);

    const anonymous = await app.inject({
      method: 'GET',
      url: '/api/v1/sessions',
      headers: { host: HOST }
    });
    expect(anonymous.statusCode).toBe(401);
    expect(anonymous.json().error.code).toBe('AUTHENTICATION_REQUIRED');

    const dead = await app.inject({
      method: 'GET',
      url: '/api/v1/sessions',
      headers: { host: HOST, cookie: `${COOKIE}=tok-dead-0000000000000000` }
    });
    expect(dead.statusCode).toBe(401);

    const listed = await app.inject({
      method: 'GET',
      url: '/api/v1/sessions',
      headers: { host: HOST, cookie: `${COOKIE}=${TOKEN}` }
    });
    expect(listed.statusCode).toBe(200);
  });

  it('persists drafts but never accepts a submission without an execution service', async () => {
    const draft = await app.inject({
      method: 'POST',
      url: '/api/v1/session-drafts',
      headers: { host: HOST, cookie: `${COOKIE}=${TOKEN}` }
    });
    expect(draft.statusCode).toBe(201);
    const { submissionToken } = draft.json() as { submissionToken: string };
    expect(submissionToken.length).toBeGreaterThanOrEqual(16);

    const submission = await app.inject({
      method: 'POST',
      url: '/api/v1/session-inputs',
      headers: { host: HOST, cookie: `${COOKIE}=${TOKEN}` },
      payload: { submissionToken, kind: 'advance', text: 'hello local host' }
    });
    // The frozen A1 invariant: a host with no run ledger may draft, but must
    // never answer status:'accepted' — the refusal is structured, not faked.
    const acceptedShape = submission.statusCode === 200 || submission.statusCode === 202;
    expect(acceptedShape || submission.json().status === 'accepted').toBe(false);

    // The draft survives the refusal: the token still resolves afterwards.
    const status = await app.inject({
      method: 'GET',
      url: `/api/v1/session-submissions/${submissionToken}`,
      headers: { host: HOST, cookie: `${COOKIE}=${TOKEN}` }
    });
    expect(status.statusCode).toBe(200);
    expect(status.json().status).not.toBe('not_found');
  });
});
