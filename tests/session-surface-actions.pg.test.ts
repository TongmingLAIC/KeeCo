import { SqlGenuiStore } from '@keeco/genui';
import { GenuiSurfaces, type SurfaceActionHandler } from '@keeco/genui';
/**
 * US09 (docs/plans/2026-09-29-unified-session-runtime-implementation.md):
 * whitelisted dynamic surfaces with server-admitted, one-shot action
 * tokens against a throwaway schema with 0164/0167 applied.
 *
 * Scenario map (runtime/UNIFIED-SESSION-ACCEPTANCE.md): W06/B04–B06 —
 * anything off the component whitelist is refused BEFORE any row exists
 * (no blank screens, no arbitrary HTML); one token executes at most one
 * action idempotently; a baseDataRevision mismatch is a 409 whose draft
 * params are KEPT for resubmission; expired tokens never recover.
 *
 * WRITTEN, NOT RUN — the unified verification phase executes these;
 * the PG describes skip silently without .local/test-database.yaml.
 */
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { randomBytes } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { loadConfig } from '@keeco/config';
import type { Pool } from 'pg';
import { createPool, postgresEngine } from '@keeco/storage';
import { sessionA2uiCatalogId } from '@keeco/contracts/session-a2ui';
import {
  PgSessionAdmission,
  SessionService,
  type SessionActorRef,
  type SessionExecutionPort,
  pgSessionStore
} from '@keeco/session';
import { dropTestSchema, migrateTestSchema } from './helpers/bounded-test-database.js';

const configPath = resolve('.local/test-database.yaml');
const describePg = existsSync(configPath) ? describe : describe.skip;
const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

async function freshSchema(prefix: string): Promise<Pool> {
  const config = await loadConfig(configPath);
  if (!config.database) throw new Error('Missing test database');
  const schema = `${prefix}_${randomBytes(8).toString('hex')}`;
  const pool = createPool({ ...config.database, schema }, () => {});
  cleanup.push(async () => {
    try {
      await dropTestSchema(pool, schema);
    } finally {
      await pool.end();
    }
  });
  await migrateTestSchema(pool, schema);
  return pool;
}

const TENANT = 'tenant-surface';
const scope = { tenantId: TENANT, workspaceId: 'ws-surface' };
const ceiling = { tenantId: TENANT, workspaceId: 'ws-surface' };
const owner: SessionActorRef = { type: 'human', id: 'u1', authorityCeiling: ceiling };

class NullPort implements SessionExecutionPort {
  async preflight() {
    return { ok: true as const };
  }
  async submitRun(input: { kind: 'advance' | 'steer' | 'queue' | 'context' }) {
    return input.kind === 'steer'
      ? { outcome: 'deferred' as const, reason: 'steer_run_input_adoption_pending' }
      : { outcome: 'created' as const, runId: `run-${input.kind}` };
  }
  async cancelRun() {
    return true;
  }
}

interface Setup {
  sessionId: string;
  surfaces: GenuiSurfaces;
  handlerCalls: { actionKey: string; params: Record<string, unknown> }[];
  clock: { now: number };
}

async function setup(
  pool: Pool,
  handlers: Record<string, SurfaceActionHandler> = {}
): Promise<Setup> {
  const store = pgSessionStore(pool);
  const admission = new PgSessionAdmission(pool);
  const sessions = new SessionService({ store, admission, execution: new NullPort() });
  const handlerCalls: { actionKey: string; params: Record<string, unknown> }[] = [];
  const handlersMap = new Map<string, SurfaceActionHandler>(Object.entries(handlers));
  const clock = { now: Date.parse('2026-09-29T00:00:00Z') };
  const surfaces = new GenuiSurfaces({
    store,
    surfaces: new SqlGenuiStore(postgresEngine(pool, { detached: true })),
    handlers: handlersMap,
    now: () => new Date(clock.now)
  });
  const credential = await sessions.createDraft(TENANT, owner);
  const started = await sessions.submit(scope, owner, {
    submissionToken: credential.submissionToken,
    text: 'start',
    kind: 'context'
  });
  if (!started.ok) throw new Error(`submit failed: ${started.code}`);
  return { sessionId: started.sessionId, surfaces, handlerCalls, clock };
}

async function surfaceRowCount(pool: Pool): Promise<number> {
  const result = await pool.query<{ count: string }>(
    'SELECT count(*)::text AS count FROM session_surfaces'
  );
  return Number(result.rows[0]!.count);
}

