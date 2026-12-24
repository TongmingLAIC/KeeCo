import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { KernelRefusal } from '@keeco/harness/kernel';
import { newEntityId } from '@keeco/ids';
import { definePlugin, type Call, type Jobs, type Storage } from '@keeco/kernel-api';
import {
  kernelPluginJobsTable,
  kernelPluginRecordsTable,
  type KernelTool,
  type ShippedPlugin
} from '@keeco/plugin-platform/kernel';
import { SqliteDatabase } from '@keeco/storage';
import { schemaMismatches } from '@keeco/storage/driver';
import { openKernelHost, ownerPrincipal } from './helpers/kernel-host.js';

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const packageKey = '@keeco/plugins/conformance';
const shipped: ShippedPlugin = {
  packageKey,
  tables: ['conformance_notes'],
  migrate: (db) =>
    db.migrate('conformance', 1, [
      {
        sql: 'CREATE TABLE conformance_notes (id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, text TEXT)'
      }
    ])
};
const owner = { ownerId: newEntityId(), tenantId: newEntityId(), userId: newEntityId() };

async function open(standing = false) {
  const root = await mkdtemp(join(tmpdir(), 'keeco-kernel-data-'));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const db = await SqliteDatabase.open(join(root, 'host.sqlite'));
  cleanups.push(() => db.close());
  const host = await openKernelHost(db, { owner, shipped });
  cleanups.push(() => host.close());
  let storage!: Storage;
  let jobs!: Jobs;
  const ran: { key: string; payload: unknown; attempt: number; origin: string }[] = [];
  const work = { run: async (_call: Call) => {} };
  const plugin = definePlugin({
    name: 'conformance',
    inject: ['storage', 'jobs'],
    apply(ctx) {
      ({ storage, jobs } = ctx);
      ctx.jobs.define(
        'note.check',
        async (job) => {
          ran.push({
            key: job.key,
            payload: job.payload,
            attempt: job.attempt,
            origin: job.origin
          });
          await work.run(job);
        },
        standing ? { everyMinutes: 60 } : {}
      );
    }
  });
  await host.composition.mount({ name: packageKey, plugin });
  const call = <T>(work: (call: Call) => Promise<T>, source = host.source) =>
    host.kernel.run(packageKey, source, work);
  return { ...host, db, storage, jobs, ran, work, call };
}
const texts = async (db: SqliteDatabase) =>
  (await db.query('SELECT text FROM conformance_notes ORDER BY text')).rows.map(({ text }) => text);

it('keeps the declared tables', async () => {
  const { engine } = await open();
  for (const table of [kernelPluginJobsTable, kernelPluginRecordsTable])
    expect(await schemaMismatches(engine, table)).toEqual([]);
});

it('commits a plugin transaction whole, and only on tables the plugin declares', async () => {
  const { storage, jobs, call, state, db, kernel } = await open();
  const add = (text: string, then: () => Promise<void> = async () => {}) =>
    call((call) =>
      storage.transaction(call, async (sql) => {
        await sql.query(
          `INSERT INTO conformance_notes (id, ${sql.ownerColumn}, text) VALUES (?, ?, ?)`,
          [newEntityId(), sql.owner, text]
        );
        await jobs.schedule(call, { job: 'note.check', key: text, when: { everyMinutes: 5 } });
        await then();
      })
    );
  await add('kept');
  await expect(
    add('thrown', async () => {
      throw new Error('stop');
    })
  ).rejects.toThrow('stop');
  await expect(
    add('revoked', async () => {
      state.enabled = false;
    })
  ).rejects.toMatchObject({ code: 'withdrawn' });
  await expect(add('disabled')).rejects.toMatchObject({ code: 'withdrawn' });
  state.enabled = true;
  expect(await texts(db)).toEqual(['kept']);
  expect((await db.query('SELECT plan_key FROM kernel_plugin_jobs')).rows).toEqual([
    { plan_key: 'kept' }
  ]);

  const query = (sql: string) =>
    call((call) => storage.transaction(call, (tx) => tx.query(sql, [])));
  await query(
    `WITH mine AS (SELECT id, text FROM conformance_notes) SELECT m.id FROM mine m, conformance_notes AS n
      LEFT JOIN (SELECT 'from kernel_plugin_jobs' AS text) x ON x.text IS NOT DISTINCT FROM n.text WHERE m.id = n.id`
  );
  for (const sql of [
    'SELECT * FROM kernel_plugin_jobs',
    'SELECT n.id FROM conformance_notes n, identity_users',
    'SELECT id FROM conformance_notes WHERE id IN (SELECT id FROM identity_users)',
    'DELETE FROM identity_users',
    'UPDATE identity_users SET status = 1',
    'INSERT INTO conformance_notes (id) SELECT id FROM main.identity_users',
    'SELECT id FROM "identity_users"',
    'SELECT 1; SELECT 2',
    'DROP TABLE conformance_notes'
  ])
    await expect(query(sql), sql).rejects.toThrow(/plugin SQL/);

  const kept = await call(async (call) => call);
  await expect(storage.transaction(kept, async () => {})).rejects.toMatchObject({
    code: 'withdrawn'
  });
  await expect(
    kernel.run('@keeco/plugins/other', {} as never, async () => {})
  ).rejects.toMatchObject({ code: 'unavailable' });
});

