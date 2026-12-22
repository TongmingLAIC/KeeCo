// Synthetic OAuth responses; all business writes use a disposable TEST schema.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { configSchema, loadConfig } from '@keeco/config';
import { createPool, migrate, postgresEngine } from '@keeco/storage';
import { newEntityId } from '@keeco/ids';
import { SecretsBox, generateMasterKey } from '@keeco/secrets';
import { SqlIdentityStore, hashPassword } from '@keeco/identity';
import { buildApp } from '../../apps/api/dist/app.js';

const { TextEncoder, Response, Headers } = globalThis;
const loaded = await loadConfig('.local/test-database.yaml');
assert.ok(loaded.database);
const schema = `feishu_email_${randomBytes(8).toString('hex')}`;
const database = { ...loaded.database, schema };
const directory = fs.mkdtempSync(resolve(tmpdir(), 'keeco-feishu-email-'));
const cookieName = `test_${schema}`;
const pool = createPool(database, () => {});
const masterKey = generateMasterKey();
const tenantId = newEntityId();
const originalFetch = globalThis.fetch;
const profiles = new Map();
const report = { passed: false, checks: [], schemasRemoved: false, attachmentsRemoved: false };
let app;
const check = (name) => {
  report.checks.push(name);
  console.log(`PASS ${name}`);
};
try {
  await migrate(pool, resolve('migrations'), schema);
  const hostId = newEntityId();
  await pool.query(
    "INSERT INTO platform_login_hosts(id,hostname,feishu_enabled) VALUES ($1,'login.example.test',true)",
    [hostId]
  );
  await pool.query(
    `INSERT INTO platform_oauth_settings(host_id,provider,enabled,client_id,client_secret_sealed,redirect_uri)
    VALUES ($1,'feishu',true,'email-link-app',$2,'https://login.example.test/auth/callback/feishu')`,
    [
      hostId,
      new SecretsBox({ masterKey }).encrypt(
        'synthetic-secret',
        new TextEncoder().encode('platform-oauth-secret')
      )
    ]
  );
  globalThis.fetch = async (url, init) => {
    if (String(url) === 'https://accounts.feishu.cn/oauth/v3/token') {
      const body = Object.fromEntries(new globalThis.URLSearchParams(init.body));
      assert.equal(body.client_secret, 'synthetic-secret');
      assert.ok(profiles.has(body.code));
      return Response.json({ code: 0, access_token: body.code });
    }
    assert.equal(String(url), 'https://open.feishu.cn/open-apis/authen/v1/user_info');
    const code = new Headers(init.headers).get('authorization').replace('Bearer ', '');
    return Response.json({ code: 0, data: profiles.get(code) });
  };
  ({ app } = await buildApp(
    configSchema.parse({
      database,
      runtime: { tenantId },
      artifacts: { directory },
      identity: { cookieName, cookieSecure: true },
      secrets: { masterKey },
      logging: { level: 'silent' }
    })
  ));
  const count = async () =>
    (await pool.query('SELECT count(*)::int n FROM identity_accounts')).rows[0].n;
  const bindings = async (account) =>
    (
      await pool.query(
        'SELECT count(*)::int n FROM identity_account_external_identities WHERE account_id=$1',
        [account]
      )
    ).rows[0].n;
  const legacy = async (email, otherTenant = tenantId) => {
    const userId = newEntityId();
    await new SqlIdentityStore(postgresEngine(pool, { detached: true })).createUser({
      id: userId,
      tenantId: otherTenant,
      email,
      displayName: 'Original user',
      roles: ['tenant_admin'],
      passwordHash: await hashPassword('Original-password-123')
    });
    const accountId = (
      await pool.query('SELECT account_id FROM identity_account_memberships WHERE user_id=$1', [
        userId
      ])
    ).rows[0].account_id;
    return { userId, accountId, email };
  };
  const profile = (email, open_id) => ({
    email,
    open_id,
    tenant_key: 'verified-org',
    name: 'Feishu profile'
  });
  const start = async (subject) => {
    const state = randomBytes(32).toString('hex');
    const r = await app.inject({
      url: `/api/center/v1/auth/feishu/authorize?state=${state}`,
      headers: { host: 'login.example.test' }
    });
    assert.equal(r.statusCode, 302);
    const cookie = [r.headers['set-cookie']]
      .flat()
      .map((v) => v.split(';')[0])
      .join('; ');
    const code = randomBytes(24).toString('hex');
    profiles.set(code, subject);
    return { state, code, cookie };
  };
  const callback = (a, extra = {}) =>
    app.inject({
      method: 'POST',
      url: '/api/center/v1/auth/feishu/callback',
      headers: {
        host: 'login.example.test',
        origin: 'https://login.example.test',
        cookie: a.cookie
      },
      payload: { state: a.state, authCode: a.code, ...extra }
    });
  const login = async (subject) => callback(await start(subject));
  const cookie = (r) =>
    [r.headers['set-cookie']]
      .flat()
      .filter((v) => typeof v === 'string' && v.startsWith(cookieName + '='))
      .map((v) => v.split(';')[0])
      .join('; ');
  const linked = async (subject, expected) => {
    const r = await login(subject);
    assert.equal(r.statusCode, 200, r.body);
    assert.equal(r.json().accountId, expected);
    assert.equal(r.json().bindingRequired, undefined);
    const me = await app.inject({ url: '/api/v1/me', headers: { cookie: cookie(r) } });
    assert.equal(me.statusCode, 200, me.body);
    assert.equal(me.json().accountId, expected);
    return r;
  };
  const manual = async (subject) => {
    const attempt = await start(subject);
    const r = await callback(attempt);
    assert.equal(r.statusCode, 200, r.body);
    assert.equal(r.json().bindingRequired, true);
    assert.equal(r.json().accountId, undefined);
    const forced = await app.inject({
      method: 'POST',
      url: '/api/center/v1/auth/feishu/complete',
      headers: {
        host: 'login.example.test',
        origin: 'https://login.example.test',
        cookie: attempt.cookie
      },
      payload: { action: 'register', confirm: true, flowToken: r.json().flowToken }
    });
    assert.ok([401, 409].includes(forced.statusCode), forced.body);
    return r;
  };
  const original = await legacy('original@example.test');
  const duplicatePassword = await app.inject({
    method: 'POST',
    url: '/api/v1/auth/register',
    payload: { email: 'ORIGINAL@example.test', password: 'Isolated-Password-123' }
  });
  assert.equal(duplicatePassword.statusCode, 409, duplicatePassword.body);
  const state = async () =>
    (
      await pool.query(
        `SELECT u.id,u.email,u.password_hash,u.roles,u.tenant_id,a.id AS account_id,a.authentication_mode,a.owner_user_id
    FROM identity_users u JOIN identity_accounts a ON a.owner_user_id=u.id WHERE u.id=$1`,
        [original.userId]
      )
    ).rows[0];
  const before = await state(),
    beforeCount = await count();
  const first = await linked(
    profile(' ORIGINAL@EXAMPLE.TEST ', 'original-subject'),
    original.accountId
  );
  const loginAudit = (
    await pool.query(
      'SELECT method,outcome,user_id,account_id FROM login_events WHERE user_id=$1 ORDER BY created_at DESC LIMIT 1',
      [original.userId]
    )
  ).rows[0];
  assert.deepEqual(loginAudit, {
    method: 'feishu',
    outcome: 'success',
    user_id: original.userId,
    account_id: original.accountId
  });
  check('feishu_success_is_persisted_with_authoritative_account');
  assert.deepEqual(await state(), before);
  assert.equal(await count(), beforeCount);
  assert.equal(await bindings(original.accountId), 1);
  const me = (await app.inject({ url: '/api/v1/me', headers: { cookie: cookie(first) } })).json();
  assert.deepEqual(me.roles, ['tenant_admin']);
  assert.equal(me.id, original.userId);
  const passwordLogin = await app.inject({
    method: 'POST',
    url: '/api/v1/auth/login',
    payload: { email: original.email, password: 'Original-password-123' }
  });
  assert.equal(passwordLogin.statusCode, 200, passwordLogin.body);
  assert.equal(passwordLogin.json().accountId, original.accountId);
  check('legacy_email_auto_links_preserving_account_password_roles_and_owner');
  await linked(profile('changed@example.test', 'original-subject'), original.accountId);
  await manual(profile(original.email, 'different-subject'));
  assert.equal(await bindings(original.accountId), 1);
  check('existing_binding_wins_and_other_subject_cannot_replace_it');

  const enterprise = await legacy('work@example.test');
  await linked(
    { ...profile('', 'enterprise-subject'), enterprise_email: 'WORK@example.test' },
    enterprise.accountId
  );
  check('enterprise_email_is_supported');
  const personal = await app.inject({
    method: 'POST',
    url: '/api/v1/auth/register',
    payload: { email: 'personal@example.test', password: 'Personal-password-123' }
  });
  assert.equal(personal.statusCode, 201, personal.body);
  await linked(profile('personal@example.test', 'personal-subject'), personal.json().accountId);
  assert.equal(
    (
      await app.inject({
        method: 'POST',
        url: '/api/v1/auth/login',
        payload: { email: 'personal@example.test', password: 'Personal-password-123' }
      })
    ).json().accountId,
    personal.json().accountId
  );
  check('password_account_adds_feishu_without_replacing_password');

  const concurrent = await legacy('concurrent@example.test');
  const repeat = await Promise.all([
    login(profile(concurrent.email, 'concurrent-subject')),
    login(profile(concurrent.email, 'concurrent-subject'))
  ]);
  for (const r of repeat) {
    assert.equal(r.statusCode, 200, r.body);
    assert.equal(r.json().accountId, concurrent.accountId);
  }
  assert.equal(await bindings(concurrent.accountId), 1);
  const contested = await legacy('contested@example.test');
  const contests = await Promise.all([
    login(profile(contested.email, 'contest-a')),
    login(profile(contested.email, 'contest-b'))
  ]);
  assert.equal(contests.filter((r) => r.json().accountId === contested.accountId).length, 1);
  assert.equal(contests.filter((r) => r.json().bindingRequired).length, 1);
  assert.equal(await bindings(contested.accountId), 1);
  check('concurrent_callbacks_are_idempotent_and_conflicting_subjects_do_not_race');

  const duplicateA = await legacy('duplicate@example.test');
  const duplicateB = await legacy('duplicate@example.test', newEntityId());
  await manual(profile('duplicate@example.test', 'duplicate-subject'));
  assert.equal(await bindings(duplicateA.accountId), 0);
  assert.equal(await bindings(duplicateB.accountId), 0);
  const separateA = await legacy('first-mail@example.test'),
    separateB = await legacy('second-mail@example.test');
  await manual({ ...profile(separateA.email, 'two-emails'), enterprise_email: separateB.email });
  assert.equal(await bindings(separateA.accountId), 0);
  assert.equal(await bindings(separateB.accountId), 0);
  check('duplicate_accounts_and_disagreeing_provider_emails_require_explicit_proof');
  const untouched = await count();
  await manual(profile('', 'no-email'));
  const forged = await callback(await start(profile('', 'forged-client-email')), {
    email: separateA.email,
    enterprise_email: separateA.email,
    accountId: separateA.accountId
  });
  assert.equal(forged.json().bindingRequired, true);
  assert.equal(await bindings(separateA.accountId), 0);
  assert.equal(await count(), untouched);
  check('missing_email_requires_proof_and_client_email_is_ignored');
  const created = await login(profile(' NEW@EXAMPLE.TEST ', 'new-account'));
  assert.equal(created.statusCode, 200, created.body);
  const newId = created.json().accountId;
  assert.ok(newId);
  assert.equal(await count(), untouched + 1);
  assert.equal(
    (
      await pool.query('SELECT email FROM identity_account_credentials WHERE account_id=$1', [
        newId
      ])
    ).rows[0].email,
    'new@example.test'
  );
  await linked(profile('new@example.test', 'new-account'), newId);
  await manual(profile('new@example.test', 'new-account-conflict'));
  const newParallel = await Promise.all([
    login(profile('parallel-new@example.test', 'parallel-a')),
    login(profile('PARALLEL-NEW@example.test', 'parallel-b'))
  ]);
  assert.equal(newParallel.filter((r) => r.json().accountId).length, 1);
  assert.equal(newParallel.filter((r) => r.json().bindingRequired).length, 1);
  const fallbackNew = await login({
    ...profile('', 'enterprise-new'),
    enterprise_email: 'new-work@example.test'
  });
  assert.ok(fallbackNew.json().accountId, fallbackNew.body);
  assert.equal(await count(), untouched + 3);
  check('unmatched_email_registers_once_and_enterprise_email_is_supported');

  const disabled = await legacy('disabled@example.test');
  await pool.query("UPDATE identity_accounts SET status='disabled' WHERE id=$1", [
    disabled.accountId
  ]);
  assert.equal((await login(profile(disabled.email, 'disabled-subject'))).statusCode, 403);
  assert.equal(await bindings(disabled.accountId), 0);
  const inactive = await legacy('inactive@example.test');
  await pool.query("UPDATE identity_users SET status='disabled' WHERE id=$1", [inactive.userId]);
  assert.equal((await login(profile(inactive.email, 'inactive-subject'))).statusCode, 403);
  assert.equal(await bindings(inactive.accountId), 0);
  check('disabled_accounts_and_owners_remain_blocked');
  const historical = await legacy('historical@example.test');
  await pool.query(
    `INSERT INTO identity_external_identities(id,identity_user_id,legacy_user_id,provider,open_id,union_id,email_snapshot,display_name_snapshot,external_org_id,bound_at)
    VALUES ($1,$2,'synthetic-legacy','feishu','historical-subject','','','','verified-org',now())`,
    [newEntityId(), historical.userId]
  );
  await linked(profile(historical.email, 'historical-subject'), historical.accountId);
  const other = await legacy('other-owner@example.test');
  await pool.query(
    `INSERT INTO identity_external_identities(id,identity_user_id,legacy_user_id,provider,open_id,union_id,email_snapshot,display_name_snapshot,external_org_id,bound_at)
    VALUES ($1,$2,'synthetic-conflict','feishu','historical-subject-conflict','','','','verified-org',now())`,
    [newEntityId(), historical.userId]
  );
  await manual(profile(other.email, 'historical-subject-conflict'));
  assert.equal(await bindings(other.accountId), 0);
  check('matching_historical_binding_is_retained_and_conflicting_owner_is_rejected');
  await pool.query("UPDATE platform_oauth_settings SET client_id='other-app' WHERE host_id=$1", [
    hostId
  ]);
  await manual(profile(original.email, 'original-subject'));
  await linked(profile(other.email, 'original-subject'), other.accountId);
  await pool.query(
    "UPDATE platform_oauth_settings SET client_id='email-link-app' WHERE host_id=$1",
    [hostId]
  );
  await linked(profile(other.email, 'original-subject'), original.accountId);
  check('bindings_remain_scoped_to_the_verified_application');
  const replayUser = await legacy('replay@example.test'),
    attempt = await start(profile(replayUser.email, 'replay-subject'));
  assert.equal((await callback(attempt)).json().accountId, replayUser.accountId);
  assert.equal((await callback(attempt)).json().error.code, 'oauth_state_invalid');
  check('automatic_link_still_requires_single_use_browser_bound_authorization');
  const rollback = await legacy('rollback@example.test');
  await pool.query(`CREATE FUNCTION fail_email_binding() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.action='account.feishu.bind' AND NEW.payload->>'method'='verified_feishu_email' THEN RAISE EXCEPTION 'synthetic audit fault'; END IF; RETURN NEW; END $$;
    CREATE TRIGGER fail_email_binding BEFORE INSERT ON identity_audit_log FOR EACH ROW EXECUTE FUNCTION fail_email_binding()`);
  const failed = await login(profile(rollback.email, 'rollback-subject'));
  assert.equal(failed.statusCode, 503, failed.body);
  assert.equal(await bindings(rollback.accountId), 0);
  await pool.query('DROP TRIGGER fail_email_binding ON identity_audit_log');
  await linked(profile(rollback.email, 'rollback-subject'), rollback.accountId);
  assert.equal(
    (
      await pool.query(
        "SELECT count(*)::int n FROM identity_audit_log WHERE actor_subject_id=$1 AND action='account.feishu.bind' AND payload->>'method'='verified_feishu_email'",
        [rollback.accountId]
      )
    ).rows[0].n,
    1
  );
  check('binding_and_audit_are_atomic_and_fresh_retry_succeeds');
  report.passed = true;
} finally {
  globalThis.fetch = originalFetch;
  try {
    await app?.close();
  } finally {
    try {
      await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      report.schemasRemoved = true;
    } finally {
      await pool.end();
      fs.rmSync(directory, { recursive: true, force: true });
      report.attachmentsRemoved = true;
      fs.writeFileSync(
        '.local/feishu-email-link-result.json',
        JSON.stringify(report, null, 2) + '\n',
        { mode: 0o600 }
      );
    }
  }
}
console.log(JSON.stringify(report));
