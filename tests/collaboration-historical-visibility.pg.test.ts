import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import Fastify from 'fastify';
import websocket from '@fastify/websocket';
import WebSocket from 'ws';
import { Context } from '@keeco/cordis';
import { MonitorService } from '@keeco/monitor';
import { loadConfig } from '@keeco/config';
import { createPool, migrate } from '@keeco/storage';
import { pgSessionStore } from '@keeco/session';
import { CollaborationCompat } from './helpers/retired-api/collaboration-compat.js';
import { registerCollaborationRoutes } from './helpers/retired-api/collaborations.js';
import { registerCollaborationLegacyRoutes } from './helpers/retired-api/collaboration-legacy.js';
import {
  CHANNEL_PROTOCOL,
  RUNTIME_PROTOCOL,
  registerCollaborationWebSockets
} from './helpers/retired-api/collaboration-ws.js';
import { compatPrincipal } from './helpers/compat-principal.js';

const suite = existsSync('.local/test-database.yaml') ? describe : describe.skip;
const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});
const tenant = 'historical-acl';
const handle = 'colb_historical_acl_handle';

async function fixture(
  options: {
    ownerRole?: string;
    ownerStatus?: string;
    memberRole?: string;
    creation?: 'missing' | 'invalid';
  } = {}
) {
  const config = await loadConfig('.local/test-database.yaml');
  if (!config.database) throw new Error('test database missing');
  const schema = `historical_acl_${randomBytes(8).toString('hex')}`;
  const pool = createPool({ ...config.database, schema }, () => {});
  cleanup.push(async () => {
    try {
      await pool.query(`DROP SCHEMA "${schema}" CASCADE`);
    } finally {
      await pool.end();
    }
  });
  // Replay the historical contract before migration 0203 archives its tables and aliases.
  await migrate(pool, 'migrations', schema, { throughVersion: '0202' });
  await pool.query(
    `INSERT INTO collaborations(id,tenant_id,workspace_id,kind,purpose,title,created_at,updated_at)
    VALUES($1,$2,'default','group','general','history',now(),now())`,
    [handle, tenant]
  );
  for (const [id, role, status, day] of [
    ['owner', options.ownerRole ?? 'owner', options.ownerStatus ?? 'active', 2],
    ['member', options.memberRole ?? 'observer', 'active', 1],
    ['editor', 'contributor', 'active', 2],
    ['later-owner', 'owner', 'active', 3],
    ['invited', 'observer', 'invited', 2],
    ['removed', 'observer', 'removed', 2]
  ])
    await pool.query(
      `INSERT INTO collaboration_participants(id,collaboration_id,principal_type,principal_id,role,participant_scope,status,added_by,created_at,updated_at)
    VALUES($1,$2,'human',$1,$3,'collaboration',$4,'owner',$5,$5)`,
      [id, handle, role, status, `2026-01-0${day}T00:00:00Z`]
    );
  if (options.creation !== 'missing')
    await pool.query(
      `INSERT INTO collaboration_events VALUES($1,1,'collaboration.created',$2::jsonb,now())`,
      [handle, JSON.stringify({ ownerId: options.creation === 'invalid' ? 42 : 'owner' })]
    );
  // Hidden rows fill more than a page: filtering must happen before LIMIT.
  await pool.query(
    `INSERT INTO collaboration_events(collaboration_id,seq,type,payload,occurred_at)
    SELECT $1,n,'private.history','{"text":"unlabelled-private"}'::jsonb,now() FROM generate_series(2,505) n`,
    [handle]
  );
  for (const [seq, audience, text] of [
    [506, 'editors', 'editor-only'],
    [507, 'owner', 'owner-only'],
    [508, 'members', 'public'],
    [509, 'bogus', 'invalid-private']
  ] as const)
    await pool.query(
      `INSERT INTO collaboration_events VALUES($1,$2,'run.succeeded',$3::jsonb,now())`,
      [handle, seq, JSON.stringify({ audience, text, runId: 'historical-run' })]
    );
  for (const [seq, audience] of [
    [510, 'members'],
    [511, 'owner'],
    [512, null]
  ] as const) {
    await pool.query(
      `INSERT INTO collaboration_messages(id,collaboration_id,thread_id,seq,type,author_type,author_id,content,created_at)
      VALUES($1,$2,'main',$3,'text','human','owner',$1,now())`,
      [`message-${seq}`, handle, seq]
    );
    await pool.query(
      `INSERT INTO collaboration_events VALUES($1,$2,'message.posted',$3::jsonb,now())`,
      [
        handle,
        seq,
        JSON.stringify({ messageId: `message-${seq}`, ...(audience ? { audience } : {}) })
      ]
    );
  }
  // A message without an event is also owner-only.
  await pool.query(
    `INSERT INTO collaboration_messages(id,collaboration_id,thread_id,seq,type,author_type,author_id,content,created_at)
    VALUES('orphan',$1,'main',513,'text','human','owner','orphan-private',now())`,
    [handle]
  );
  const compat = new CollaborationCompat({ pool, store: pgSessionStore(pool) });
  const app = Fastify();
  app.addHook('onRequest', async (request) => {
    const reader = request.headers['x-test-reader'];
    if (typeof reader === 'string') {
      request.sessionPrincipal = compatPrincipal(tenant, reader);
      request.raw.sessionPrincipal = request.sessionPrincipal;
    }
  });
  await app.register(websocket);
  const monitor = new MonitorService(new Context(), { capacity: 32 });
  registerCollaborationRoutes(app, {
    compat: () => compat,
    monitor,
    kickExecution: () => {},
    defaultTenantId: tenant
  });
  registerCollaborationLegacyRoutes(app, {
    compat: () => compat,
    monitor,
    guard: null,
    defaultTenantId: tenant
  });
  registerCollaborationWebSockets(app, {
    compat,
    monitor,
    kickExecution: () => {},
    tenantId: tenant
  });
  cleanup.push(() => app.close());
  const resolved = await compat.resolve(tenant, handle);
  if (!resolved || resolved.disposition !== 'readonly')
    throw new Error('readonly fixture required');
  return { app, compat, resolved };
}