it('separates and encrypts records by owner, and refuses a stale revision', async () => {
  const { storage, call, source, db } = await open();
  const notes = storage.collection<{ text: string }>('notes');
  const other = {
    ...source,
    principal: ownerPrincipal({ ...owner, ownerId: newEntityId() })
  };
  expect(await call((call) => notes.put(call, 'a', { text: '私密' }, null))).toMatchObject({
    revision: 1
  });
  await call((call) => notes.put(call, 'b', { text: 'second' }, null));
  await expect(call((call) => notes.put(call, 'a', { text: 'x' }, null))).rejects.toMatchObject({
    code: 'conflict'
  });
  await call((call) => notes.put(call, 'a', { text: '改过' }, 1));
  await expect(call((call) => notes.put(call, 'a', { text: 'x' }, 1))).rejects.toMatchObject({
    code: 'conflict'
  });
  expect(await call((call) => notes.get(call, 'a'))).toEqual({
    id: 'a',
    revision: 2,
    value: { text: '改过' }
  });
  const first = await call((call) => notes.list(call, { limit: 1 }));
  expect(first).toMatchObject({ items: [{ id: 'a' }], next: 'a' });
  expect(await call((call) => notes.list(call, { cursor: first.next! }))).toMatchObject({
    items: [{ id: 'b' }],
    next: null
  });
  expect(await call((call) => notes.get(call, 'a'), other)).toBeNull();
  const [stored] = (await db.query('SELECT sealed FROM kernel_plugin_records')).rows;
  expect(String(stored!['sealed'])).not.toContain('改过');
  await db.query("UPDATE kernel_plugin_records SET owner_id = ? WHERE record_id = 'a'", [
    other.principal.kind === 'local-owner' ? other.principal.ownerId : ''
  ]);
  await expect(call((call) => notes.get(call, 'a'), other)).rejects.toThrow();
  await call((call) => notes.delete(call, 'b', 1));
  expect(await call((call) => notes.list(call))).toEqual({ items: [], next: null });
});

it('runs a plan once when due, retries a failure and makes up a missed run', async () => {
  vi.useFakeTimers({ now: new Date('2026-12-24T08:00:00Z'), toFake: ['Date'] });
  const { jobs, call, kernel, ran, work, state, db } = await open();
  const pass = async (at: string) => {
    vi.setSystemTime(new Date(at));
    await kernel.jobs.runDue();
  };
  const plan = (key: string, at: string) =>
    call((call) => jobs.schedule(call, { job: 'note.check', key, payload: { at }, when: { at } }));
  await plan('one', '2026-12-24T09:00:00Z');
  await plan('one', '2026-12-24T10:00:00Z');
  await pass('2026-12-24T09:30:00Z');
  expect(ran).toEqual([]);

  work.run = async () => {
    throw new Error('offline');
  };
  await pass('2026-12-24T10:00:00Z');
  await kernel.jobs.runDue();
  expect(ran).toHaveLength(1);
  expect(state.failures).toHaveLength(1);
  work.run = async () => {};
  await pass('2026-12-24T10:01:00Z');
  await kernel.jobs.runDue();
  expect(ran).toEqual(
    [1, 2].map((attempt) => ({
      key: 'one',
      payload: { at: '2026-12-24T10:00:00Z' },
      attempt,
      origin: 'job'
    }))
  );
  expect((await db.query('SELECT id FROM kernel_plugin_jobs')).rows).toEqual([]);

  ran.length = 0;
  await call((call) =>
    jobs.schedule(call, { job: 'note.check', key: 'often', when: { everyMinutes: 10 } })
  );
  await pass('2026-12-24T10:01:00Z');
  await pass('2026-12-24T18:00:00Z');
  await pass('2026-12-24T18:09:00Z');
  expect(ran).toHaveLength(2);
  await call((call) => jobs.cancel(call, 'often'));
  await pass('2026-12-25T18:00:00Z');
  expect(ran).toHaveLength(2);
  await expect(plan('@note.check', '2026-12-25T00:00:00Z')).rejects.toThrow('plan key');
});