describePg('US09 surface actions (PG twin)', () => {
  it('refuses empty A2UI output or unadmitted button events before any publication, and preserves valid actions on recovery', async () => {
    const pool = await freshSchema('surface_action_binding');
    const handlerCalls: Record<string, unknown>[] = [];
    const handler: SurfaceActionHandler = async (input) => {
      handlerCalls.push(input.params);
      return { inputRef: 'actual-effect-fixture' };
    };
    const { sessionId, surfaces } = await setup(pool, { 'session.input': handler });
    const messages = [
      { version: 'v0.9', createSurface: { surfaceId: 'form', catalogId: sessionA2uiCatalogId } },
      {
        version: 'v0.9',
        updateComponents: {
          surfaceId: 'form',
          components: [
            {
              id: 'root',
              component: 'Button',
              child: 'caption',
              action: { event: { name: 'session.input', context: { text: '原文' } } }
            },
            { id: 'caption', component: 'Text', text: '继续' }
          ]
        }
      }
    ];
    const jsonl = messages.map((value) => JSON.stringify(value)).join('\n');
    const actions = [{ actionKey: 'session.input', label: '继续', ttlMs: 60000 }];
    for (const invalid of [
      { jsonl, actions: [] },
      { jsonl: jsonl.replace('"name":"session.input"', '"name":"unknown"'), actions },
      {
        jsonl: `${jsonl}\n${JSON.stringify({ version: 'v0.9', deleteSurface: { surfaceId: 'form' } })}`,
        actions
      }
    ]) {
      expect(
        await surfaces.publish(scope, owner, sessionId, {
          rendererKey: 'a2ui.v0.9',
          components: [{ component: 'a2ui', jsonl: invalid.jsonl }],
          actions: invalid.actions
        })
      ).toMatchObject({ outcome: 'refused', code: 'invalid_request' });
    }
    expect(await surfaceRowCount(pool)).toBe(0);
    expect(
      (await pgSessionStore(pool).listEvents(scope, sessionId, { limit: 100 })).events.filter(
        (event) => event.type === 'surface.published'
      )
    ).toHaveLength(0);
    const published = await surfaces.publish(scope, owner, sessionId, {
      rendererKey: 'a2ui.v0.9',
      components: [{ component: 'a2ui', jsonl }],
      actions
    });
    if (published.outcome !== 'published') throw new Error('publish failed');
    const reloaded = new GenuiSurfaces({
      store: pgSessionStore(pool),
      surfaces: new SqlGenuiStore(postgresEngine(pool, { detached: true })),
      handlers: new Map([['session.input', handler]]),
      now: () => new Date('2026-09-29T00:00:00Z')
    });
    const restored = await reloaded.get(scope, owner, published.surface.surfaceId);
    expect(restored?.components).toEqual([{ component: 'a2ui', jsonl }]);
    const request = {
      actionKey: 'session.input',
      actionToken: restored!.actions[0]!.actionToken,
      baseDataRevision: 0,
      params: { text: '原文' }
    };
    expect(await reloaded.act(scope, owner, published.surface.surfaceId, request)).toMatchObject({
      outcome: 'accepted'
    });
    expect(await reloaded.act(scope, owner, published.surface.surfaceId, request)).toMatchObject({
      outcome: 'duplicate'
    });
    expect(handlerCalls).toEqual([{ text: '原文' }]);
  });

  it('persists a chart extension with exact model data and rejects invalid bindings before writing', async () => {
    const pool = await freshSchema('surface_a2ui_chart');
    const { sessionId, surfaces } = await setup(pool);
    const jsonl = [
      { version: 'v0.9', createSurface: { surfaceId: 'chart', catalogId: sessionA2uiCatalogId } },
      {
        version: 'v0.9',
        updateComponents: {
          surfaceId: 'chart',
          components: [
            { id: 'root', component: 'Chart', type: 'bar', chartData: { path: '/rows' } }
          ]
        }
      },
      {
        version: 'v0.9',
        updateDataModel: {
          surfaceId: 'chart',
          path: '/rows',
          value: [
            { label: '甲', value: 2 },
            { label: '乙', value: 5 }
          ]
        }
      }
    ]
      .map((message) => JSON.stringify(message))
      .join('\n');
    expect(
      await surfaces.publish(scope, owner, sessionId, {
        rendererKey: 'a2ui.v0.9',
        components: [{ component: 'a2ui', jsonl: jsonl.replace('"value":2', '"value":"2"') }]
      })
    ).toMatchObject({ outcome: 'refused', code: 'invalid_request' });
    expect(await surfaceRowCount(pool)).toBe(0);
    const result = await surfaces.publish(scope, owner, sessionId, {
      rendererKey: 'a2ui.v0.9',
      components: [{ component: 'a2ui', jsonl }]
    });
    if (result.outcome !== 'published') throw new Error('publish failed');
    const reloaded = new GenuiSurfaces({
      store: pgSessionStore(pool),
      surfaces: new SqlGenuiStore(postgresEngine(pool, { detached: true })),
      handlers: new Map()
    });
    expect((await reloaded.get(scope, owner, result.surface.surfaceId))?.components).toEqual([
      { component: 'a2ui', jsonl }
    ]);
  });
  it('persists the original A2UI stream and refuses malformed protocol or component graphs before publication', async () => {
    const pool = await freshSchema('surface_a2ui');
    const { sessionId, surfaces } = await setup(pool);
    const messages = [
      {
        version: 'v0.9',
        createSurface: {
          surfaceId: 'report',
          catalogId: 'https://a2ui.org/specification/v0_9/catalogs/basic/catalog.json'
        }
      },
      {
        version: 'v0.9',
        updateComponents: {
          surfaceId: 'report',
          components: [{ id: 'root', component: 'Text', text: { path: '/title' } }]
        }
      },
      {
        version: 'v0.9',
        updateDataModel: { surfaceId: 'report', path: '/', value: { title: 'Actual model data' } }
      }
    ];
    const jsonl = messages.map((message) => JSON.stringify(message)).join('\n');
    for (const invalid of [
      '{"version":"v99"}',
      jsonl.replace('"component":"Text"', '"component":"InventedWidget"'),
      jsonl.replace('"id":"root"', '"id":"orphan"'),
      jsonl.replace(
        'https://a2ui.org/specification/v0_9/catalogs/basic/catalog.json',
        'https://untrusted.test/catalog'
      ),
      jsonl.replace(
        '"component":"Text","text":{"path":"/title"}',
        '"component":"Column","children":["root"]'
      )
    ]) {
      expect(
        await surfaces.publish(scope, owner, sessionId, {
          rendererKey: 'a2ui.v0.9',
          components: [{ component: 'a2ui', jsonl: invalid }]
        })
      ).toMatchObject({ outcome: 'refused', code: 'invalid_request' });
    }
    expect(await surfaceRowCount(pool)).toBe(0);
    const result = await surfaces.publish(scope, owner, sessionId, {
      rendererKey: 'a2ui.v0.9',
      components: [{ component: 'a2ui', jsonl }]
    });
    expect(result.outcome).toBe('published');
    if (result.outcome !== 'published') throw new Error('publish failed');
    expect((await surfaces.get(scope, owner, result.surface.surfaceId))?.components).toEqual([
      { component: 'a2ui', jsonl }
    ]);
  });
  it('recovers an accepted effect after restart and expiry without executing it again', async () => {
    const pool = await freshSchema('surface_recovery');
    let calls = 0;
    let applied = false;
    const handler: SurfaceActionHandler = async () => {
      calls += 1;
      applied = true;
      throw new Error('acknowledgement lost');
    };
    handler.reconcile = async () => (applied ? { inputRef: 'durable-input' } : null);
    const { sessionId, surfaces, clock } = await setup(pool, { 'session.input': handler });
    const published = await surfaces.publish(scope, owner, sessionId, {
      rendererKey: 'genui.v1',
      components: [{ component: 'text', text: '确认' }],
      actions: [{ actionKey: 'session.input', label: '提交', ttlMs: 1000 }]
    });
    if (published.outcome !== 'published') throw new Error('publish failed');
    const action = published.surface.actions[0]!;
    const request = {
      actionToken: action.actionToken,
      actionKey: action.actionKey,
      baseDataRevision: 0,
      params: { text: '原请求' }
    };
    await expect(surfaces.act(scope, owner, published.surface.surfaceId, request)).rejects.toThrow(
      'acknowledgement lost'
    );
    clock.now += 31_000;
    const restarted = new GenuiSurfaces({
      store: pgSessionStore(pool),
      surfaces: new SqlGenuiStore(postgresEngine(pool, { detached: true })),
      handlers: new Map([['session.input', handler]]),
      now: () => new Date(clock.now)
    });
    expect(await restarted.recoverPending()).toEqual([
      { actionToken: action.actionToken, outcome: 'accepted' }
    ]);
    expect(calls).toBe(1);
    expect(
      (await restarted.get(scope, owner, published.surface.surfaceId))?.actions[0]?.state
    ).toBe('accepted');
    expect(await restarted.act(scope, owner, published.surface.surfaceId, request)).toMatchObject({
      outcome: 'duplicate',
      inputRef: 'durable-input'
    });
    expect(
      await restarted.act(scope, owner, published.surface.surfaceId, {
        ...request,
        params: { text: '更改内容' }
      })
    ).toMatchObject({ outcome: 'rejected' });
    expect(
      (await pgSessionStore(pool).listEvents(scope, sessionId, { limit: 100 })).events.filter(
        (event) => event.type === 'surface.action'
      )
    ).toHaveLength(1);
  });

  it('does not expose an older surface to a later history grant', async () => {
    const pool = await freshSchema('surface_history');
    const { sessionId, surfaces } = await setup(pool);
    const result = await surfaces.publish(scope, owner, sessionId, {
      rendererKey: 'genui.v1',
      components: [{ component: 'text', text: '早期内容' }]
    });
    if (result.outcome !== 'published') throw new Error('publish failed');
    await pgSessionStore(pool).addMembership({
      sessionId,
      tenantId: TENANT,
      principalType: 'human',
      principalId: 'later-reader',
      role: 'viewer',
      historyGrant: false,
      historyFromInputSeq: 2,
      now: new Date()
    });
    expect(
      await surfaces.get(scope, { type: 'human', id: 'later-reader' }, result.surface.surfaceId)
    ).toBeNull();
  });

  it('refuses off-whitelist components before any row exists; unknown degrades instead', async () => {
    const pool = await freshSchema('session_surface');
    const { sessionId, surfaces } = await setup(pool);
    // No discriminated-union member matches: this must never become a row.
    const refused = await surfaces.publish(scope, owner, sessionId, {
      rendererKey: 'genui.v1',
      components: [
        // @ts-expect-error intentionally invalid component for the whitelist test
        { component: 'iframe', html: '<script>bad()</script>' }
      ]
    });
    expect(refused.outcome).toBe('refused');
    if (refused.outcome === 'refused') expect(refused.code).toBe('invalid_request');
    expect(await surfaceRowCount(pool)).toBe(0);

    // The whitelisted `unknown` component is DATA that renders degraded.
    const degraded = await surfaces.publish(scope, owner, sessionId, {
      rendererKey: 'genui.v1',
      components: [{ component: 'unknown', raw: { anything: ['readable', 'rows'] } }]
    });
    expect(degraded.outcome).toBe('published');
    expect(await surfaceRowCount(pool)).toBe(1);
  });

  it('one token executes one action exactly once; replay returns the recorded result', async () => {
    const pool = await freshSchema('session_surface');
    const handlerCalls: { actionKey: string; params: Record<string, unknown> }[] = [];
    const handler: SurfaceActionHandler = async (input) => {
      handlerCalls.push({ actionKey: input.actionKey, params: input.params });
      return { inputRef: 'in-1' };
    };
    const { sessionId, surfaces } = await setup(pool, { 'order.confirm': handler });
    const published = await surfaces.publish(scope, owner, sessionId, {
      rendererKey: 'genui.v1',
      components: [{ component: 'text', text: '确认下单？' }],
      actions: [{ actionKey: 'order.confirm', label: '确认', ttlMs: 60_000 }]
    });
    if (published.outcome !== 'published') throw new Error('publish failed');
    const action = published.surface.actions[0]!;

    const first = await surfaces.act(scope, owner, published.surface.surfaceId, {
      actionToken: action.actionToken,
      actionKey: 'order.confirm',
      baseDataRevision: 0,
      params: { sku: 'A-1', quantity: 2 }
    });
    expect(first).toMatchObject({ outcome: 'accepted', dataRevision: 1, inputRef: 'in-1' });
    expect(handlerCalls).toHaveLength(1);

    const replay = await surfaces.act(scope, owner, published.surface.surfaceId, {
      actionToken: action.actionToken,
      actionKey: 'order.confirm',
      baseDataRevision: 1,
      params: { sku: 'A-1', quantity: 2 }
    });
    // Idempotent: recorded result replayed, handler NOT run a second time.
    expect(replay).toMatchObject({ outcome: 'duplicate', inputRef: 'in-1' });
    expect(handlerCalls).toHaveLength(1);

    // The revision moved, so the stale view now conflicts instead of re-acting.
    const staleView = await surfaces.act(scope, owner, published.surface.surfaceId, {
      actionToken: action.actionToken,
      actionKey: 'order.confirm',
      baseDataRevision: 0,
      params: { sku: 'A-1', quantity: 2 }
    });
    expect(staleView).toMatchObject({ outcome: 'duplicate' });
  });

  it('keeps the caller draft on a baseDataRevision conflict (409 保留)', async () => {
    const pool = await freshSchema('session_surface');
    const handler: SurfaceActionHandler = async () => ({ inputRef: 'in-2' });
    const { sessionId, surfaces } = await setup(pool, {
      'note.edit': handler,
      'note.draft': handler
    });
    const published = await surfaces.publish(scope, owner, sessionId, {
      rendererKey: 'genui.v1',
      components: [{ component: 'text', text: '备注' }],
      actions: [
        { actionKey: 'note.edit', label: '编辑', ttlMs: 60_000 },
        { actionKey: 'note.draft', label: '提交', ttlMs: 60_000 }
      ]
    });
    if (published.outcome !== 'published') throw new Error('publish failed');

    // One accepted action moves the surface to revision 1…
    const applied = await surfaces.act(scope, owner, published.surface.surfaceId, {
      actionToken: published.surface.actions[0]!.actionToken,
      actionKey: 'note.edit',
      baseDataRevision: 0,
      params: { body: '第一版' }
    });
    expect(applied).toMatchObject({ outcome: 'accepted', dataRevision: 1 });

    // …so a second action submitted against the STALE view (revision 0)
    // conflicts instead of executing.
    const action = published.surface.actions[1]!;
    const conflict = await surfaces.act(scope, owner, published.surface.surfaceId, {
      actionToken: action.actionToken,
      actionKey: 'note.draft',
      baseDataRevision: 0,
      params: { body: '用户重写很长的备注草稿' }
    });
    expect(conflict.outcome).toBe('conflict');
    if (conflict.outcome === 'conflict') expect(conflict.dataRevision).toBe(1);

    // A stale view consumes no token. The UI retains the draft and the same
    // admitted action may be retried against the fresh revision.
    const row = await pool.query('SELECT * FROM surface_action_executions WHERE action_token=$1', [
      action.actionToken
    ]);
    expect(row.rowCount).toBe(0);
    const retried = await surfaces.act(scope, owner, published.surface.surfaceId, {
      actionToken: action.actionToken,
      actionKey: 'note.draft',
      baseDataRevision: 1,
      params: { body: '用户重写很长的备注草稿' }
    });
    expect(retried.outcome).toBe('accepted');
  });

  it('expired or non-admitted tokens reject without executing anything', async () => {
    const pool = await freshSchema('session_surface');
    const handlerCalls: { actionKey: string; params: Record<string, unknown> }[] = [];
    const handler: SurfaceActionHandler = async (input) => {
      handlerCalls.push({ actionKey: input.actionKey, params: input.params });
      return { inputRef: 'in-3' };
    };
    const { sessionId, surfaces, clock } = await setup(pool, { 'run.retry': handler });
    const published = await surfaces.publish(scope, owner, sessionId, {
      rendererKey: 'genui.v1',
      components: [{ component: 'metric', label: '进度', value: 0.5 }],
      actions: [{ actionKey: 'run.retry', label: '重试', ttlMs: 1_000 }]
    });
    if (published.outcome !== 'published') throw new Error('publish failed');
    const action = published.surface.actions[0]!;

    // Wrong key for the token is not the admitted action.
    const wrongKey = await surfaces.act(scope, owner, published.surface.surfaceId, {
      actionToken: action.actionToken,
      actionKey: 'run.nope',
      baseDataRevision: 0,
      params: {}
    });
    expect(wrongKey.outcome).toBe('rejected');

    // Recovery never restores old grants: past expiry the token is dead and
    // leaves no execution row behind.
    clock.now += 60_000;
    const expired = await surfaces.act(scope, owner, published.surface.surfaceId, {
      actionToken: action.actionToken,
      actionKey: 'run.retry',
      baseDataRevision: 0,
      params: {}
    });
    expect(expired.outcome).toBe('rejected');
    expect(handlerCalls).toHaveLength(0);
    const rows = await pool.query<{ count: string }>(
      'SELECT count(*)::text AS count FROM surface_action_executions'
    );
    expect(Number(rows.rows[0]!.count)).toBe(0);
  });

  it('viewers read surfaces but cannot publish; the token itself is the act grant', async () => {
    const pool = await freshSchema('session_surface');
    const handler: SurfaceActionHandler = async () => ({ inputRef: 'in-4' });
    const store = pgSessionStore(pool);
    const { sessionId, surfaces } = await setup(pool, { 'poll.vote': handler });
    const published = await surfaces.publish(scope, owner, sessionId, {
      rendererKey: 'genui.v1',
      components: [{ component: 'text', text: '投票' }],
      actions: [{ actionKey: 'poll.vote', label: '赞成', ttlMs: 60_000 }]
    });
    if (published.outcome !== 'published') throw new Error('publish failed');

    await store.addMembership({
      sessionId,
      tenantId: TENANT,
      principalType: 'human',
      principalId: 'u-viewer',
      role: 'viewer',
      historyGrant: false,
      historyFromInputSeq: 1,
      now: new Date()
    });
    const viewer: SessionActorRef = { type: 'human', id: 'u-viewer', authorityCeiling: ceiling };
    expect(await surfaces.get(scope, viewer, published.surface.surfaceId)).not.toBeNull();
    const cannotPublish = await surfaces.publish(scope, viewer, sessionId, {
      rendererKey: 'genui.v1',
      components: [{ component: 'text', text: 'x' }]
    });
    expect(cannotPublish.outcome).toBe('refused');
    if (cannotPublish.outcome === 'refused') expect(cannotPublish.code).toBe('permission_denied');

    const action = published.surface.actions[0]!;
    const voted = await surfaces.act(scope, viewer, published.surface.surfaceId, {
      actionToken: action.actionToken,
      actionKey: 'poll.vote',
      baseDataRevision: 0,
      params: { choice: 'yes' }
    });
    expect(voted).toMatchObject({ outcome: 'accepted', inputRef: 'in-4' });
  });
});

