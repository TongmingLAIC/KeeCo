import { Context, Service, type Plugin } from '@keeco/cordis';
import { HarnessBootstrap } from '@keeco/execution-plane';
import { openSqliteLocalOwnerStore } from '@keeco/identity';
import { isEntityId } from '@keeco/ids';
import { memoryProjection } from '@keeco/plugins/memory';
import {
  openComposition,
  platformProfile,
  platformCatalogBundles,
  pluginKeyEnabled,
  runtimeManagementEntries
} from '@keeco/plugins/composition';
import { SecretsBox, generateMasterKey } from '@keeco/secrets';
import { SqliteDatabase } from '@keeco/storage';
import Fastify from 'fastify';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import {
  mountSystemOne,
  openRuntimePluginControls,
  registerRuntimePluginManagement
} from '../apps/api/src/runtime-plugin-management.js';

import { fixtureResolver } from './fixtures/dsh-run-path/helpers.js';

declare module '@keeco/cordis' {
  interface Context {
    controlledProjectionProbe: ControlledProjectionProbe;
  }
}
class ControlledProjectionProbe extends Service {
  available = true;
  constructor(ctx: Context) {
    super(ctx, 'controlledProjectionProbe');
  }
}

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanups.splice(0).reverse()) await close();
});
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'keeco-plugin-control-'));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const db = await SqliteDatabase.open(join(root, 'isolated.sqlite'));
  cleanups.push(() => db.close());
  const box = new SecretsBox({ masterKey: generateMasterKey() });
  const localOwner = await (
    await openSqliteLocalOwnerStore(db, {
      sessionTtlMs: 60_000,
      deviceName: 'isolated-controls',
      sealer: {
        activeKeyId: async () => 'isolated',
        seal: async (text, aad) => box.encrypt(text, Buffer.from(aad ?? [])),
        unseal: async (text, aad) => box.decrypt(text, Buffer.from(aad ?? []))
      }
    })
  ).ensure();
  const controls = await openRuntimePluginControls({ sqlite: db }, 'isolated-host');
  const context = new Context();
  const facts = {
    starts: 0,
    stops: 0,
    fail: false,
    stopBarrier: undefined as Promise<void> | undefined
  };
  const plugin: Plugin.Object = {
    name: 'controlled-test',
    apply(ctx) {
      if (facts.fail) throw new Error('isolated failure');
      facts.starts++;
      const owner = new ControlledProjectionProbe(ctx);
      ctx.effect(() => async () => {
        owner.available = false;
        await facts.stopBarrier;
        facts.stops++;
      });
    }
  };
  const composition = openComposition(context, [{ id: 'test-entry', name: 'test-module' }]);
  await composition.mount(
    controls.registration('keeco.memory', {
      name: 'test-module',
      plugin,
      projection: { ...memoryProjection, uiService: 'controlledProjectionProbe' }
    })
  );
  cleanups.push(() => composition.dispose());
  return { db, controls, context, composition, facts, plugin, ownerId: localOwner.ownerId };
}

it('switches System One on a live harness and restores the workspace choice before the next mount', async () => {
  const { db, ownerId } = await fixture();
  const key = 'keeco.system-one';
  const workspace = 'isolated-host';
  const open = async () => {
    const controls = await openRuntimePluginControls({ sqlite: db }, workspace);
    const composition = openComposition(new Context(), platformProfile);
    const harness = new HarnessBootstrap({ role: 'api', ownerId });
    cleanups.push(
      () => composition.dispose(),
      () => harness.close()
    );
    await mountSystemOne({ harness, composition }, controls);
    const generation = await harness.mount({
      role: 'api',
      ownerId,
      publicationId: 'system-one-test',
      entries: [],
      moduleResolver: fixtureResolver(new Map())
    });
    return { controls, composition, harness, generation };
  };
  const remoteEnabled = (scope: string) =>
    pluginKeyEnabled(
      async (sql, values) => (await db.query(sql.replace(/\$\d+/g, '?'), [...values])).rows,
      scope,
      key,
      { requireActive: true }
    );
  const live = await open();
  const sibling = await open();
  expect(
    platformCatalogBundles.some(({ supply }) => supply.packageKey === '@keeco/plugins/system-one')
  ).toBe(true);
  expect(runtimeManagementEntries(live.composition.snapshot())).toContainEqual(
    expect.objectContaining({ key })
  );
  expect(live.generation.hasService('decision')).toBe(true);
  expect(await remoteEnabled(workspace)).toBe(true);
  expect(await remoteEnabled('other-workspace')).toBe(false);
  const tools = live.generation.internalContext().tools;
  await live.controls.change(key, 0, false, 'stop', ownerId);
  expect(live.generation.hasService('decision')).toBe(false);
  expect(live.composition.snapshot().find((row) => row.runtime?.key === key)?.active).toBe(false);
  expect(
    live.composition.snapshot('publication').find((row) => row.runtime?.key === key)?.active
  ).toBe(true);
  expect(live.generation.internalContext().tools).toBe(tools);
  expect(await remoteEnabled(workspace)).toBe(false);
  expect(await sibling.generation.spec.decisionGuard?.()).toBe(false);
  expect((await sibling.controls.view(key)).active).toBe(false);
  expect(sibling.generation.hasService('decision')).toBe(false);
  await live.harness.close();
  await live.composition.dispose();
  expect(
    live.composition.snapshot('publication').find((row) => row.runtime?.key === key)?.active
  ).toBe(false);

  const restarted = await open();
  expect(restarted.generation.hasService('decision')).toBe(false);
  expect(await restarted.controls.view(key)).toMatchObject({ revision: 1, status: 'disabled' });
  await restarted.controls.change(key, 1, true, 'restart', ownerId);
  expect(restarted.generation.hasService('decision')).toBe(true);
  expect(await restarted.generation.spec.decisionGuard?.()).toBe(true);
  expect((await sibling.controls.view(key)).active).toBe(true);
  expect(sibling.generation.hasService('decision')).toBe(true);
  await sibling.composition.dispose();
  expect(sibling.generation.hasService('decision')).toBe(false);
  expect(await remoteEnabled(workspace)).toBe(true);
  expect((await db.query('SELECT revision FROM runtime_plugin_control_events')).rows).toHaveLength(
    2
  );
});

