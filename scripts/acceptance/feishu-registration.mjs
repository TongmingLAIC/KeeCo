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
import { readCheckoutRelease } from '../lib/release-receipt.mjs';

const release = readCheckoutRelease();

// This entrypoint never reads the everyday/production API configuration.
const loaded = await loadConfig('.local/test-database.yaml');
assert.ok(loaded.database);
const schema = `feishu_registration_${randomBytes(8).toString('hex')}`;
const database = { ...loaded.database, schema };
const directory = fs.mkdtempSync(resolve(tmpdir(), 'keeco-feishu-'));
const cookieName = `test_${schema}`;
const pool = createPool(database, () => {});
const realFetch = globalThis.fetch;
const profiles = new Map();
let app;
let passed = false;
const checks = [];
const masterKey = generateMasterKey();
const organization = newEntityId();
const secrets = new SecretsBox({ masterKey });
const reportPath = process.env.FEISHU_REPORT ?? '.local/feishu-registration-result.json';
const check = (name) => {
  checks.push(name);
  console.log(JSON.stringify({ check: name, passed: true }));
};
try {
  await migrate(pool, resolve('migrations'), schema, { throughVersion: '0241' });
  const retainedAccount = newEntityId();
  await pool.query('INSERT INTO identity_accounts(id) VALUES ($1)', [retainedAccount]);
  const applied = await migrate(pool, resolve('migrations'), schema);
  assert.ok(applied.includes('0250_feishu_account_registration.sql'));
  assert.equal(
    (await pool.query('SELECT 1 FROM identity_accounts WHERE id=$1', [retainedAccount])).rowCount,
    1
  );
  assert.deepEqual(await migrate(pool, resolve('migrations'), schema), []);
  check('additive_upgrade_preserves_existing_account');
  const hostId = newEntityId();
  await pool.query(
    "INSERT INTO platform_login_hosts(id,hostname,feishu_enabled) VALUES ($1,'login.example.test',true)",
    [hostId]
  );
  await pool.query(
    `INSERT INTO platform_oauth_settings(host_id,provider,enabled,client_id,client_secret_sealed,redirect_uri)
    VALUES ($1,'feishu',true,'test-app',$2,'https://login.example.test/auth/callback/feishu')`,
    [
      hostId,
      secrets.encrypt('isolated-client-secret', new TextEncoder().encode('platform-oauth-secret'))
    ]
  );
  globalThis.fetch = async (url, init) => {
    const target = url instanceof globalThis.Request ? url.url : String(url);
    if (target === 'https://accounts.feishu.cn/oauth/v3/token') {
      const body = Object.fromEntries(new globalThis.URLSearchParams(init.body));
      assert.equal(body.client_secret, 'isolated-client-secret');
      if (!profiles.has(body.code)) return Response.json({ code: 1 }, { status: 400 });
      return Response.json({ code: 0, access_token: body.code });
    }
    if (target !== 'https://open.feishu.cn/open-apis/authen/v1/user_info') {
      assert.ok(!new URL(target).hostname.endsWith('.feishu.cn'));
      return realFetch(url, init);
    }
    const key = new Headers(init.headers).get('authorization')?.replace('Bearer ', '');
    return Response.json({ code: 0, data: profiles.get(key) });
  };
  ({ app } = await buildApp(
    configSchema.parse({
      database,
      runtime: { tenantId: organization },
      artifacts: { directory },
      identity: { cookieName, cookieSecure: true },
      logging: { level: 'silent' },
      secrets: { masterKey }
    })
  ));
  const request = (url, cookie, payload) =>
    app.inject({
      url,
      headers: { host: 'login.example.test', ...(cookie ? { cookie } : {}) },
      ...(payload === undefined ? {} : { method: 'POST', payload })
    });
  const status = (response, code = 200) => {
    assert.equal(response.statusCode, code, response.body);
    return response.json();
  };
  const start = async () => {
    const state = randomBytes(32).toString('hex');
    const response = await request(`/api/center/v1/auth/feishu/authorize?state=${state}`);
    assert.equal(response.statusCode, 302, response.body);
    const cookies = [response.headers['set-cookie']].flat();
    return { state, cookie: cookies.map((c) => c.split(';')[0]).join('; ') };
  };
  const callback = async (attempt, subject, extra = {}) => {
    const code = randomBytes(20).toString('hex');
    profiles.set(code, subject);
    let response = await app.inject({
      method: 'POST',
      url: '/api/center/v1/auth/feishu/callback',
      headers: {
        host: 'login.example.test',
        origin: 'https://login.example.test',
        cookie: attempt.cookie
      },
      payload: { authCode: code, state: attempt.state, rememberMe: true, ...extra }
    });
    // Exceptional historical identities still require a fresh password proof.
    if (response.json().bindingRequired && subject.open_id === 'isolated-old-admin')
      response = await app.inject({
        method: 'POST',
        url: '/api/center/v1/auth/feishu/complete',
        headers: {
          host: 'login.example.test',
          origin: 'https://login.example.test',
          cookie: attempt.cookie
        },
        payload: {
          flowToken: response.json().flowToken,
          ...(subject.open_id === 'isolated-old-admin'
            ? { action: 'bind', email: 'admin@example.test', password: 'Isolated-admin-123' }
            : { action: 'register', confirm: true })
        }
      });
    return response;
  };
  const login = async (subject) => {
    const response = await callback(await start(), subject);
    const result = status(response);
    const cookies = [response.headers['set-cookie']].flat();
    const session = cookies.find((c) => c.startsWith(`${cookieName}=`));
    assert.ok(session.includes('Secure') && session.includes('HttpOnly'));
    const cookie = cookies
      .filter((c) => !c.startsWith(`${cookieName}_feishu=`))
      .map((c) => c.split(';')[0])
      .join('; ');
    const profile = status(await request('/api/v1/account/profile', cookie));
    const contexts = status(await request('/api/v1/account/contexts', cookie));
    assert.equal(profile.accountId, contexts.accountId);
    assert.equal(contexts.contexts.filter((c) => c.kind === 'personal').length, 1);
    assert.equal(result.requiresSelection, false);
    return { cookie, profile, contexts, tenantId: result.tenantId };
  };
  const subject = {
    open_id: 'isolated-first-user',
    tenant_key: 'isolated-org',
    name: '首次飞书用户',
    email: 'first@example.test'
  };
  const first = await login(subject);
  assert.equal(first.profile.displayName, subject.name);
  status(await request('/api/v1/models/available', first.cookie));
  assert.equal(
    (await pool.query("SELECT count(*)::int n FROM identity_tenants WHERE kind='organization'"))
      .rows[0].n,
    0
  );
  check('first_login_personal_account_and_authenticated_app_access');
  const repeat = await login(subject);
  assert.equal(repeat.profile.accountId, first.profile.accountId);
  assert.equal(repeat.tenantId, first.tenantId);
  check('repeat_login_keeps_account_and_owner');
  const a = await start();
  status(await callback(a, subject));
  assert.equal((await callback(a, subject)).json().error.code, 'oauth_state_invalid');
  check('single_use_state');
  const concurrentSubject = {
    open_id: 'isolated-concurrent',
    name: '新邮箱用户',
    email: 'concurrent@example.test'
  };
  const together = await Promise.all([login(concurrentSubject), login(concurrentSubject)]);
  assert.equal(together[0].profile.accountId, together[1].profile.accountId);
  assert.equal(together[0].profile.email, concurrentSubject.email);
  check('concurrent_first_login_with_verified_email');
  const sameEmail = await callback(await start(), { ...subject, open_id: 'isolated-same-email' });
  assert.equal(sameEmail.json().bindingRequired, true);
  const noEmail = await callback(await start(), { open_id: 'no-email' });
  assert.equal(noEmail.json().bindingRequired, true);
  check('email_collision_and_missing_email_require_proof');
  await pool.query("UPDATE platform_oauth_settings SET client_id='test-app-2' WHERE host_id=$1", [
    hostId
  ]);
  assert.equal((await callback(await start(), subject)).json().bindingRequired, true);
  const otherApp = await login({ ...subject, email: 'other-app@example.test' });
  assert.notEqual(otherApp.profile.accountId, first.profile.accountId);
  await pool.query("UPDATE platform_oauth_settings SET client_id='test-app' WHERE host_id=$1", [
    hostId
  ]);
  check('external_identity_scoped_to_application');
  // Real enterprise membership APIs: resource access is additional authority.
  const adminUser = newEntityId();
  await new SqlIdentityStore(postgresEngine(pool, { detached: true })).createUser({
    id: adminUser,
    tenantId: organization,
    email: 'admin@example.test',
    displayName: 'Isolated Admin',
    roles: ['tenant_admin'],
    passwordHash: await hashPassword('Isolated-admin-123')
  });
  await pool.query(
    `INSERT INTO identity_external_identities(id,identity_user_id,legacy_user_id,provider,open_id,union_id,email_snapshot,display_name_snapshot,external_org_id,bound_at)
    VALUES ($1,$2,'isolated-legacy','feishu','isolated-old-admin','','admin@example.test','Admin','isolated-org',now())`,
    [newEntityId(), adminUser]
  );
  const old = await callback(await start(), { ...subject, open_id: 'isolated-old-admin' });
  status(old);
  const adminCookie = [old.headers['set-cookie']]
    .flat()
    .filter((c) => c.startsWith(`${cookieName}=`))
    .map((c) => c.split(';')[0])
    .join('; ');
  const invitation = status(
    await request('/api/v1/enterprise-codes', adminCookie, { label: 'Isolated membership' }),
    201
  );
  status(
    await request('/api/v1/enterprise-codes/redeem', first.cookie, { code: invitation.code }),
    201
  );
  const joined = status(await request('/api/v1/account/contexts', first.cookie)).contexts.find(
    (c) => c.tenantId === organization
  );
  assert.ok(joined);
  // Initial pending membership must not gain enterprise access.
  assert.equal(joined.state, 'invited');
  status(await request('/api/v1/account/contexts/leave', first.cookie, { contextId: joined.id }));
  const afterLeave = await login(subject);
  assert.equal(afterLeave.profile.accountId, first.profile.accountId);
  assert.equal(afterLeave.tenantId, first.tenantId);
  check('historical_login_and_enterprise_exit_preserve_personal_identity');
  status(await request('/api/v1/account/personal-space/delete', first.cookie, {}));
  const recreated = await login(subject);
  assert.equal(recreated.profile.accountId, first.profile.accountId);
  assert.notEqual(recreated.tenantId, first.tenantId);
  check('personal_storage_deletion_preserves_feishu_binding');
  const conflict = await callback(await start(), { ...subject, tenant_key: 'other-org' });
  assert.equal(conflict.statusCode, 403);
  assert.equal(conflict.json().error.code, 'external_identity_org_mismatch');
  assert.ok(conflict.json().error.message.includes('飞书企业身份'));
  await pool.query("UPDATE identity_accounts SET status='disabled' WHERE id=$1", [
    first.profile.accountId
  ]);
  assert.equal((await callback(await start(), subject)).json().error.code, 'bound_user_inactive');
  assert.equal((await request('/api/v1/account/profile', recreated.cookie)).statusCode, 401);
  check('conflict_and_disabled_account_rejected');
  const counts = async () =>
    (
      await pool.query(`SELECT (SELECT count(*) FROM identity_accounts)::int accounts,
    (SELECT count(*) FROM identity_users)::int users,(SELECT count(*) FROM identity_account_sessions)::int sessions,
    (SELECT count(*) FROM identity_account_external_identities)::int bindings`)
    ).rows[0];
  const before = await counts();
  await pool.query(`CREATE FUNCTION fail_registration() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.action='account.feishu.register' THEN RAISE EXCEPTION 'isolated fault'; END IF; RETURN NEW; END $$;
    CREATE TRIGGER fail_registration BEFORE INSERT ON identity_audit_log FOR EACH ROW EXECUTE FUNCTION fail_registration()`);
  const failSubject = { ...subject, open_id: 'isolated-rollback', email: 'rollback@example.test' };
  const failed = await callback(await start(), failSubject);
  assert.equal(failed.statusCode, 503);
  assert.equal(failed.json().error.code, 'feishu_registration_failed');
  assert.equal(failed.body.includes('isolated fault'), false);
  assert.deepEqual(await counts(), before);
  await pool.query(
    'DROP TRIGGER fail_registration ON identity_audit_log; DROP FUNCTION fail_registration()'
  );
  await login(failSubject);
  check('atomic_rollback_and_fresh_authorization_retry');
  const invalid = await callback(await start(), { open_id: {} });
  assert.equal(invalid.json().error.code, 'feishu_identity_failed');
  check('invalid_provider_identity_rejected');
  passed = true;
} finally {
  globalThis.fetch = realFetch;
  await app?.close();
  let schemasRemoved;
  try {
    await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    schemasRemoved =
      (await pool.query('SELECT 1 FROM information_schema.schemata WHERE schema_name=$1', [schema]))
        .rowCount === 0;
  } finally {
    await pool.end();
    fs.rmSync(directory, { recursive: true, force: true });
  }
  fs.mkdirSync(resolve(reportPath, '..'), { recursive: true });
  fs.writeFileSync(
    reportPath,
    JSON.stringify(
      {
        passed,
        checks,
        schemasRemoved,
        attachmentsRemoved: !fs.existsSync(directory),
        release,
        upstream: 'deterministic-isolated-feishu'
      },
      null,
      2
    )
  );
  console.log(
    JSON.stringify({
      passed,
      checks: checks.length,
      schemasRemoved,
      attachmentsRemoved: !fs.existsSync(directory)
    })
  );
}
