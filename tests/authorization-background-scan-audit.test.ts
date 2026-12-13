import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, expect, it } from 'vitest';
import { Context } from '@keeco/cordis';
import { SqliteDatabase } from '@keeco/storage';
import { newEntityId } from '@keeco/ids';
import type { AuthorizationRequest, Decision, Principal } from '@keeco/contracts';
import {
  AuthorizationPortService,
  openSqliteAuthorizationAuditStore,
  type AuthorizationAuditEntry
} from '@keeco/identity';

/**
 * Issue #615: an idle local host scans agenda/todos every 15s. Each scan
 * authorizes `application.invoke` and the port persists every allow, so the
 * audit table grows without bound even when nothing is due. A trusted
 * `backgroundScan` marker coalesces repeated identical allows into one row
 * while still recording the first allow, any change of decision, and every
 * non-background decision.
 */

const contexts: Context[] = [];
const dirs: string[] = [];
const databases: SqliteDatabase[] = [];
afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.fiber.dispose();
  for (const db of databases.splice(0)) await db.close();
  for (const root of dirs.splice(0)) await rm(root, { recursive: true, force: true });
});

const scope = { tenantId: 'tenant-1', userId: 'user-1' };
const ownerPrincipal: Principal = {
  kind: 'local-owner',
  ownerId: 'owner-1',
  deviceId: 'device-1',
  scope,
  proof: { kind: 'loopback', channel: 'trusted-host', verifiedAt: '2026-11-29T00:00:00.000Z' }
};

async function world() {
  const root = await mkdtemp(join(tmpdir(), 'keeco-scan-audit-'));
  dirs.push(root);
  const db = await SqliteDatabase.open(join(root, 'audit.sqlite'));
  databases.push(db);
  const store = await openSqliteAuthorizationAuditStore(db);
  const ctx = new Context();
  contexts.push(ctx);
  const port = new AuthorizationPortService(ctx, {
    hostAuthority: 'device',
    auditRequired: true,
    auditSink: (entry: AuthorizationAuditEntry) => store.append(entry)
  });
  let allow = true;
  let policyVersion = 'todos-local-owner-v1';
  port.evaluator('todos', {
    authority: 'device',
    evaluate: async (): Promise<Decision> =>
      allow
        ? {
            effect: 'allow',
            decisionId: newEntityId(),
            policyVersion,
            expiresAt: null,
            obligations: [{ kind: 'audit' }]
          }
        : { effect: 'deny', decisionId: newEntityId(), reason: 'todos_owner_required' }
  });
  const rows = async () =>
    (await db.query('SELECT effect, payload FROM authorization_decisions ORDER BY rowid')).rows;
  return {
    db,
    port,
    rows,
    setAllow: (value: boolean) => {
      allow = value;
    },
    setPolicy: (value: string) => {
      policyVersion = value;
    }
  };
}

const scanRequest = (operation = 'todos.read'): AuthorizationRequest => ({
  principal: ownerPrincipal,
  action: 'application.invoke',
  resource: { type: 'todos', id: 'owner-1', scope },
  context: { operation, backgroundScan: true }
});
const liveRequest = (operation = 'todos.read'): AuthorizationRequest => ({
  principal: ownerPrincipal,
  action: 'application.invoke',
  resource: { type: 'todos', id: 'owner-1', scope },
  context: { operation }
});

it('persists one allow for repeated identical background scans', async () => {
  const w = await world();
  for (let tick = 0; tick < 5; tick++)
    expect((await w.port.authorize(scanRequest())).effect).toBe('allow');
  expect(await w.rows()).toHaveLength(1);
});

it('writes a new row when the scan decision changes and again when it recovers', async () => {
  const w = await world();
  await w.port.authorize(scanRequest());
  w.setAllow(false);
  expect((await w.port.authorize(scanRequest())).effect).toBe('deny');
  w.setAllow(true);
  await w.port.authorize(scanRequest());
  await w.port.authorize(scanRequest());
  expect((await w.rows()).map((row) => row.effect)).toEqual(['allow', 'deny', 'allow']);
});

it('writes again when the allow policy shape changes', async () => {
  const w = await world();
  await w.port.authorize(scanRequest());
  w.setPolicy('todos-local-owner-v2');
  await w.port.authorize(scanRequest());
  await w.port.authorize(scanRequest());
  expect(await w.rows()).toHaveLength(2);
});

it('keeps every unmarked decision, including repeated live reads', async () => {
  const w = await world();
  for (let read = 0; read < 3; read++) await w.port.authorize(liveRequest());
  expect(await w.rows()).toHaveLength(3);
});

it('never treats a failed durable write as an already-audited scan', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-scan-fail-'));
  dirs.push(root);
  const db = await SqliteDatabase.open(join(root, 'audit.sqlite'));
  databases.push(db);
  let fail = true;
  const ctx = new Context();
  contexts.push(ctx);
  const port = new AuthorizationPortService(ctx, {
    hostAuthority: 'device',
    auditRequired: true,
    auditTimeoutMs: 50,
    auditSink: async () => {
      if (fail) throw new Error('offline');
    }
  });
  port.evaluator('todos', {
    authority: 'device',
    evaluate: async (): Promise<Decision> => ({
      effect: 'allow',
      decisionId: newEntityId(),
      policyVersion: 'todos-local-owner-v1',
      expiresAt: null,
      obligations: [{ kind: 'audit' }]
    })
  });
  expect((await port.authorize(scanRequest())).effect).toBe('unavailable');
  fail = false;
  expect((await port.authorize(scanRequest())).effect).toBe('allow');
  expect((await port.authorize(scanRequest())).effect).toBe('allow');
});

it('separates scans by operation and keeps live reads distinct from scans', async () => {
  const w = await world();
  await w.port.authorize(scanRequest('todos.read'));
  await w.port.authorize(scanRequest('todos.read'));
  await w.port.authorize(scanRequest('todos.create'));
  await w.port.authorize(liveRequest('todos.read'));
  expect(await w.rows()).toHaveLength(3);
});