it('controls actual Cordis effects, projects disabled state, audits UUID v7 and rejects stale or altered replays', async () => {
  const f = await fixture();
  expect(f.facts.starts).toBe(1);
  const generation = f.composition.snapshot()[0]?.runtime?.ui?.generation;
  expect(generation).toEqual(expect.any(Number));
  expect((await f.controls.change('keeco.memory', 0, false, 'stop', f.ownerId)).status).toBe(
    'disabled'
  );
  expect(f.facts.stops).toBe(1);
  expect(f.composition.snapshot()[0]?.active).toBe(false);
  expect(f.composition.snapshot()[0]?.runtime?.ui).toEqual({ active: false, generation: null });
  await f.controls.change('keeco.memory', 0, false, 'stop', f.ownerId);
  expect(f.facts.stops).toBe(1);
  await expect(f.controls.change('keeco.memory', 0, true, 'stop', f.ownerId)).rejects.toMatchObject(
    { code: 'conflict' }
  );
  await expect(
    f.controls.change('keeco.memory', 0, true, 'stale', f.ownerId)
  ).rejects.toMatchObject({ code: 'conflict' });
  expect((await f.controls.change('keeco.memory', 1, true, 'start', f.ownerId)).status).toBe(
    'enabled'
  );
  expect(f.facts.starts).toBe(2);
  expect(f.composition.snapshot()[0]?.runtime?.ui?.generation).not.toBe(generation);
  expect(f.composition.snapshot()[0]?.active).toBe(true);
  const rows = (await f.db.query('SELECT * FROM runtime_plugin_control_events ORDER BY revision'))
    .rows;
  expect(rows).toHaveLength(2);
  expect(
    rows.every(
      (row) =>
        isEntityId(String(row.id)) &&
        String(row.id)[14] === '7' &&
        row.owner_id === f.ownerId &&
        row.account_id === null &&
        row.phase === 'idle'
    )
  ).toBe(true);
});
it('retains disabled intent across owner recreation without transiently starting the plugin', async () => {
  const f = await fixture();
  await f.controls.change('keeco.memory', 0, false, 'stop', f.ownerId);
  await f.composition.dispose();
  const controls = await openRuntimePluginControls({ sqlite: f.db }, 'isolated-host');
  const fiber = new Context().plugin(controls.wrap('keeco.memory', f.plugin));
  await fiber;
  cleanups.push(() => fiber.dispose());
  expect((await controls.view('keeco.memory')).status).toBe('disabled');
  expect(f.facts.starts).toBe(1);
  await controls.change('keeco.memory', 1, true, 'restart', f.ownerId);
  expect(f.facts.starts).toBe(2);
});
it('exposes failed activation and can recover without duplicating effects', async () => {
  const f = await fixture();
  await f.controls.change('keeco.memory', 0, false, 'stop', f.ownerId);
  f.facts.fail = true;
  expect((await f.controls.change('keeco.memory', 1, true, 'broken', f.ownerId)).status).toBe(
    'failed'
  );
  f.facts.fail = false;
  expect((await f.controls.change('keeco.memory', 2, true, 'recover', f.ownerId)).status).toBe(
    'enabled'
  );
  expect(f.facts.starts).toBe(2);
});
it('rolls back the intent if the durable audit cannot be written', async () => {
  const f = await fixture();
  await f.db.query(
    "CREATE TRIGGER reject_control BEFORE INSERT ON runtime_plugin_control_events BEGIN SELECT RAISE(ABORT,'isolated audit failure'); END"
  );
  await expect(f.controls.change('keeco.memory', 0, false, 'stop', f.ownerId)).rejects.toThrow();
  expect(await f.controls.view('keeco.memory')).toMatchObject({
    revision: 0,
    enabled: true,
    active: true,
    phase: 'idle'
  });
  expect(f.facts.stops).toBe(0);
});
it('uses server authorization for reads and writes, rechecks before execution, and rejects unknown controls', async () => {
  const f = await fixture();
  const app = Fastify();
  cleanups.push(() => app.close());
  let allowed = false;
  let checks = 0;
  registerRuntimePluginManagement(app, {
    controls: f.controls,
    entries: () => runtimeManagementEntries(f.composition.snapshot()),
    scopeLabel: 'isolated',
    actor: (r) => (r.headers['x-test-owner'] === 'owner' ? { ownerId: f.ownerId } : null),
    authorize: async () => {
      checks++;
      return allowed;
    }
  });
  const headers = { 'x-test-owner': 'owner' };
  const payload = {
    key: 'keeco.memory',
    enabled: false,
    expectedRevision: 0,
    idempotencyKey: 'stop'
  };
  expect((await app.inject('/api/v1/runtime-plugins/controls')).statusCode).toBe(401);
  expect(checks).toBe(0);
  expect(
    (await app.inject({ url: '/api/v1/runtime-plugins/controls', headers })).json().canManage
  ).toBe(false);
  expect(
    (
      await app.inject({
        method: 'POST',
        url: '/api/v1/runtime-plugins/controls',
        headers,
        payload
      })
    ).statusCode
  ).toBe(403);
  expect(f.facts.stops).toBe(0);
  allowed = true;
  expect(
    (
      await app.inject({
        method: 'POST',
        url: '/api/v1/runtime-plugins/controls',
        headers,
        payload: { ...payload, key: 'foreign.plugin' }
      })
    ).statusCode
  ).toBe(400);
  const response = await app.inject({
    method: 'POST',
    url: '/api/v1/runtime-plugins/controls',
    headers,
    payload
  });
  expect(response.statusCode).toBe(200);
  expect(response.json().status).toBe('disabled');
  await expect(
    f.controls.change('keeco.memory', 1, true, 'revoked', f.ownerId, async () => false)
  ).rejects.toMatchObject({ code: 'denied' });
  expect(f.facts.starts).toBe(1);
});

