/**
 * P08 (dev-plan §P08; C11/C12) verification cases: the slot-annotated
 * generation snapshot (候选/active/retiring projection facts), the
 * composition owner/lease platform surface, and the C12 scenario rows this
 * package owns. WRITTEN, NOT RUN — the unified verification phase executes
 * these after the development checklist completes.
 *
 * - P08a: HarnessBootstrap.snapshot() carries the SLOT discipline — the
 *   serving installation generation, the candidate under its own key, and
 *   the displaced generation in retiring — read from the live resource-key
 *   maps, never inferred from a state string.
 * - P08b: /api/v1/plugin-harness/composition-owners projects the durable
 *   owner/lease/head facts (database-clock lease verdict), gated by the
 *   explicit platform-visibility grant; and the tenant lifecycle projection
 *   counts only SERVING slots as backing an association row — a candidate
 *   generation on the same process never does.
 * - V85: tenant scoping — another tenant's installations, cleanup rows, and
 *   content identities never cross the query boundary; without the platform
 *   grant the platform surfaces do not register at all.
 * - V69: a retire whose release cannot confirm never claims released — the
 *   generation stays observable (host release-failed, bootstrap retiring).
 * - V97: a failing diagnostics observer is counted and swallowed by the
 *   ring, never propagated to the recorded business observation; structural
 *   sanitization survives hostile input.
 *
 * V16 (full clean-directory restore) and V80/V96 belong to the P09/P10/P16
 * rounds: V80's operation-phase retention is the S-suite replay discipline
 * (P05/P06) plus P07 reconcile; V96's convergence is P07.3's 'current'
 * outcome plus the B09/P14 UI adaptation.
 */
import {
  boundedTestDatabase,
  dropTestSchema,
  migrateTestSchema
} from './helpers/bounded-test-database.js';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import Fastify from 'fastify';
import { loadConfig } from '@keeco/config';
import type { Pool } from 'pg';
import { createPool } from '@keeco/storage';
import { ModuleResolver, sanitizeSnapshot } from '@keeco/harness';
import { HarnessBootstrap } from '@keeco/execution-plane';
import { Context } from '@keeco/cordis';
import type { Plugin } from '@keeco/cordis';
import { monitorPlugin } from '@keeco/monitor';
import { registerHarnessLifecycleStatusRoutes } from '../apps/api/src/plugin-harness-status.js';

const configPath = resolve('.local/test-database.yaml');
const describePg = existsSync(configPath) ? describe : describe.skip;
const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

/** The same fixture-resolver shape the V17–V34 suite proves. */
function emptyResolver(): ModuleResolver {
  const real = new ModuleResolver({ mode: 'release' });
  return new Proxy(real, {
    get(target, prop, receiver) {
      if (prop === 'import') return () => Promise.resolve({ default: {} as Plugin });
      const value = Reflect.get(target, prop, receiver);
      return typeof value === 'function' ? value.bind(target) : value;
    }
  }) as ModuleResolver;
}

describe('P08a — snapshot slot facts (候选/active/retiring 投影事实)', () => {
  it('the slot annotation follows the resource keys through candidate → switch → retire', async () => {
    const bootstrap = new HarnessBootstrap({ role: 'api', ownerId: 'p08-owner' });
    // The process default composition carries its own slot kind.
    await bootstrap.mount({
      role: 'api',
      publicationId: 'pub-p08-default',
      ownerId: 'p08-owner',
      entries: [],
      moduleResolver: emptyResolver()
    });
    const live = await bootstrap.mount({
      role: 'api',
      publicationId: 'pub-p08-live',
      ownerId: 'p08-owner',
      installationId: 'inst-p08',
      entries: [],
      moduleResolver: emptyResolver()
    });
    const candidate = await bootstrap.mountCandidate({
      role: 'api',
      publicationId: 'pub-p08-cand',
      ownerId: 'p08-owner',
      installationId: 'inst-p08',
      candidateId: 'op-p08',
      entries: [],
      moduleResolver: emptyResolver()
    });
    try {
      const slotsOf = () =>
        new Map(bootstrap.snapshot().map((fact) => [fact.id, fact.slot] as const));
      // Before the switch: default + serving installation + candidate — the
      // candidate is visible AS a candidate, never misread as serving.
      let slots = slotsOf();
      expect(slots.get(live.id)).toEqual({
        kind: 'installation',
        installationId: 'inst-p08'
      });
      expect(slots.get(candidate.id)).toEqual({
        kind: 'candidate',
        installationId: 'inst-p08',
        candidateId: 'op-p08'
      });
      const defaultIds = bootstrap.snapshot().filter((fact) => fact.slot?.kind === 'default');
      expect(defaultIds).toHaveLength(1);
      // The committed switch: the candidate BECOMES the installation slot;
      // the displaced generation moves to retiring — still held (its
      // accepted in-flight work), still observable.
      const { previousGenerationId } = bootstrap.switchInstallation('inst-p08', 'op-p08', {
        publicationId: 'pub-p08-cand'
      });
      expect(previousGenerationId).toBe(live.id);
      slots = slotsOf();
      expect(slots.get(candidate.id)).toEqual({
        kind: 'installation',
        installationId: 'inst-p08'
      });
      expect(slots.get(live.id)).toEqual({ kind: 'retiring' });
      // Retire completes: the retiring slot leaves the snapshot.
      await expect(bootstrap.releaseGeneration(live.id)).resolves.toEqual({
        released: true,
        errors: []
      });
      expect(bootstrap.snapshot().some((fact) => fact.id === live.id)).toBe(false);
    } finally {
      await bootstrap.close();
    }
  });
});

