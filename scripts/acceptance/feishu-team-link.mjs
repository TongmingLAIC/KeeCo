import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { loadConfig, configSchema } from '@keeco/config';
import { createPool, migrate, postgresEngine } from '@keeco/storage';
import { newEntityId } from '@keeco/ids';
import { AccountIdentityService, LoginThrottle, SqlIdentityStore } from '@keeco/identity';
import { buildApp } from '../../apps/api/dist/app.js';
import { linkFeishuMember } from '../maintenance/link-feishu-member.mjs';

const loaded = await loadConfig('.local/test-database.yaml');
assert.ok(loaded.database);
const schema = `feishu_team_${randomBytes(8).toString('hex')}`;
const database = { ...loaded.database, schema };
const pool = createPool(database, () => {});
const directory = await mkdtemp(resolve(tmpdir(), 'keeco-feishu-team-'));
const cookieName = `test_${schema}`;
let app;
try {
  await migrate(pool, resolve('migrations'), schema);
  const tenantId = newEntityId(),
    memberId = newEntityId(),
    teamId = newEntityId();
  await new SqlIdentityStore(postgresEngine(pool, { detached: true })).createUser({
    id: memberId,
    tenantId,
    email: 'member@example.test',
    displayName: 'Member',
    roles: ['member'],
    passwordHash: 'unusable:test'
  });
  await pool.query('INSERT INTO teams(id,tenant_id,name) VALUES($1,$2,$3)', [
    teamId,
    tenantId,
    '全职'
  ]);
  await pool.query('INSERT INTO team_members(team_id,user_id) VALUES($1,$2)', [teamId, memberId]);
  const accounts = new AccountIdentityService(pool, {
    sessionTtlMs: 60000,
    rememberMeTtlMs: 120000,
    throttle: new LoginThrottle({ maxAttempts: 5, lockoutMs: 1000 })
  });
  const subject = {
    clientId: 'test-app',
    openId: 'test-open',
    externalOrg: 'test-org',
    email: 'member@example.test',
    displayName: 'Member'
  };
  const signedIn = await accounts.authenticateFeishu(subject, { ip: null, userAgent: null });
  assert.equal(signedIn.kind, 'account');
  const accountId = signedIn.login.principal.authentication.accountId;
  const repair = {
    accountId,
    tenantId,
    memberId,
    clientId: subject.clientId,
    openId: subject.openId,
    externalOrg: subject.externalOrg,
    reason: 'Isolated operator-confirmed test'
  };
  app = (
    await buildApp(
      configSchema.parse({
        database,
        artifacts: { directory },
        identity: { cookieName },
        secrets: { masterKey: randomBytes(32).toString('base64') },
        logging: { level: 'silent' }
      })
    )
  ).app;
  const headers = { cookie: `${cookieName}=${signedIn.login.token}` };
  const contexts = async () => {
    const r = await app.inject({ url: '/api/v1/account/contexts', headers });
    assert.equal(r.statusCode, 200, r.body);
    return r.json().contexts;
  };
  assert.equal((await contexts()).length, 1);
  const before = await pool.query(
    'SELECT id,tenant_id,roles,password_hash FROM identity_users WHERE id=$1',
    [memberId]
  );
  await assert.rejects(linkFeishuMember(pool, { ...repair, openId: 'wrong' }, true));
  const preview = await linkFeishuMember(pool, repair);
  assert.equal(preview.applied, false);
  assert.equal((await contexts()).length, 1);
  const applied = await linkFeishuMember(pool, repair, true);
  assert.deepEqual(applied.teams, [teamId]);
  assert.deepEqual(
    (
      await pool.query('SELECT id,tenant_id,roles,password_hash FROM identity_users WHERE id=$1', [
        memberId
      ])
    ).rows,
    before.rows
  );
  const linked = (await contexts()).find((c) => c.tenantId === tenantId);
  assert.equal(linked.state, 'active');
  assert.deepEqual(linked.teams, [{ id: teamId, name: '全职' }]);
  assert.equal((await linkFeishuMember(pool, repair, true)).alreadyLinked, true);
  const repeated = await accounts.authenticateFeishu(subject, { ip: null, userAgent: null });
  assert.equal(repeated.login.principal.authentication.accountId, accountId);
  const other = await accounts.authenticateFeishu(
    { ...subject, openId: 'different-subject' },
    { ip: null, userAgent: null }
  );
  assert.notEqual(other.login.principal.authentication.accountId, accountId);
  assert.equal(
    (
      await pool.query(
        'SELECT 1 FROM identity_account_memberships WHERE account_id=$1 AND tenant_id=$2',
        [other.login.principal.authentication.accountId, tenantId]
      )
    ).rowCount,
    0
  );
  const leave = await app.inject({
    method: 'POST',
    url: '/api/v1/account/contexts/leave',
    headers,
    payload: { contextId: memberId }
  });
  assert.equal(leave.statusCode, 200, leave.body);
  const after = (await contexts()).find((c) => c.id === memberId);
  assert.equal(after.state, 'left');
  assert.deepEqual(after.teams, []);
  await accounts.authenticateFeishu(subject, { ip: null, userAgent: null });
  assert.equal((await contexts()).find((c) => c.id === memberId).state, 'left');
  assert.ok((await contexts()).some((c) => c.kind === 'personal' && c.state === 'active'));
  console.log(
    JSON.stringify({
      passed: true,
      checks: [
        'operator-proof',
        'dry-run',
        'identity-preservation',
        'team-projection',
        'idempotency',
        'repeat-login',
        'no-email-merge',
        'leave-preserves-personal'
      ]
    })
  );
} finally {
  await app?.close();
  try {
    await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
  } finally {
    await pool.end();
    await rm(directory, { recursive: true, force: true });
  }
  console.log(JSON.stringify({ schemaRemoved: true, attachmentsRemoved: true }));
}