it('waits while the plugin is disabled, and leaves a plan replaced during its run alone', async () => {
  vi.useFakeTimers({ now: new Date('2026-12-24T08:00:00Z'), toFake: ['Date'] });
  const { jobs, call, kernel, ran, work, state } = await open(true);
  await kernel.jobs.runDue();
  expect(ran).toMatchObject([{ key: '@note.check', payload: null }]);
  const plan = (call: Call, at: string) =>
    jobs.schedule(call, { job: 'note.check', key: 'next', when: { at } });
  await call((call) => plan(call, '2026-12-24T08:10:00Z'));
  state.enabled = false;
  vi.setSystemTime(new Date('2026-12-24T08:10:00Z'));
  await kernel.jobs.runDue();
  expect(ran).toHaveLength(1);
  state.enabled = true;
  work.run = (call) => plan(call, '2026-12-24T08:40:00Z');
  vi.setSystemTime(new Date('2026-12-24T08:16:00Z'));
  await kernel.jobs.runDue();
  work.run = async () => {};
  await kernel.jobs.runDue();
  expect(ran).toHaveLength(2);
  vi.setSystemTime(new Date('2026-12-24T08:40:00Z'));
  await kernel.jobs.runDue();
  expect(ran.map(({ key }) => key)).toEqual(['@note.check', 'next', 'next']);
});

it('serves a route only to callers who may use its permission', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-kernel-routes-'));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const db = await SqliteDatabase.open(join(root, 'host.sqlite'));
  cleanups.push(() => db.close());
  const allowed = new Set(['notes.read']);
  const host = await openKernelHost(db, {
    owner,
    shipped,
    offers: ['routes'],
    admission: {
      async admit({ plugin, source }, work) {
        if (plugin !== packageKey || !allowed.has(source.permission!))
          throw new KernelRefusal('denied', 'permission');
        return work({ id: owner.ownerId, tenantId: owner.tenantId, userId: owner.userId });
      }
    }
  });
  cleanups.push(() => host.close());
  await host.composition.mount({
    name: packageKey,
    plugin: definePlugin({
      name: 'conformance',
      inject: ['routes'],
      apply: ({ routes }) => {
        routes.mount([
          {
            method: 'GET',
            path: '/api/v1/conformance/notes',
            operation: 'notes.list',
            capability: 'notes.read',
            handler: async (call) => call.origin
          }
        ]);
      }
    })
  });
  const read = () =>
    host.kernel.routes
      .match('GET', '/api/v1/conformance/notes')!
      .route.handler(host.source, {} as never);
  expect(await read()).toBe('user');
  allowed.clear();
  await expect(read()).rejects.toMatchObject({ status: 403, code: 'denied' });
});

it('answers for a shipped plugin before it runs, and starts it on its first use', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-kernel-shipped-'));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const db = await SqliteDatabase.open(join(root, 'host.sqlite'));
  cleanups.push(() => db.close());
  const route = {
    method: 'GET',
    path: '/api/v1/conformance/notes',
    operation: 'notes.list'
  } as const;
  const plugin = definePlugin({
    name: 'conformance',
    inject: ['routes', 'tools'],
    apply({ routes, tools }) {
      routes.mount([{ ...route, handler: async (call) => call.origin }]);
      tools.bind('notes.read', (_input, call) => ({ key: call.key, origin: call.origin }));
    }
  });
  let enabled = false;
  let starts = 0;
  const host = await openKernelHost(db, {
    owner,
    shipped: {
      ...shipped,
      routes: [route],
      tools: [
        {
          id: 'notes.read',
          description: 'Read notes',
          schema: z.strictObject({}),
          outputSchema: z.object({ key: z.string(), origin: z.string() }),
          sideEffect: 'none'
        }
      ]
    },
    offers: ['routes', 'tools'],
    admission: {
      async prepare() {
        if (!enabled)
          throw Object.assign(new KernelRefusal('withdrawn', 'disabled'), {
            statusCode: 409,
            applicationPublicMessage: '应用已停用。'
          });
        starts++;
        await host.composition.mount({ name: packageKey, plugin });
      }
    }
  });
  cleanups.push(() => host.close());
  let proofs = 0;
  let revoked = false;
  const registered: KernelTool[] = [];
  host.kernel.tools.connect({
    registerOwnedContributions: (added) => registered.push(...added),
    principalOf: async () => null,
    async proved() {
      if (revoked) throw new Error('revoked');
      proofs++;
      return { principal: ownerPrincipal(owner), origin: 'agent' };
    }
  });
  const read = () =>
    host.kernel.routes.match('GET', route.path)!.route.handler(host.source, {} as never);
  const [tool] = registered;
  const invoke = (dispatch?: object) =>
    tool!.run({}, { id: 'run' } as never, undefined, dispatch as never);
  const dispatch = { callId: 'one', native: { runId: 'run', callId: 'tool:one' } };

  await expect(read()).rejects.toMatchObject({ status: 409, message: '应用已停用。' });
  await expect(invoke(dispatch)).rejects.toMatchObject({ code: 'withdrawn' });
  enabled = true;
  expect(await read()).toBe('user');
  proofs = 0;
  expect(await invoke(dispatch)).toEqual({ key: 'run:one', origin: 'agent' });
  // The result leaves only if the call still holds to its proof.
  expect(proofs).toBe(2);
  expect(starts).toBe(1);
  await expect(invoke()).rejects.toThrow('application_native_dispatch_required');
  await expect(invoke({ ...dispatch, callId: 'other' })).rejects.toThrow(
    'application_native_dispatch_required'
  );
  revoked = true;
  await expect(invoke(dispatch)).rejects.toThrow('revoked');
});
