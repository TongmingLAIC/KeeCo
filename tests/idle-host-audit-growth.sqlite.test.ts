import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { Context } from '@keeco/cordis';
import { SqliteDatabase } from '@keeco/storage';
import {
  openSqliteAuthorityCeilingSource,
  AuthorizationPortService,
  openSqliteAuthorizationAuditStore
} from '@keeco/identity';
import type { AgendaInvocation } from '@keeco/plugins/agenda';
import { createAgendaService, startAgendaReminderPump } from '@keeco/plugins/agenda';
import { todosRelease } from '@keeco/plugins/todos';
import { localKernelAdmission } from '../apps/api/src/local-kernel-admission.js';
import { localAgendaAuthority } from '../apps/api/src/local-agenda-authority.js';
import { ensureTestLocalOwner } from './helpers/local-owner.js';
import { openSqliteAgendaStore } from './helpers/local-stores.js';
import { openLocalTodos } from './helpers/local-todos.js';

/**
 * Issue #615: background work repeats without end. Even with empty agenda/todos,
 * each scan used to authorize and persist an `application.invoke` allow, so the
 * durable audit table grew with uptime. This drives the real local authorities
 * over an isolated SQLite host and asserts idle ticks stop adding rows while
 * revocation, disablement and real deliveries still audit.
 */

const cleanup: (() => Promise<unknown> | unknown)[] = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const close of cleanup.splice(0).reverse()) await close();
});

async function world() {
  const root = await mkdtemp(join(tmpdir(), 'keeco-idle-audit-'));
  cleanup.push(() => rm(root, { recursive: true, force: true }));
  const db = await SqliteDatabase.open(join(root, 'isolated.sqlite'));
  cleanup.push(() => db.close());
  const owner = await ensureTestLocalOwner(db);
  const ceilings = await openSqliteAuthorityCeilingSource(db);
  const proof = await ceilings.ceiling({
    subject: { kind: 'local-owner', ownerId: owner.ownerId },
    workspaceId: 'personal'
  });
  if (!proof.ok || !proof.facts.localOwnerAuthentication) throw new Error('owner_proof_missing');
  const principal = {
    ...proof.facts.localOwnerAuthentication,
    scope: { tenantId: owner.tenantId, userId: owner.userId }
  };
  const audit = await openSqliteAuthorizationAuditStore(db);
  const ctx = new Context();
  cleanup.push(() => ctx.fiber.dispose());
  const port = new AuthorizationPortService(ctx, {
    hostAuthority: 'device',
    auditRequired: true,
    auditSink: (entry) => audit.append(entry)
  });
  const counts = async () => {
    const row = (
      await db.query(
        "SELECT count(*) AS n FROM authorization_decisions WHERE action='application.invoke' AND effect='allow' AND resource_type IN ('agenda','todos')"
      )
    ).rows[0]!;
    return Number(row.n);
  };
  return { db, owner, principal, port, counts };
}

it('audits the background work of a kernel plugin once, and none of it while disabled', async () => {
  vi.useFakeTimers({ now: new Date('2026-11-02T02:00:00Z'), toFake: ['Date'] });
  const w = await world();
  const plugin = todosRelease.packageKey;
  const active = { value: true };
  const binding = { installationId: 'todos' } as never;
  const admission = localKernelAdmission({
    plugin: () => ({
      context: async () => (active.value ? binding : null),
      resolve: async () => (active.value ? binding : null),
      assert: async () => {},
      withCommit: async (_actor, _binding, action) => action()
    }),
    authorization: w.port,
    owner: async () => w.owner,
    proof: async () => w.principal,
    policy: async (_ownerId, _permission, action) => action()
  });
  w.port.evaluator('todos', admission.evaluator(plugin));
  const { kernel, state, close } = await openLocalTodos(w.db, w.owner, { admission });
  cleanup.push(close);
  const day = async (date: number) => {
    vi.setSystemTime(new Date(Date.UTC(2026, 10, date, 3)));
    await kernel.jobs.runDue();
  };
  await day(2);
  expect(await w.counts()).toBe(1);
  for (const date of [3, 4, 5]) await day(date);
  active.value = false;
  await day(6);
  active.value = true;
  await day(7);
  expect(state.failures).toEqual([]);
  const effects = (
    await w.db.query("SELECT effect FROM authorization_decisions WHERE resource_type='todos'")
  ).rows.map((row) => String(row.effect));
  expect(effects).toEqual(['allow']);
});

it('stops growing the audit table across idle agenda reminder scans, and resumes on re-enable', async () => {
  const w = await world();
  const pluginActive = { value: true };
  const store = await openSqliteAgendaStore(w.db);
  const service = createAgendaService({
    store,
    now: () => new Date('2026-11-02T02:00:00.000Z'),
    validateAccount: async (id) => {
      if (id !== w.owner.ownerId) throw Error('wrong_owner');
    }
  });
  cleanup.push(() => service.dispose());
  const authority = await localAgendaAuthority({
    database: w.db,
    store,
    plugin: () => ({
      resolve: async () => (pluginActive.value ? ({ installationId: 'agenda' } as never) : null),
      assert: async () => {},
      withCommit: async (_actor, _binding, action) => action()
    }),
    authorization: w.port,
    owner: async () => w.owner,
    policy: async (_ownerId, _capability, action) => action()
  });
  w.port.evaluator('agenda', authority.evaluator);
  const invocation: AgendaInvocation = { kind: 'background', principal: w.principal };
  const port = {
    account: async () => w.owner.ownerId,
    sync: async () => ({ supported: true, shown: [], failed: [] })
  };
  const pump = startAgendaReminderPump(
    createAgendaService({
      ...authority,
      store,
      now: () => new Date('2026-11-02T02:00:00.000Z'),
      validateAccount: async (id) => {
        if (id !== w.owner.ownerId) throw Error('wrong_owner');
      }
    }),
    port,
    async () => invocation
  );
  cleanup.push(() => pump.dispose());
  await pump.tick();
  expect(await w.counts()).toBe(1);
  for (let tick = 0; tick < 4; tick++) await pump.tick();
  expect(await w.counts()).toBe(1);
  // A disabled installation stops the reminder scan; re-enabling resumes it
  // without a duplicate allow row.
  pluginActive.value = false;
  await pump.tick();
  pluginActive.value = true;
  await pump.tick();
  await pump.tick();
  expect(await w.counts()).toBe(1);
  const effects = (
    await w.db.query(
      "SELECT effect FROM authorization_decisions WHERE resource_type='agenda' ORDER BY rowid"
    )
  ).rows.map((row) => String(row.effect));
  expect(effects).toEqual(['allow']);
});
