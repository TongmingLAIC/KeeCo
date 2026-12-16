import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { newEntityId } from '@keeco/ids';
import { SqliteDatabase, sqliteEngine } from '@keeco/storage';
import type { ResourceIdentity } from '@keeco/identity';
import { SqlMemoryScopeAuthority } from '@keeco/execution-plane';

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

async function world() {
  const root = await mkdtemp(join(tmpdir(), 'keeco-memory-scope-authority-'));
  cleanup.push(() => rm(root, { recursive: true, force: true }));
  const db = await SqliteDatabase.open(join(root, 'isolated.sqlite'));
  cleanup.push(() => db.close());
  for (const sql of [
    'CREATE TABLE identity_roles(id TEXT PRIMARY KEY,code TEXT NOT NULL,deleted INTEGER NOT NULL)',
    'CREATE TABLE identity_user_roles(user_id TEXT NOT NULL,role_id TEXT NOT NULL,PRIMARY KEY(user_id,role_id))',
    'CREATE TABLE identity_accounts(id TEXT PRIMARY KEY,status TEXT NOT NULL)',
    'CREATE TABLE identity_account_memberships(user_id TEXT PRIMARY KEY,account_id TEXT NOT NULL,tenant_id TEXT NOT NULL,status TEXT NOT NULL)',
    'CREATE TABLE projects(id TEXT PRIMARY KEY,tenant_id TEXT NOT NULL,owner_account_id TEXT NOT NULL,owner_user_id TEXT NOT NULL,name TEXT NOT NULL,lifecycle TEXT NOT NULL)',
    'CREATE TABLE agents(id TEXT PRIMARY KEY,tenant_id TEXT NOT NULL,name TEXT NOT NULL,created_by TEXT NOT NULL)'
  ])
    await db.query(sql);
  const tenantId = newEntityId(),
    accountId = newEntityId(),
    userId = newEntityId(),
    otherUser = newEntityId(),
    projectId = newEntityId(),
    ownAgent = newEntityId(),
    otherAgent = newEntityId(),
    adminRole = newEntityId();
  await db.query("INSERT INTO identity_accounts VALUES(?,'active')", [accountId]);
  await db.query("INSERT INTO identity_account_memberships VALUES(?,?,?,'linked')", [
    userId,
    accountId,
    tenantId
  ]);
  await db.query("INSERT INTO projects VALUES(?,?,?,?,'Plan','active')", [
    projectId,
    tenantId,
    accountId,
    userId
  ]);
  // A name is the JSON scalar 0306 stores, not a bare text.
  await db.query('INSERT INTO agents VALUES(?,?,? ,?)', [
    ownAgent,
    tenantId,
    JSON.stringify('Own'),
    userId
  ]);
  await db.query('INSERT INTO agents VALUES(?,?,?,?)', [
    otherAgent,
    tenantId,
    JSON.stringify('Other'),
    otherUser
  ]);
  await db.query("INSERT INTO identity_roles VALUES(?,'tenant_admin',0)", [adminRole]);
  const identity: ResourceIdentity = {
    accountId,
    personal: true,
    members: [{ id: userId, tenant_id: tenantId, kind: 'team', name: 'Team' }]
  };
  let current: ResourceIdentity | null = identity;
  const engine = sqliteEngine(db);
  const authority = new SqlMemoryScopeAuthority(engine, async () => current);
  const actor = { user: { id: userId, tenantId } };
  return {
    db,
    engine,
    authority,
    actor,
    ids: { tenantId, accountId, userId, projectId, ownAgent, otherAgent, adminRole },
    revokeIdentity: () => (current = null)
  };
}

it('grants a member only its own projects and agents, and an administrator its tenant', async () => {
  const { db, authority, actor, ids } = await world();
  const member = await authority.scopes(actor);
  expect(member.map((scope) => [scope.kind, scope.id, scope.writable])).toEqual([
    ['agent', ids.ownAgent, true],
    ['global', 'public', false],
    ['personal', ids.accountId, true],
    ['project', ids.projectId, true],
    ['team', ids.tenantId, false]
  ]);
  await db.query('INSERT INTO identity_user_roles VALUES(?,?)', [ids.userId, ids.adminRole]);
  const admin = await authority.scopes(actor);
  expect(admin.filter((scope) => scope.kind === 'agent').map((scope) => scope.id)).toEqual(
    [ids.ownAgent, ids.otherAgent].sort()
  );
  expect(admin.find((scope) => scope.kind === 'team')?.writable).toBe(true);
});

it.each([
  ['the membership leaves', "UPDATE identity_account_memberships SET status='left'"],
  ['the account is suspended', "UPDATE identity_accounts SET status='suspended'"],
  ['the project is archived', "UPDATE projects SET lifecycle='archived'"],
  ['the agent is renamed', 'UPDATE agents SET name=\'"Renamed"\'']
])('refuses a held decision once %s', async (_case, change) => {
  const { db, engine, authority, actor } = await world();
  const decided = await authority.scopes(actor);
  await engine.transact((tx) => authority.hold(tx, actor, true, decided));
  await db.query(change);
  await expect(
    engine.transact((tx) => authority.hold(tx, actor, true, decided))
  ).rejects.toMatchObject({ code: 'memory_denied' });
});

it('refuses a held decision when a role it rests on is deleted or the identity is gone', async () => {
  const { db, engine, authority, actor, ids, revokeIdentity } = await world();
  await db.query('INSERT INTO identity_user_roles VALUES(?,?)', [ids.userId, ids.adminRole]);
  const decided = await authority.scopes(actor);
  await engine.transact((tx) => authority.hold(tx, actor, true, decided));
  await db.query('UPDATE identity_roles SET deleted=1');
  await expect(
    engine.transact((tx) => authority.hold(tx, actor, true, decided))
  ).rejects.toMatchObject({ code: 'memory_denied' });
  revokeIdentity();
  await expect(authority.scopes(actor)).rejects.toMatchObject({ code: 'memory_denied' });
});