describePg('GenUI durable admission regression (2026-09-30)', () => {
  it('reserves one revision before effects and preserves the same intent after reconnect', async () => {
    const pool = await freshSchema('surface_claim');
    const { sessionId, surfaces } = await setup(pool, {
      'session.input': async () => ({ inputRef: 'accepted-input' })
    });
    const published = await surfaces.publish(scope, owner, sessionId, {
      rendererKey: 'genui.v1',
      components: [{ component: 'metric', label: '检查', value: 1 }],
      actions: [
        { actionKey: 'session.input', label: '提交', ttlMs: 60_000 },
        { actionKey: 'session.input', label: '再次提交', ttlMs: 60_000 }
      ]
    });
    if (published.outcome !== 'published') throw new Error('fixture publication failed');
    const resourceStore = new SqlGenuiStore(postgresEngine(pool, { detached: true }));
    const base = {
      tenantId: TENANT,
      sessionId,
      surfaceId: published.surface.surfaceId,
      actionKey: 'session.input',
      baseDataRevision: 0,
      draftParams: { actor: owner, params: { text: '确认' } },
      now: new Date()
    };
    const claims = published.surface.actions.map((action) => ({
      ...base,
      actionToken: action.actionToken
    }));
    const results = await Promise.all(claims.map((claim) => resourceStore.claimAction(claim)));
    expect(results.filter((result) => result === 'claimed')).toHaveLength(1);
    expect(results.filter((result) => result === 'conflict')).toHaveLength(1);
    const winner = claims[results.indexOf('claimed')]!;
    const restarted = new SqlGenuiStore(postgresEngine(pool, { detached: true }));
    expect(await restarted.claimAction(winner)).toBe('claimed');
    expect(
      await restarted.claimAction({ ...winner, draftParams: { text: '不同的动作内容' } })
    ).toBe('rejected');
    expect((await restarted.getSurface(scope, base.surfaceId))?.dataRevision).toBe(1);
  });
});