suite('readonly collaboration audience and authenticated compatibility reads', () => {
  it('filters SQL pages/messages by historical audience and keeps missing metadata with the original owner', async () => {
    const { compat, resolved } = await fixture();
    expect(
      (await compat.events(resolved, { readerId: 'member', limit: 1 })).events.map((e) => e.seq)
    ).toEqual([508]);
    expect(
      (await compat.events(resolved, { readerId: 'editor', after: 505 })).events.map((e) => e.seq)
    ).toEqual([506, 508, 510]);
    expect(
      (await compat.events(resolved, { readerId: 'later-owner', after: 505 })).events.map(
        (e) => e.seq
      )
    ).toEqual([506, 507, 508, 510, 511]);
    expect(
      (await compat.events(resolved, { readerId: 'owner', after: 505 })).events.map((e) => e.seq)
    ).toEqual([506, 507, 508, 509, 510, 511, 512]);
    expect(
      (await compat.messages(resolved, { readerId: 'member' })).map((m) => m.messageId)
    ).toEqual(['message-510']);
    expect(
      (await compat.messages(resolved, { readerId: 'owner', afterSeq: 510 })).map(
        (m) => m.messageId
      )
    ).toEqual(['message-511', 'message-512', 'orphan']);
    for (const readerId of [undefined, 'stranger', 'invited', 'removed']) {
      expect(await compat.events(resolved, { readerId })).toEqual({ events: [], head: 0 });
      expect(await compat.messages(resolved, { readerId })).toEqual([]);
    }
  });

  it.each(['active', 'removed'])(
    'uses immutable creation ownership when the original owner is %s and an earlier observer was promoted',
    async (status) => {
      const { compat, resolved } = await fixture({
        ownerRole: 'observer',
        ownerStatus: status,
        memberRole: 'owner'
      });
      const promoted = await compat.events(resolved, { readerId: 'member', after: 508 });
      expect(promoted.events.map((e) => e.seq)).toEqual([510, 511]);
      expect(await compat.canReadHistoricalSnapshot(resolved, 'member')).toBe(false);
      const original = await compat.events(resolved, { readerId: 'owner', after: 508 });
      expect(original.events.map((e) => e.seq)).toEqual(status === 'active' ? [509, 510, 512] : []);
      expect(
        (await compat.messages(resolved, { readerId: 'member' })).map((m) => m.messageId)
      ).toEqual(['message-510', 'message-511']);
    }
  );

  it.each(['missing', 'invalid'] as const)(
    'fails unlabelled history closed when creation owner evidence is %s',
    async (creation) => {
      const { compat, resolved } = await fixture({ creation });
      expect(
        (await compat.events(resolved, { readerId: 'owner', after: 508 })).events.map((e) => e.seq)
      ).toEqual([510, 511]);
      expect(
        (await compat.messages(resolved, { readerId: 'owner' })).map((m) => m.messageId)
      ).toEqual(['message-510', 'message-511']);
      expect(await compat.canReadHistoricalSnapshot(resolved, 'owner')).toBe(false);
    }
  );

  it('requires principals on both HTTP families and exposes only each member audience', async () => {
    const { app } = await fixture();
    for (const url of [
      '/api/v1/collaborations',
      `/api/v1/collaborations/${handle}`,
      `/api/v1/collaborations/${handle}/messages`,
      `/api/v1/collaborations/${handle}/events`,
      `/api/v1/collaborations/${handle}/events/stream`,
      `/api/v1/collaborations/${handle}/runs`,
      '/api/self/v1/collaborations',
      ...[
        'collaborators',
        'collaboration-events',
        'collaboration-messages',
        'collaboration-runs',
        'collaboration-state',
        'collaboration-run'
      ].map((p) => `/api/self/v1/${p}?collaborationId=${handle}`)
    ])
      expect((await app.inject({ url })).statusCode, url).toBe(401);
    for (const reader of ['member', 'owner']) {
      const headers = { 'x-test-reader': reader };
      const events = await app.inject({
        url: `/api/v1/collaborations/${handle}/events?after=505`,
        headers
      });
      const legacy = await app.inject({
        url: `/api/self/v1/collaboration-events?collaborationId=${handle}&afterSequence=505`,
        headers
      });
      expect(events.statusCode, events.body).toBe(200);
      expect(legacy.statusCode, legacy.body).toBe(200);
      const expected = reader === 'member' ? [508, 510] : [506, 507, 508, 509, 510, 511, 512];
      expect(events.json().events.map((e: { seq: number }) => e.seq)).toEqual(expected);
      expect(legacy.json().data.map((e: { sequence: number }) => e.sequence)).toEqual(expected);
      for (const url of [
        `/api/v1/collaborations/${handle}/messages`,
        `/api/self/v1/collaboration-messages?collaborationId=${handle}&threadId=main`
      ]) {
        const response = await app.inject({ url, headers });
        expect(response.statusCode).toBe(200);
        const messages = response.json().messages ?? response.json().data;
        expect(messages.map((m: { messageId: string }) => m.messageId)).toEqual(
          reader === 'member'
            ? ['message-510']
            : ['message-510', 'message-511', 'message-512', 'orphan']
        );
      }
    }
  });

  it('fails anonymous WS closed and filters historical replay without adding a private run snapshot', async () => {
    const { app, compat } = await fixture();
    const view = vi.spyOn(compat, 'runView').mockResolvedValue({ answer: 'snapshot-private' });
    await app.listen({ host: '127.0.0.1', port: 0 });
    const address = app.server.address();
    if (!address || typeof address === 'string') throw new Error('TCP required');
    for (const protocol of [CHANNEL_PROTOCOL, RUNTIME_PROTOCOL])
      for (const reader of [undefined, 'member', 'owner']) {
        const runtime = protocol === RUNTIME_PROTOCOL;
        const path = runtime
          ? 'collaboration-runtime-channel'
          : `collaboration-channel?collaborationId=${handle}&afterSequence=505`;
        const socket = new WebSocket(
          `ws://127.0.0.1:${address.port}/api/self/v1/${path}`,
          protocol,
          { headers: reader ? { 'x-test-reader': reader } : {} }
        );
        const frames: Record<string, unknown>[] = [];
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(() => {
            socket.terminate();
            reject(new Error('WS replay timeout'));
          }, 5000);
          const finish = () => {
            clearTimeout(timer);
            resolve();
          };
          socket.on('error', (error) => {
            clearTimeout(timer);
            reject(error);
          });
          socket.on('close', (code) => {
            if (!reader) {
              expect(code).toBe(1008);
              finish();
            }
          });
          socket.on('message', (raw) => {
            const frame = JSON.parse(raw.toString()) as Record<string, unknown>;
            frames.push(frame);
            if (runtime && frame.type === 'connection.ready')
              socket.send(
                JSON.stringify({
                  version: 1,
                  kind: 'command',
                  id: 'subscribe',
                  type: 'collaboration.subscribe',
                  scope: 'collaboration',
                  collaborationId: handle,
                  sentAt: new Date().toISOString(),
                  payload: { afterSequence: 505 }
                })
              );
            if (reader && frame.sequence === (reader === 'member' ? 510 : 512)) finish();
          });
        });
        socket.close();
        if (!reader) {
          expect(frames).toEqual([]);
          continue;
        }
        expect(frames.filter((f) => typeof f.sequence === 'number').map((f) => f.sequence)).toEqual(
          reader === 'member' ? [508, 510] : [506, 507, 508, 509, 510, 511, 512]
        );
        if (reader === 'member') expect(JSON.stringify(frames)).not.toContain('snapshot-private');
      }
    expect(view).toHaveBeenCalled();
  });
});