it('allows recovery when settling durable state failed after actual disposal', async () => {
  const f = await fixture();
  await f.db.query(
    "CREATE TRIGGER reject_settle BEFORE UPDATE OF phase ON runtime_plugin_controls WHEN NEW.phase != 'changing' BEGIN SELECT RAISE(ABORT,'isolated settle failure'); END"
  );
  await expect(
    f.controls.change('keeco.memory', 0, false, 'unsettled', f.ownerId)
  ).rejects.toThrow();
  expect(await f.controls.view('keeco.memory')).toMatchObject({
    phase: 'changing',
    status: 'failed',
    active: false,
    revision: 1
  });
  await f.db.query('DROP TRIGGER reject_settle');
  expect(
    (await f.controls.change('keeco.memory', 1, false, 'recover-settle', f.ownerId)).status
  ).toBe('disabled');
  expect(f.facts.stops).toBe(1);
});

it('reports changing while Cordis drains and rechecks authorization for queued commands', async () => {
  const f = await fixture();
  let release!: () => void;
  f.facts.stopBarrier = new Promise<void>((resolve) => {
    release = resolve;
  });
  const stopping = f.controls.change('keeco.memory', 0, false, 'draining', f.ownerId);
  try {
    await vi.waitFor(async () =>
      expect((await f.controls.view('keeco.memory')).status).toBe('changing')
    );
    let permitted = true;
    const queued = f.controls.change(
      'keeco.memory',
      1,
      true,
      'queued-start',
      f.ownerId,
      async () => permitted
    );
    const rejection = expect(queued).rejects.toMatchObject({ code: 'denied' });
    permitted = false;
    release();
    expect((await stopping).status).toBe('disabled');
    await rejection;
    expect(f.facts.starts).toBe(1);
  } finally {
    release();
    await stopping;
  }
});
