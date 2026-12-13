// Synthetic provider protocol; business writes only in an isolated TEST schema.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { configSchema, loadConfig } from '@keeco/config';
import { createPool, migrate, postgresEngine } from '@keeco/storage';
import { newEntityId } from '@keeco/ids';
import { MonthlyBudgetService } from '@keeco/usage';
import { SecretsBox, generateMasterKey } from '@keeco/secrets';
import { SqlIdentityStore, hashPassword, OrgSyncService } from '@keeco/identity';
import { buildApp } from '../../apps/api/dist/app.js';
import { orgSnapshotLoader } from '../../apps/api/dist/org-sync-source.js';
const loaded = await loadConfig('.local/test-database.yaml');
assert.ok(loaded.database);
const schema = `org_login_${randomBytes(8).toString('hex')}`;
const database = { ...loaded.database, schema };
const directory = fs.mkdtempSync(resolve(tmpdir(), 'keeco-org-login-'));
const cookieName = `test_${schema}`;
const pool = createPool(database, () => {});
const masterKey = generateMasterKey();
const tenantId = newEntityId();
const originalFetch = globalThis.fetch;
const report = { passed: false, checks: [], schemasRemoved: false, attachmentsRemoved: false };
let app;
const check = (name) => {
  report.checks.push(name);
  console.log(`PASS ${name}`);
};
try {
  await migrate(pool, resolve('migrations'), schema);
  ({ app } = await buildApp(
    configSchema.parse({
      database,
      ...(process.argv.includes('--browser')
        ? { dev: { ui: { upstream: 'http://127.0.0.1:5173' } } }
        : {}),
      runtime: { tenantId },
      artifacts: { directory },
      identity: { cookieName },
      secrets: { masterKey },
      logging: { level: 'silent' }
    })
  ));
  const store = new SqlIdentityStore(postgresEngine(pool, { detached: true }));
  const makeUser = async (email, roles = ['member'], tenant = tenantId) => {
    const id = newEntityId();
    await store.createUser({
      id,
      tenantId: tenant,
      email,
      displayName: 'Existing',
      roles,
      passwordHash: await hashPassword('Isolated-password-123')
    });
    return id;
  };
  const admin = await makeUser('admin@example.test', ['tenant_admin']);
  const existing = await makeUser('existing@example.test');
  const initialAccountCount = +(await pool.query('SELECT count(*) FROM identity_accounts')).rows[0]
    .count;
  const initial = (
    await pool.query(
      'SELECT u.*,m.account_id FROM identity_users u JOIN identity_account_memberships m ON m.user_id=u.id WHERE u.id=$1',
      [existing]
    )
  ).rows[0];
  const hostId = newEntityId(),
    otherHost = newEntityId();
  const box = new SecretsBox({ masterKey });
  for (const [id, host, secret] of [
    [hostId, 'login.example.test', 'correct-secret'],
    [otherHost, 'other.example.test', 'wrong-secret']
  ]) {
    await pool.query(
      'INSERT INTO platform_login_hosts(id,hostname,feishu_enabled) VALUES($1,$2,true)',
      [id, host]
    );
    await pool.query(
      "INSERT INTO platform_oauth_settings(host_id,provider,enabled,client_id,client_secret_sealed) VALUES($1,'feishu',true,$2,$3)",
      [id, id, box.encrypt(secret, new TextEncoder().encode('platform-oauth-secret'))]
    );
  }
  await pool.query(
    "INSERT INTO enterprise_auth_settings(tenant_id,provider,enabled,corp_id) VALUES($1,'feishu',true,'synthetic-org')",
    [tenantId]
  );
  let fieldsMissing = false,
    fetches = 0;
  globalThis.fetch = async (url, init) => {
    fetches++;
    assert.ok(String(url).startsWith('https://open.feishu.cn/'));
    if (String(url).includes('/tenant_access_token/')) {
      const input = JSON.parse(init.body);
      assert.equal(input.app_secret, 'correct-secret');
      assert.equal(input.app_id, hostId);
      return Response.json({ code: 0, tenant_access_token: 'synthetic-token' });
    }
    if (String(url).includes('/children'))
      return Response.json({
        code: 0,
        data: {
          has_more: false,
          items: [
            {
              open_department_id: 'dept',
              parent_department_id: '0',
              ...(fieldsMissing ? {} : { name: '研发' })
            }
          ]
        }
      });
    const root = new URL(url).searchParams.get('department_id') === '0';
    return Response.json({
      code: 0,
      data: {
        has_more: false,
        items: root
          ? []
          : [
              {
                open_id: 'external-user',
                enterprise_email: ' EXISTING@EXAMPLE.TEST ',
                name: 'Imported member'
              }
            ]
      }
    });
  };
  const loader = orgSnapshotLoader(pool, box);
  const beforeFetch = fetches;
  await assert.rejects(loader(tenantId, 'feishu', 'unknown.example.test'), {
    code: 'org_provider_unavailable'
  });
  assert.equal(fetches, beforeFetch);
  await pool.query('UPDATE platform_login_hosts SET feishu_enabled=false WHERE id=$1', [hostId]);
  await assert.rejects(loader(tenantId, 'feishu', 'login.example.test'), {
    code: 'org_provider_unavailable'
  });
  await pool.query('UPDATE platform_login_hosts SET feishu_enabled=true WHERE id=$1', [hostId]);
  const rootTeam = newEntityId(),
    childTeam = newEntityId(),
    manualTeam = newEntityId();
  for (const [id, name, parent] of [
    [rootTeam, '通明湖中心', null],
    [childTeam, '研发', rootTeam],
    [manualTeam, '算能', null]
  ])
    await pool.query(
      'INSERT INTO teams(id,tenant_id,name,created_by,parent_team_id) VALUES($1,$2,$3,$4,$5)',
      [id, tenantId, name, admin, parent]
    );
  await pool.query('INSERT INTO team_members(team_id,user_id,added_by) VALUES($1,$2,$3)', [
    manualTeam,
    existing,
    admin
  ]);
  const login = async (email, password = 'Isolated-password-123') =>
    app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      headers: { 'user-agent': 'Mozilla/5.0 (Windows NT 10.0) Chrome/130.0' },
      payload: { email, password }
    });
  const auth = await login('admin@example.test');
  assert.equal(auth.statusCode, 200, auth.body);
  const cookie = [auth.headers['set-cookie']]
    .flat()
    .filter((x) => x?.startsWith(cookieName + '='))
    .map((x) => x.split(';')[0])
    .join('; ');
  const headers = { host: 'login.example.test', cookie };
  const preview = await app.inject({
    method: 'POST',
    url: '/api/v1/org/sync/preview?provider=feishu',
    headers,
    payload: { strategy: 'merge', targetTeamId: rootTeam, loginHostname: 'other.example.test' }
  });
  assert.equal(preview.statusCode, 200, preview.body);
  assert.equal(preview.json().summary.departmentsCreated, 0);
  check('HTTP_preview_reads_current_host_credentials_and_ignores_body_host');
  const apply = await app.inject({
    method: 'POST',
    url: '/api/v1/org/sync/apply?provider=feishu',
    headers: { ...headers, 'idempotency-key': 'isolated-sync' },
    payload: {
      strategy: 'merge',
      targetTeamId: rootTeam,
      snapshotDigest: preview.json().snapshotDigest
    }
  });
  assert.equal(apply.statusCode, 200, apply.body);
  assert.equal(apply.json().summary.departmentsCreated, 0);
  assert.equal(
    +(await pool.query('SELECT count(*) FROM teams WHERE tenant_id=$1', [tenantId])).rows[0].count,
    3
  );
  assert.equal(
    +(await pool.query('SELECT count(*) FROM identity_accounts')).rows[0].count,
    initialAccountCount
  );
  const after = (
    await pool.query(
      'SELECT u.*,m.account_id FROM identity_users u JOIN identity_account_memberships m ON m.user_id=u.id WHERE u.id=$1',
      [existing]
    )
  ).rows[0];
  for (const field of ['id', 'tenant_id', 'password_hash', 'account_id'])
    assert.equal(after[field], initial[field]);
  assert.deepEqual(after.roles, initial.roles);
  assert.equal((await pool.query('SELECT user_id FROM org_sync_users')).rows[0].user_id, existing);
  check('existing_email_account_and_team_hierarchy_reused_without_new_account');
  const sync = new OrgSyncService(pool, loader);
  const input = {
    tenantId,
    actorId: admin,
    provider: 'feishu',
    strategy: 'merge',
    targetTeamId: rootTeam,
    idempotencyKey: 'repeat',
    loginHostname: 'login.example.test'
  };
  const p = await sync.preview(input);
  await sync.apply({ ...input, snapshotDigest: p.snapshotDigest });
  await assert.rejects(
    sync.apply({
      ...input,
      idempotencyKey: 'wrong-host',
      loginHostname: 'other.example.test',
      snapshotDigest: p.snapshotDigest
    }),
    { code: 'snapshot_conflict' }
  );
  fieldsMissing = true;
  const snapshots = +(await pool.query('SELECT count(*) FROM org_sync_snapshots')).rows[0].count;
  await assert.rejects(sync.preview(input), { code: 'org_directory_fields_missing' });
  assert.equal(
    +(await pool.query('SELECT count(*) FROM org_sync_snapshots')).rows[0].count,
    snapshots
  );
  fieldsMissing = false;
  check('host_bound_preview_and_missing_field_fail_closed');
  const empty = new OrgSyncService(pool, async () => ({
    externalOrgId: 'synthetic-org',
    departments: [],
    users: []
  }));
  const replace = {
    ...input,
    strategy: 'replace',
    confirmReplace: true,
    idempotencyKey: 'replace'
  };
  const ep = await empty.preview(replace);
  await empty.apply({ ...replace, snapshotDigest: ep.snapshotDigest });
  assert.equal(
    (
      await pool.query('SELECT 1 FROM team_members WHERE team_id=$1 AND user_id=$2', [
        manualTeam,
        existing
      ])
    ).rowCount,
    1
  );
  check('replace_preserves_manual_memberships');
  await login('existing@example.test', 'wrong-password');
  const success = await login('existing@example.test');
  assert.equal(success.statusCode, 200, success.body);
  const list = await app.inject({
    url: '/api/v1/login-events?search=existing&method=password&page=1&pageSize=1',
    headers
  });
  assert.equal(list.statusCode, 200, list.body);
  assert.equal(list.json().pagination.total, 2);
  assert.equal(list.json().data.length, 1);
  assert.equal(list.json().data[0].result, 'success');
  assert.equal(list.json().data[0].account, 'existing@example.test');
  assert.equal(list.json().data[0].browser, 'Chrome');
  assert.ok(list.json().data[0].occurredAt);
  const failures = await app.inject({ url: '/api/v1/login-events?result=failure', headers });
  assert.equal(failures.json().pagination.total, 1);
  assert.equal(
    (await app.inject({ url: '/api/v1/login-events?from=invalid', headers })).statusCode,
    400
  );
  const memberCookie = [success.headers['set-cookie']]
    .flat()
    .filter((x) => x?.startsWith(cookieName + '='))
    .map((x) => x.split(';')[0])
    .join('; ');
  assert.equal(
    (await app.inject({ url: '/api/v1/login-events', headers: { cookie: memberCookie } }))
      .statusCode,
    403
  );
  check('password_success_failure_history_DTO_filters_pagination_and_admin_permission');
  // Test additive historical backfill against real sessions, then restore migration state.
  await pool.query('DELETE FROM login_events');
  for (const column of [
    'account_id',
    'method',
    'surface',
    'reason',
    'user_agent',
    'request_id',
    'source_session',
    'failure_count',
    'remaining_attempts'
  ])
    await pool.query(`ALTER TABLE login_events DROP COLUMN ${column}`);
  const oldSessions = +(await pool.query('SELECT count(*) FROM identity_sessions')).rows[0].count;
  await pool.query(fs.readFileSync('migrations/0256_login_event_history.sql', 'utf8'));
  const historical = (
    await pool.query("SELECT * FROM login_events WHERE source_session LIKE 'legacy:%'")
  ).rows;
  assert.equal(historical.length, oldSessions);
  assert.ok(
    historical.every(
      (x) => x.method === 'unknown' && x.surface === 'unknown' && x.reason === 'historical_session'
    )
  );
  check('historical_sessions_backfilled_without_invented_login_method');
  // A uniquely matching account in another tenant receives membership, never a new account.
  const otherTenant = newEntityId();
  await pool.query(
    "INSERT INTO identity_tenants(id,name,kind,status) VALUES($1,'Other','organization','active')",
    [otherTenant]
  );
  const crossUser = await makeUser('cross@example.test', ['member'], otherTenant);
  const crossAccount = (
    await pool.query('SELECT account_id FROM identity_account_memberships WHERE user_id=$1', [
      crossUser
    ])
  ).rows[0].account_id;
  const crossCount = +(await pool.query('SELECT count(*) FROM identity_accounts')).rows[0].count;
  const cross = new OrgSyncService(pool, async () => ({
    externalOrgId: 'synthetic-org',
    departments: [],
    users: [{ id: 'cross', email: 'CROSS@example.test', name: 'Cross', departmentIds: [] }]
  }));
  const cp = await cross.preview(input);
  await cross.apply({ ...input, idempotencyKey: 'cross', snapshotDigest: cp.snapshotDigest });
  assert.equal(
    +(await pool.query('SELECT count(*) FROM identity_accounts')).rows[0].count,
    crossCount
  );
  assert.equal(
    (
      await pool.query(
        'SELECT account_id FROM identity_account_memberships WHERE account_id=$1 AND tenant_id=$2',
        [crossAccount, tenantId]
      )
    ).rowCount,
    1
  );

  check('unique_existing_account_membership_reused_without_copying_password_or_roles');
  // Ambiguous normalized email is not silently merged.
  await makeUser('EXISTING@example.test', ['member'], otherTenant);
  await assert.rejects(sync.preview(input), { code: 'org_email_conflict' });
  check('ambiguous_email_rejected');
  const retiredTeam = newEntityId();
  await pool.query(
    'INSERT INTO teams(id,tenant_id,name,parent_team_id,deleted) VALUES($1,$2,$3,$4,true)',
    [retiredTeam, tenantId, 'Retired employment group', rootTeam]
  );
  const teamList = await app.inject({ url: '/api/v1/teams', headers });
  assert.equal(teamList.statusCode, 200, teamList.body);
  assert.ok(teamList.json().data.some((team) => team.id === rootTeam));
  assert.ok(!teamList.json().data.some((team) => team.id === retiredTeam));
  assert.equal((await pool.query('SELECT 1 FROM teams WHERE id=$1', [retiredTeam])).rowCount, 1);
  check('deleted_teams_hidden_from_HTTP_list_without_removing_history');
  await pool.query(
    "UPDATE teams SET status='active',deleted=false,member_monthly_cost_limit=12.5 WHERE id=$1",
    [childTeam]
  );
  await pool.query(
    'INSERT INTO team_members(team_id,user_id,is_primary) VALUES($1,$2,true) ON CONFLICT(team_id,user_id) DO UPDATE SET is_primary=true',
    [childTeam, existing]
  );
  // More than the old /users limit; directory-only members have no login credentials.
  for (let i = 0; i < 105; i++)
    await pool.query(
      `INSERT INTO identity_users(id,tenant_id,email,display_name,status,roles,password_hash,created_at,updated_at)
     VALUES($1,$2,$3,$4,'active','["member"]','unusable:directory',now(),now())`,
      [newEntityId(), tenantId, `directory-${i}@example.test`, `Directory ${i}`]
    );
  const ledgerBefore = (await pool.query('SELECT count(*)::int AS n FROM monthly_quotas')).rows[0]
    .n;
  await pool.query('INSERT INTO tenant_quotas(tenant_id) VALUES($1) ON CONFLICT DO NOTHING', [
    tenantId
  ]);
  const directoryResponse = await app.inject({
    url: '/api/v1/identity/members-governance',
    headers
  });
  assert.equal(directoryResponse.statusCode, 200, directoryResponse.body);
  const view = directoryResponse.json();
  const expectedCount = (
    await pool.query(
      "SELECT count(*)::int AS n FROM identity_users WHERE tenant_id=$1 AND status<>'deleted'",
      [tenantId]
    )
  ).rows[0].n;
  assert.equal(view.members.length, expectedCount);
  assert.ok(view.members.length > 100);
  assert.ok(!view.members.some((m) => m.id === crossUser));
  const visibleMember = view.members.find((m) => m.id === existing);
  assert.ok(visibleMember.teamIds.includes(childTeam));
  assert.ok(visibleMember.teamIds.includes(manualTeam));
  const budget = await new MonthlyBudgetService(pool).userView(tenantId, existing);
  assert.equal(visibleMember.quotaTokenLimit, budget.tokenLimit);
  assert.equal(visibleMember.quotaCostLimitYuan, Number(budget.costLimit));
  assert.equal(visibleMember.monthlyCostCents, budget.usedCostCents);
  const visibleChild = view.teams.find((t) => t.id === childTeam);
  assert.equal(visibleChild.parentTeamId, rootTeam);
  assert.equal(visibleChild.status, 'active');
  assert.equal(visibleChild.memberCount, 1);
  assert.equal(visibleChild.memberMonthlyCostLimitCents, 1250);
  const refreshedTeams = (await app.inject({ url: '/api/v1/teams', headers })).json().data;
  assert.deepEqual(refreshedTeams, view.teams);
  assert.equal(
    (
      await app.inject({
        url: '/api/v1/identity/members-governance',
        headers: { cookie: memberCookie }
      })
    ).statusCode,
    403
  );
  assert.equal(
    (await pool.query('SELECT count(*)::int AS n FROM monthly_quotas')).rows[0].n,
    ledgerBefore
  );
  check('directory_HTTP_hierarchy_members_over_100_quota_parity_tenant_isolation_and_permission');
  report.passed = true;
  if (process.argv.includes('--browser')) {
    globalThis.fetch = originalFetch;
    await app.listen({ host: '127.0.0.1', port: 4329 });
    console.log(
      `BROWSER http://127.0.0.1:4329/tenant/teams PID ${process.pid}; SIGTERM cleans isolated data`
    );
    await new Promise((resolve) => {
      process.once('SIGTERM', resolve);
      process.once('SIGINT', resolve);
    });
  }
} finally {
  globalThis.fetch = originalFetch;
  if (app) await app.close();
  try {
    await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    report.schemasRemoved = true;
  } finally {
    await pool.end();
    fs.rmSync(directory, { recursive: true, force: true });
    report.attachmentsRemoved = true;
    fs.mkdirSync('.local', { recursive: true });
    fs.writeFileSync(
      '.local/org-sync-login-events-result.json',
      JSON.stringify(report, null, 2) + '\n'
    );
  }
}