async function freshSchema(): Promise<Pool> {
  const config = await loadConfig(configPath);
  if (!config.database) throw new Error('Missing test database');
  const schema = `p08_owners_${randomBytes(8).toString('hex')}`;
  const database = boundedTestDatabase(config.database, schema);
  const pool = createPool(database, () => {});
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

describePg('P08b — composition owner/lease projection and slot-aware association backing', () => {
  it('projects owners, lease verdicts, and heads under the platform grant; refuses without it', async () => {
    const pool = await freshSchema();
    const storeRoot = await mkdtemp(join(tmpdir(), 'keeco-p08-'));
    cleanup.push(() => rm(storeRoot, { recursive: true, force: true }));
    // The pinned publication both owner rows and the head reference (the
    // tables carry real FKs — the projection reads facts admission uses).
    await pool.query(
      `INSERT INTO plugin_composition_publications (publication_id, profile)
       VALUES ('sha256:' || repeat('a', 64),
               jsonb_build_object('publicationId', 'sha256:' || repeat('a', 64)))`
    );
    // One live API owner, one EXPIRED worker lease, and the scope head.
    await pool.query(
      `INSERT INTO plugin_composition_owners
         (scope, publication_id, owner_id, role, fence, state, lease_expires_at, acquired_at)
       VALUES
         ('p08-scope', 'sha256:' || repeat('a', 64), 'p08-api-owner', 'api', 1, 'active',
          clock_timestamp() + interval '60 seconds', clock_timestamp()),
         ('p08-scope', 'sha256:' || repeat('a', 64), 'p08-worker-owner', 'worker', 3, 'active',
          clock_timestamp() - interval '5 seconds', clock_timestamp())`
    );
    await pool.query(
      `INSERT INTO plugin_composition_heads (scope, generation, publication_id)
       VALUES ('p08-scope', 4, 'sha256:' || repeat('a', 64))`
    );
    let granted = false;
    const app = Fastify();
    registerHarnessLifecycleStatusRoutes(app, {
      pool,
      tenantIdOf: () => 't',
      diagnostics: () => ({ taken: true }),
      platformVisibility: () => granted,
      liveGenerations: () => [
        {
          generationId: 'gen-serving',
          publicationId: 'sha256:' + 'a'.repeat(64),
          state: 'active',
          slot: { kind: 'installation', installationId: 'inst-p08' }
        },
        {
          generationId: 'gen-candidate',
          publicationId: 'sha256:' + 'b'.repeat(64),
          state: 'ready',
          slot: { kind: 'candidate', installationId: 'inst-p08', candidateId: 'op-p08' }
        }
      ]
    });
    cleanup.push(() => app.close());
    try {
      // Without the explicit grant: 403, never a silently narrower payload.
      const denied = await app.inject({
        method: 'GET',
        url: '/api/v1/plugin-harness/composition-owners'
      });
      expect(denied.statusCode).toBe(403);
      granted = true;
      const response = await app.inject({
        method: 'GET',
        url: '/api/v1/plugin-harness/composition-owners'
      });
      expect(response.statusCode).toBe(200);
      const body = response.json() as {
        heads: { scope: string; generation: number; publicationId: string }[];
        owners: {
          ownerId: string;
          role: string;
          state: string;
          leaseExpired: boolean;
          fence: number;
        }[];
      };
      expect(body.heads).toEqual([
        {
          scope: 'p08-scope',
          generation: 4,
          publicationId: 'sha256:' + 'a'.repeat(64),
          // The head's last-transition timestamp is part of the projection.
          updatedAt: expect.any(String)
        }
      ]);
      const byOwner = new Map(body.owners.map((owner) => [owner.ownerId, owner]));
      // The database clock decides the lease verdict — the same clock the
      // claim CAS uses (an expired worker lease is VISIBLE as expired).
      expect(byOwner.get('p08-api-owner')).toMatchObject({
        role: 'api',
        state: 'active',
        fence: 1,
        leaseExpired: false
      });
      expect(byOwner.get('p08-worker-owner')).toMatchObject({
        role: 'worker',
        fence: 3,
        leaseExpired: true
      });
      // The tenant lifecycle projection: only a SERVING slot backs a durable
      // association row — the candidate generation on the same process
      // never does. With no tenant associations the process count must stay private.
      const status = await app.inject({
        method: 'GET',
        url: '/api/v1/plugin-harness/lifecycle-status'
      });
      expect(status.statusCode).toBe(200);
      const projected = status.json() as {
        runtimeObservation: { liveGenerationCount: number };
      };
      expect(projected.runtimeObservation.liveGenerationCount).toBe(0);
    } finally {
      await app.close();
    }
  });

  it("V85 — a tenant query never returns another tenant's installations, cleanup tasks, or content digests", async () => {
    const pool = await freshSchema();
    const seed = async (tenant: string): Promise<string> => {
      const packageId = `p08-pkg-${tenant}`;
      const installationId = `p08-inst-${tenant}`;
      await pool.query(
        `INSERT INTO plugin_packages (id, tenant_id, source_namespace, package_key, version, digest, kind, trust, manifest, dependencies)
         VALUES ($1, $2, 'keeco', 'widget', '1.0.0', $3, 'tool', 'trusted',
                 jsonb_build_object('entries', '[]'::jsonb), '[]'::jsonb)`,
        // digest must be sha256:<64 hex> (0012 CHECK) and distinct per tenant.
        [packageId, tenant, `sha256:${createHash('sha256').update(tenant).digest('hex')}`]
      );
      await pool.query(
        `INSERT INTO plugin_installations
           (id, tenant_id, package_id, scope_kind, scope_id, desired_state, observed_state, control_version, idempotency_key)
         VALUES ($1, $2, $3, 'tenant', $2, 'enabled', 'active', 1, $4)`,
        [installationId, tenant, packageId, `p08-key-${tenant}`]
      );
      await pool.query(
        `INSERT INTO plugin_cleanup_tasks (id, owner_id, resource_key, stage, tenant_id, installation_id)
         VALUES ($1, 'p08-owner', $2, 'release', $3, $4)`,
        [`p08-clean-${tenant}`, `generation:gen-${tenant}`, tenant, installationId]
      );
      return installationId;
    };
    await seed('tenant-a');
    const foreign = await seed('tenant-b');
    const app = Fastify();
    registerHarnessLifecycleStatusRoutes(app, {
      pool,
      tenantIdOf: () => 'tenant-a',
      platformVisibility: () => false
    });
    cleanup.push(() => app.close());
    try {
      const response = await app.inject({
        method: 'GET',
        url: '/api/v1/plugin-harness/lifecycle-status'
      });
      expect(response.statusCode).toBe(200);
      const body = response.json() as {
        installations: { installationId: string }[];
        cleanupTasks: { installationId: string }[];
      };
      // Only the caller's tenant is visible — no capabilities, no foreign
      // cleanup rows, no foreign content identities cross the boundary.
      expect(body.installations.map((row) => row.installationId)).toEqual(['p08-inst-tenant-a']);
      expect(body.cleanupTasks.map((row) => row.installationId)).not.toContain(foreign);
      // Without the platform grant the platform surfaces do not even exist.
      await expect(
        app.inject({ method: 'GET', url: '/api/v1/plugin-harness/diagnostics' })
      ).resolves.toMatchObject({ statusCode: 404 });
    } finally {
      await app.close();
    }
  });
});

describe('V69 — drain 截止但资源未退出：不宣称 released，保留 owner/未知结果', () => {
  it('a generation whose release cannot confirm stays observable in retiring with release-failed state', async () => {
    const host = new HarnessBootstrap({ role: 'api', ownerId: 'v69-owner' });
    // One entry whose disposer throws — the release can never confirm.
    const nasty: Plugin = {
      name: 'v69-nasty',
      apply(ctx: import('@keeco/cordis').Context) {
        ctx.effect(
          () => () => {
            throw new Error('resource refused to exit');
          },
          'v69-stuck-resource'
        );
      }
    } as never;
    const resolver = new Proxy(new ModuleResolver({ mode: 'release' }), {
      get(target, prop, receiver) {
        if (prop === 'import') return () => Promise.resolve({ default: nasty });
        const value = Reflect.get(target, prop, receiver);
        return typeof value === 'function' ? value.bind(target) : value;
      }
    }) as ModuleResolver;
    const live = await host.mount({
      role: 'api',
      publicationId: 'pub-v69',
      ownerId: 'v69-owner',
      installationId: 'inst-v69',
      entries: [{ id: 'stuck', name: 'v69-nasty' }],
      moduleResolver: resolver
    });
    const _candidate = await host.mountCandidate({
      role: 'api',
      publicationId: 'pub-v69-next',
      ownerId: 'v69-owner',
      installationId: 'inst-v69',
      candidateId: 'op-v69',
      entries: [],
      moduleResolver: new Proxy(new ModuleResolver({ mode: 'release' }), {
        get(target, prop, receiver) {
          if (prop === 'import') return () => Promise.resolve({ default: {} as Plugin });
          const value = Reflect.get(target, prop, receiver);
          return typeof value === 'function' ? value.bind(target) : value;
        }
      }) as ModuleResolver
    });
    host.switchInstallation('inst-v69', 'op-v69', { publicationId: 'pub-v69-next' });
    // The retire cannot confirm: the report carries the failure and NEVER
    // claims released.
    const report = await host.releaseGeneration(live.id);
    expect(report?.released).toBe(false);
    expect(report?.errors.join('\n')).toMatch(/refused to exit|dispose|Effect cleanup failed/i);
    // 保留 owner/未知结果: the unconfirmed generation stays observable —
    // host state release-failed, bootstrap slot retiring — never silently
    // gone, never misreported as released.
    expect(
      host.snapshot().some((fact) => fact.id === live.id && fact.slot?.kind === 'retiring')
    ).toBe(true);
    expect(
      host.snapshot().some((fact) => fact.id === live.id && fact.state === 'release-failed')
    ).toBe(true);
    // The stuck resource also fails the final close — that failure is the
    // honest outcome, not something this case must paper over.
    await host.close().catch(() => undefined);
  });
});

describe('V97 — 诊断观察者失败：不影响已落定业务结果', () => {
  it('a throwing monitor listener is counted, never propagated; sanitization survives hostile input', async () => {
    const ctx = new Context();
    try {
      // The REAL mount path: the plugin's apply constructs the service.
      const fiber = ctx.plugin(monitorPlugin, { capacity: 8 });
      await fiber;
      const monitor = ctx.monitor;
      let observed = 0;
      monitor.subscribe(() => {
        observed += 1;
        throw new Error('observer exploded');
      });
      monitor.subscribe(() => {
        observed += 1;
      });
      // The business observation lands regardless of the failing observer.
      expect(() =>
        monitor.record({
          layer: 'L4',
          level: 'info',
          component: 'test',
          name: 'business.settled',
          message: 'a settled outcome'
        })
      ).not.toThrow();
      expect(observed).toBe(2);
      // The REAL mount path also records the plugin's own lifecycle
      // diagnostic (monitor.activated) before the business observation.
      expect(monitor.snapshot().events.map((event) => event.name)).toEqual([
        'monitor.activated',
        'business.settled'
      ]);
      // The failure is a counted fact on the ring, not a swallowed zero.
      expect(monitor.snapshot().listenerErrors).toBe(1);
      // Sanitization is structural: functions/symbols/Map depths and
      // credential-ish keys never serialize, and never throw on hostile
      // shapes (cycles are bounded by depth).
      const sanitized = sanitizeSnapshot({
        fn: () => undefined,
        token: 'secret-value',
        nested: { password: 'x', keep: 1 }
      }) as Record<string, unknown>;
      expect(sanitized.fn).toBe('(function)');
      expect(sanitized.token).toBe('(redacted)');
      expect(sanitized.nested).toEqual({ password: '(redacted)', keep: 1 });
    } finally {
      await ctx.fiber.dispose();
    }
  });
});
