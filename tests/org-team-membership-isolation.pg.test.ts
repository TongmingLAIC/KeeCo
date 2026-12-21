import { afterEach, expect, it } from 'vitest';
import { IdentityService, OrgSyncService, type OrgSnapshot } from '@keeco/identity';
import { newEntityId } from '@keeco/ids';
import { accountWorld, managementCookie } from './helpers/account-world.js';
import { orgSyncTestSource } from './helpers/org-sync-source.js';

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

async function world() {
  const w = await accountWorld(cleanup, 'team_membership_boundary');
  const tenantId = newEntityId(),
    foreignTenantId = newEntityId();
  for (const id of [tenantId, foreignTenantId])
    await w.pool.query(
      "INSERT INTO identity_tenants(id,name,kind,status) VALUES($1,'Isolated organization','organization','active')",
      [id]
    );
  const identity = new IdentityService({ store: w.store, tenantId });
  const actor = await identity.createUser({
    email: 'team-admin@example.test',
    password: 'Team-boundary-2026',
    displayName: 'Team admin',
    roles: ['tenant_admin']
  });
  const foreignUserId = newEntityId();
  await w.pool.query(
    "INSERT INTO identity_users(id,tenant_id,email,display_name,status,roles,password_hash,created_at,updated_at) VALUES($1,$2,'foreign-member@example.test','Foreign member','active','[]','unusable:directory',now(),now())",
    [foreignUserId, foreignTenantId]
  );
  const teamId = newEntityId(),
    foreignTeamId = newEntityId();
  for (const [id, tenant, owner] of [
    [teamId, tenantId, actor.id],
    [foreignTeamId, foreignTenantId, foreignUserId]
  ])
    await w.pool.query(
      "INSERT INTO teams(id,tenant_id,name,created_by) VALUES($1,$2,'Original team',$3)",
      [id, tenant, owner]
    );
  const login = await w.accounts.login({
    email: 'team-admin@example.test',
    password: 'Team-boundary-2026',
    ip: null,
    userAgent: null,
    rememberMe: false
  });
  if (!login) throw Error('Real isolated account login required');
  const headers = {
    cookie: await managementCookie(
      w.app,
      `${w.config.identity.cookieName}=${login.token}`,
      'Team-boundary-2026',
      tenantId
    ),
    origin: 'http://localhost',
    'x-keeco-credential-audience': 'management'
  };
  return { ...w, tenantId, foreignTenantId, actor, teamId, foreignTeamId, foreignUserId, headers };
}

it.each(['add', 'delete'] as const)(
  'refuses cross-tenant team/member %s at the real management root without changing rows',
  async (action) => {
    const w = await world();
    for (const [teamId, userId] of [
      [w.foreignTeamId, w.actor.id],
      [w.teamId, w.foreignUserId],
      [w.foreignTeamId, w.foreignUserId]
    ]) {
      await w.pool.query(
        "INSERT INTO team_members(team_id,user_id,role,added_by) VALUES($1,$2,'member',$3)",
        [teamId, userId, w.foreignUserId]
      );
      const before = (await w.pool.query('SELECT * FROM team_members ORDER BY team_id,user_id'))
        .rows;
      const response = await w.app.inject({
        method: 'POST',
        url: action === 'add' ? '/api/v1/teams/members' : '/api/v1/teams/members/delete',
        headers: w.headers,
        payload: { teamId, userId, role: 'admin' }
      });
      expect(response.statusCode, response.body).toBe(404);
      expect(
        (await w.pool.query('SELECT * FROM team_members ORDER BY team_id,user_id')).rows
      ).toEqual(before);
    }
  },
  60000
);

it('refuses additions to deleted teams and suspended members without changing membership', async () => {
  const w = await world();
  await w.pool.query('UPDATE teams SET deleted=true WHERE id=$1', [w.teamId]);
  const request = {
    method: 'POST' as const,
    url: '/api/v1/teams/members',
    headers: w.headers,
    payload: { teamId: w.teamId, userId: w.actor.id, role: 'member' }
  };
  let response = await w.app.inject(request);
  expect(response.statusCode, response.body).toBe(404);
  await w.pool.query('UPDATE teams SET deleted=false WHERE id=$1', [w.teamId]);
  const memberId = newEntityId();
  await w.pool.query(
    "INSERT INTO identity_users(id,tenant_id,email,display_name,status,roles,password_hash,created_at,updated_at) VALUES($1,$2,'suspended@example.test','Suspended','suspended','[]','unusable:directory',now(),now())",
    [memberId, w.tenantId]
  );
  response = await w.app.inject({ ...request, payload: { ...request.payload, userId: memberId } });
  expect(response.statusCode, response.body).toBe(404);
  expect((await w.pool.query('SELECT * FROM team_members')).rows).toEqual([]);
}, 60000);

it.each(['update', 'delete-and-add'] as const)(
  'keeps explicitly managed membership through later source merge and replace: %s',
  async (action) => {
    const w = await world();
    await w.pool.query(
      "INSERT INTO team_members(team_id,user_id,role,added_by) VALUES($1,$2,'member',$2)",
      [w.teamId, w.actor.id]
    );
    await w.pool.query("INSERT INTO org_sync_teams VALUES($1,'feishu','department',$2)", [
      w.tenantId,
      w.teamId
    ]);
    await w.pool.query("INSERT INTO org_sync_memberships VALUES($1,'feishu',$2,$3)", [
      w.tenantId,
      w.teamId,
      w.actor.id
    ]);
    if (action === 'delete-and-add') {
      const removed = await w.app.inject({
        method: 'POST',
        url: '/api/v1/teams/members/delete',
        headers: w.headers,
        payload: { teamId: w.teamId, userId: w.actor.id }
      });
      expect(removed.statusCode, removed.body).toBe(200);
    }
    const added = await w.app.inject({
      method: 'POST',
      url: '/api/v1/teams/members',
      headers: w.headers,
      payload: { teamId: w.teamId, userId: w.actor.id, role: 'admin' }
    });
    expect(added.statusCode, added.body).toBe(201);
    const source = await orgSyncTestSource(w.pool, w.tenantId);
    const snapshot: OrgSnapshot = {
      externalOrgId: 'isolated-organization',
      departments: [{ id: 'department', name: 'Original team', parentId: null }],
      users: [
        {
          id: 'directory-user',
          email: 'team-admin@example.test',
          name: 'Team admin',
          departmentIds: ['department']
        }
      ]
    };
    const sync = new OrgSyncService(w.pool, async () => source.prove(snapshot), source.authority);
    const input = {
      tenantId: w.tenantId,
      actorId: w.actor.id,
      provider: 'feishu' as const,
      strategy: 'merge' as const,
      targetTeamId: '',
      idempotencyKey: 'preserve-manual'
    };
    const preview = await sync.preview(input);
    await sync.apply({ ...input, snapshotDigest: preview.snapshotDigest });
    snapshot.users = [];
    const replace = {
      ...input,
      strategy: 'replace' as const,
      confirmReplace: true,
      idempotencyKey: 'replace-after-manual'
    };
    const next = await sync.preview(replace);
    const result = await sync.apply({ ...replace, snapshotDigest: next.snapshotDigest });
    expect(result).toMatchObject({ summary: { membershipsRemoved: 0 } });
    expect((await w.pool.query('SELECT team_id,user_id,role FROM team_members')).rows).toEqual([
      { team_id: w.teamId, user_id: w.actor.id, role: 'admin' }
    ]);
    expect((await w.pool.query('SELECT * FROM org_sync_memberships')).rows).toEqual([]);
  },
  60000
);

it.each(['add', 'delete'] as const)(
  'rolls back membership and source ownership together when the target changes during %s',
  async (action) => {
    const w = await world();
    await w.pool.query(
      "INSERT INTO team_members(team_id,user_id,role,added_by) VALUES($1,$2,'member',$2)",
      [w.teamId, w.actor.id]
    );
    await w.pool.query("INSERT INTO org_sync_memberships VALUES($1,'feishu',$2,$3)", [
      w.tenantId,
      w.teamId,
      w.actor.id
    ]);
    await w.pool.query(
      `CREATE FUNCTION invalidate_manual_team() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN UPDATE teams SET deleted=true WHERE id=OLD.team_id; RETURN OLD; END $$`
    );
    await w.pool.query(
      'CREATE TRIGGER invalidate_manual_team AFTER DELETE ON org_sync_memberships FOR EACH ROW EXECUTE FUNCTION invalidate_manual_team()'
    );
    const before = (await w.pool.query('SELECT * FROM team_members')).rows;
    const owned = (await w.pool.query('SELECT * FROM org_sync_memberships')).rows;
    const response = await w.app.inject({
      method: 'POST',
      url: action === 'add' ? '/api/v1/teams/members' : '/api/v1/teams/members/delete',
      headers: w.headers,
      payload: { teamId: w.teamId, userId: w.actor.id, role: 'admin' }
    });
    expect(response.statusCode, response.body).toBe(404);
    expect((await w.pool.query('SELECT * FROM team_members')).rows).toEqual(before);
    expect((await w.pool.query('SELECT * FROM org_sync_memberships')).rows).toEqual(owned);
    expect((await w.pool.query('SELECT deleted FROM teams WHERE id=$1', [w.teamId])).rows).toEqual([
      { deleted: false }
    ]);
    await w.pool.query('DROP TRIGGER invalidate_manual_team ON org_sync_memberships');
    const retry = await w.app.inject({
      method: 'POST',
      url: action === 'add' ? '/api/v1/teams/members' : '/api/v1/teams/members/delete',
      headers: w.headers,
      payload: { teamId: w.teamId, userId: w.actor.id, role: 'admin' }
    });
    expect(retry.statusCode, retry.body).toBe(action === 'add' ? 201 : 200);
    expect((await w.pool.query('SELECT * FROM org_sync_memberships')).rows).toEqual([]);
  },
  60000
);

it('allows removing a suspended local member and clears only that original relationship', async () => {
  const w = await world();
  const memberId = newEntityId();
  await w.pool.query(
    "INSERT INTO identity_users(id,tenant_id,email,display_name,status,roles,password_hash,created_at,updated_at) VALUES($1,$2,'remove-suspended@example.test','Suspended','suspended','[]','unusable:directory',now(),now())",
    [memberId, w.tenantId]
  );
  for (const userId of [memberId, w.actor.id]) {
    await w.pool.query(
      "INSERT INTO team_members(team_id,user_id,role,added_by) VALUES($1,$2,'member',$3)",
      [w.teamId, userId, w.actor.id]
    );
    await w.pool.query("INSERT INTO org_sync_memberships VALUES($1,'feishu',$2,$3)", [
      w.tenantId,
      w.teamId,
      userId
    ]);
  }
  const response = await w.app.inject({
    method: 'POST',
    url: '/api/v1/teams/members/delete',
    headers: w.headers,
    payload: { teamId: w.teamId, userId: memberId }
  });
  expect(response.statusCode, response.body).toBe(200);
  expect((await w.pool.query('SELECT user_id FROM team_members')).rows).toEqual([
    { user_id: w.actor.id }
  ]);
  expect((await w.pool.query('SELECT user_id FROM org_sync_memberships')).rows).toEqual([
    { user_id: w.actor.id }
  ]);
}, 60000);

async function syncedMember() {
  const w = await world();
  const source = await orgSyncTestSource(w.pool, w.tenantId);
  const snapshot: OrgSnapshot = {
    externalOrgId: 'isolated-organization',
    departments: [{ id: 'dept', name: 'Original team', parentId: null }],
    users: [
      {
        id: 'ou_member',
        email: 'team-admin@example.test',
        name: 'Team admin',
        departmentIds: ['dept']
      }
    ]
  };
  const sync = new OrgSyncService(w.pool, async () => source.prove(snapshot), source.authority);
  const input = {
    tenantId: w.tenantId,
    actorId: w.actor.id,
    provider: 'feishu',
    strategy: 'merge' as const,
    targetTeamId: '',
    idempotencyKey: 'first'
  };
  const apply = async (idempotencyKey: string) => {
    const preview = await sync.preview(input);
    return sync.apply({ ...input, idempotencyKey, snapshotDigest: preview.snapshotDigest });
  };
  await apply('first');
  return { ...w, sync, input, snapshot, apply };
}

it('writes only changed Feishu team and member profiles on a new full sync', async () => {
  const w = await syncedMember();
  const state = async () =>
    (
      await w.pool.query(
        `SELECT t.name,u.display_name,t.xmin::text AS team_rev,u.xmin::text AS user_rev,
              t.updated_at AS team_time,u.updated_at AS user_time
       FROM teams t JOIN team_members m ON m.team_id=t.id JOIN identity_users u ON u.id=m.user_id
       WHERE t.id=$1 AND u.id=$2`,
        [w.teamId, w.actor.id]
      )
    ).rows[0];
  const before = await state();
  expect(before).toMatchObject({ name: 'Original team', display_name: 'Team admin' });
  await w.apply('unchanged');
  expect(await state()).toEqual(before);
  w.snapshot.departments[0]!.name = 'Updated team';
  await w.apply('team-only');
  const changed = await state();
  expect(changed).toMatchObject({ name: 'Updated team', user_rev: before.user_rev });
  w.snapshot.users[0]!.name = 'Updated member';
  await w.apply('member-only');
  expect(await state()).toMatchObject({
    display_name: 'Updated member',
    team_rev: changed.team_rev
  });
}, 60000);

it.each(['member_without_email', 'duplicate_email'] as const)(
  'keeps skipped Feishu members during merge and refuses a destructive replacement for %s',
  async (kind) => {
    const w = await syncedMember();
    w.snapshot.users = [];
    w.snapshot.warnings = [{ kind, id: 'ou_member', name: 'Team admin' }];
    expect(await w.apply('partial-merge')).toMatchObject({
      issues: w.snapshot.warnings,
      summary: { membershipsRemoved: 0 }
    });
    const input = {
      ...w.input,
      strategy: 'replace' as const,
      confirmReplace: true,
      idempotencyKey: 'partial-replace'
    };
    await expect(w.sync.preview(input)).rejects.toMatchObject({ code: 'org_directory_incomplete' });
    const warnings = w.snapshot.warnings;
    delete w.snapshot.warnings;
    const preview = await w.sync.preview(input);
    expect(preview.summary.membershipsRemoved).toBe(1);
    // An older preview may still be stored with informational skips.
    await w.pool.query(
      "UPDATE org_sync_snapshots SET snapshot=jsonb_set(snapshot,'{warnings}',$3::jsonb) WHERE tenant_id=$1 AND digest=$2",
      [w.tenantId, preview.snapshotDigest, JSON.stringify(warnings)]
    );
    await expect(
      w.sync.apply({ ...input, snapshotDigest: preview.snapshotDigest })
    ).rejects.toMatchObject({ code: 'org_directory_incomplete' });
    expect((await w.pool.query('SELECT user_id FROM team_members')).rows).toEqual([
      { user_id: w.actor.id }
    ]);
    expect((await w.pool.query('SELECT user_id FROM org_sync_memberships')).rows).toEqual([
      { user_id: w.actor.id }
    ]);
  },
  60000
);

it.each(['suspended', 'left'] as const)(
  'rechecks a mapped Feishu member after an email change when the member is %s',
  async (reason) => {
    const w = await syncedMember();
    w.snapshot.users[0]!.email = 'new-address@example.test';
    const preview = await w.sync.preview(w.input);
    const blocked = await w.pool.query(
      reason === 'suspended'
        ? "UPDATE identity_users SET status='suspended' WHERE id=$1"
        : "UPDATE identity_account_memberships SET status='left',left_at=now() WHERE user_id=$1",
      [w.actor.id]
    );
    expect(blocked.rowCount).toBe(1);
    await expect(
      w.sync.apply({
        ...w.input,
        idempotencyKey: 'stale-member',
        snapshotDigest: preview.snapshotDigest
      })
    ).rejects.toMatchObject({ code: 'org_email_conflict' });
    await expect(w.sync.preview(w.input)).rejects.toMatchObject({ code: 'org_email_conflict' });
    expect(
      (await w.pool.query('SELECT email FROM identity_users WHERE id=$1', [w.actor.id])).rows
    ).toEqual([{ email: 'team-admin@example.test' }]);
    expect((await w.pool.query('SELECT idempotency_key FROM org_sync_operations')).rows).toEqual([
      { idempotency_key: 'first' }
    ]);
  },
  60000
);

async function replacement(w: Awaited<ReturnType<typeof world>>) {
  const source = await orgSyncTestSource(w.pool, w.tenantId);
  const sync = new OrgSyncService(
    w.pool,
    async () =>
      source.prove({ externalOrgId: 'isolated-organization', departments: [], users: [] }),
    source.authority
  );
  const input = {
    tenantId: w.tenantId,
    actorId: w.actor.id,
    provider: 'feishu' as const,
    strategy: 'replace' as const,
    confirmReplace: true,
    targetTeamId: '',
    idempotencyKey: 'isolated-replacement'
  };
  const preview = await sync.preview(input);
  return { sync, input: { ...input, snapshotDigest: preview.snapshotDigest }, preview };
}

it('refuses a legacy source-ownership row pointing outside its tenant without deleting the foreign membership', async () => {
  const w = await world();
  const { sync, input } = await replacement(w);
  await w.pool.query(
    "INSERT INTO team_members(team_id,user_id,role,added_by) VALUES($1,$2,'member',$2)",
    [w.foreignTeamId, w.foreignUserId]
  );
  await w.pool.query("INSERT INTO org_sync_memberships VALUES($1,'feishu',$2,$3)", [
    w.tenantId,
    w.foreignTeamId,
    w.foreignUserId
  ]);
  const before = (await w.pool.query('SELECT * FROM team_members')).rows;
  await expect(sync.apply(input)).rejects.toMatchObject({ code: 'org_membership_conflict' });
  expect((await w.pool.query('SELECT * FROM team_members')).rows).toEqual(before);
  expect((await w.pool.query('SELECT * FROM org_sync_memberships')).rows).toHaveLength(1);
  expect((await w.pool.query('SELECT * FROM org_sync_operations')).rows).toEqual([]);
}, 60000);

it('does not report an already absent source membership as removed', async () => {
  const w = await world();
  await w.pool.query("INSERT INTO org_sync_memberships VALUES($1,'feishu',$2,$3)", [
    w.tenantId,
    w.teamId,
    w.actor.id
  ]);
  const { sync, input, preview } = await replacement(w);
  expect(preview.summary).toMatchObject({ membershipsRemoved: 0 });
  expect(await sync.apply(input)).toMatchObject({ summary: { membershipsRemoved: 0 } });
  expect((await w.pool.query('SELECT * FROM org_sync_memberships')).rows).toEqual([]);
}, 60000);

it('replaces only the current source membership and preserves local and other-source members', async () => {
  const w = await world();
  const local = newEntityId(),
    other = newEntityId();
  for (const [id, email] of [
    [local, 'manual@example.test'],
    [other, 'other-source@example.test']
  ])
    await w.pool.query(
      "INSERT INTO identity_users(id,tenant_id,email,display_name,status,roles,password_hash,created_at,updated_at) VALUES($1,$2,$3,'Directory member','active','[]','unusable:directory',now(),now())",
      [id, w.tenantId, email]
    );
  for (const id of [w.actor.id, local, other])
    await w.pool.query(
      "INSERT INTO team_members(team_id,user_id,role,added_by) VALUES($1,$2,'member',$3)",
      [w.teamId, id, w.actor.id]
    );
  for (const [provider, id] of [
    ['feishu', w.actor.id],
    ['dingtalk', other]
  ])
    await w.pool.query('INSERT INTO org_sync_memberships VALUES($1,$2,$3,$4)', [
      w.tenantId,
      provider,
      w.teamId,
      id
    ]);
  const { sync, input, preview } = await replacement(w);
  expect(preview.summary).toMatchObject({ membershipsRemoved: 1 });
  const result = await sync.apply(input);
  expect(result).toMatchObject({ summary: { membershipsRemoved: 1 } });
  expect((await w.pool.query('SELECT user_id FROM team_members ORDER BY user_id')).rows).toEqual(
    [local, other].sort().map((user_id) => ({ user_id }))
  );
  expect((await w.pool.query('SELECT provider,user_id FROM org_sync_memberships')).rows).toEqual([
    { provider: 'dingtalk', user_id: other }
  ]);
  expect(await sync.apply(input)).toEqual({ ...result, reused: true });
}, 60000);

it('preserves a membership still owned by another source when replacing the current source', async () => {
  const w = await world();
  await w.pool.query(
    "INSERT INTO team_members(team_id,user_id,role,added_by) VALUES($1,$2,'member',$2)",
    [w.teamId, w.actor.id]
  );
  for (const provider of ['feishu', 'dingtalk'])
    await w.pool.query('INSERT INTO org_sync_memberships VALUES($1,$2,$3,$4)', [
      w.tenantId,
      provider,
      w.teamId,
      w.actor.id
    ]);
  const { sync, input, preview } = await replacement(w);
  expect(preview.summary).toMatchObject({ membershipsRemoved: 0 });
  expect(await sync.apply(input)).toMatchObject({ summary: { membershipsRemoved: 0 } });
  expect((await w.pool.query('SELECT user_id FROM team_members')).rows).toEqual([
    { user_id: w.actor.id }
  ]);
  expect((await w.pool.query('SELECT provider FROM org_sync_memberships')).rows).toEqual([
    { provider: 'dingtalk' }
  ]);
}, 60000);

it('previews retained memberships by the original user and team without counting duplicate source department references', async () => {
  const w = await world();
  await w.pool.query(
    "INSERT INTO team_members(team_id,user_id,role,added_by) VALUES($1,$2,'member',$2)",
    [w.teamId, w.actor.id]
  );
  await w.pool.query("INSERT INTO org_sync_memberships VALUES($1,'feishu',$2,$3)", [
    w.tenantId,
    w.teamId,
    w.actor.id
  ]);
  await w.pool.query("INSERT INTO org_sync_teams VALUES($1,'feishu','department',$2)", [
    w.tenantId,
    w.teamId
  ]);
  const source = await orgSyncTestSource(w.pool, w.tenantId);
  const sync = new OrgSyncService(
    w.pool,
    async () =>
      source.prove({
        externalOrgId: 'isolated-organization',
        departments: [{ id: 'department', name: 'Original team', parentId: null }],
        users: [
          {
            id: 'member',
            email: 'team-admin@example.test',
            name: 'Team admin',
            departmentIds: ['department', 'department']
          }
        ]
      }),
    source.authority
  );
  const input = {
    tenantId: w.tenantId,
    actorId: w.actor.id,
    provider: 'feishu' as const,
    strategy: 'replace' as const,
    confirmReplace: true,
    targetTeamId: '',
    idempotencyKey: 'retained-source'
  };
  const preview = await sync.preview(input);
  expect(preview.summary).toMatchObject({ membershipsRemoved: 0, membershipsUpserted: 1 });
  expect(await sync.apply({ ...input, snapshotDigest: preview.snapshotDigest })).toMatchObject({
    summary: { membershipsRemoved: 0, membershipsUpserted: 1 }
  });
  expect((await w.pool.query('SELECT user_id FROM team_members')).rows).toEqual([
    { user_id: w.actor.id }
  ]);
}, 60000);

it.each([
  'added-ownership',
  'member-recreated',
  'role-changed',
  'other-source-added',
  'other-source-removed'
] as const)(
  'requires a fresh replacement preview after %s and permits explicit retry',
  async (change) => {
    const w = await world();
    await w.pool.query(
      "INSERT INTO team_members(team_id,user_id,role,added_by) VALUES($1,$2,'member',$2)",
      [w.teamId, w.actor.id]
    );
    await w.pool.query("INSERT INTO org_sync_memberships VALUES($1,'feishu',$2,$3)", [
      w.tenantId,
      w.teamId,
      w.actor.id
    ]);
    if (change === 'other-source-removed')
      await w.pool.query("INSERT INTO org_sync_memberships VALUES($1,'dingtalk',$2,$3)", [
        w.tenantId,
        w.teamId,
        w.actor.id
      ]);
    const { sync, input } = await replacement(w);
    if (change === 'added-ownership') {
      const teamId = newEntityId();
      await w.pool.query(
        "INSERT INTO teams(id,tenant_id,name,created_by) VALUES($1,$2,'Added after preview',$3)",
        [teamId, w.tenantId, w.actor.id]
      );
      await w.pool.query(
        "INSERT INTO team_members(team_id,user_id,role,added_by) VALUES($1,$2,'member',$2)",
        [teamId, w.actor.id]
      );
      await w.pool.query("INSERT INTO org_sync_memberships VALUES($1,'feishu',$2,$3)", [
        w.tenantId,
        teamId,
        w.actor.id
      ]);
    } else if (change === 'member-recreated') {
      await w.pool.query('DELETE FROM team_members WHERE team_id=$1 AND user_id=$2', [
        w.teamId,
        w.actor.id
      ]);
      await w.pool.query(
        "INSERT INTO team_members(team_id,user_id,role,added_by) VALUES($1,$2,'member',$2)",
        [w.teamId, w.actor.id]
      );
    } else if (change === 'role-changed')
      await w.pool.query("UPDATE team_members SET role='admin' WHERE team_id=$1", [w.teamId]);
    else if (change === 'other-source-added')
      await w.pool.query("INSERT INTO org_sync_memberships VALUES($1,'dingtalk',$2,$3)", [
        w.tenantId,
        w.teamId,
        w.actor.id
      ]);
    else await w.pool.query("DELETE FROM org_sync_memberships WHERE provider='dingtalk'");
    const before = (await w.pool.query('SELECT * FROM team_members ORDER BY team_id,user_id')).rows;
    const ownership = (
      await w.pool.query('SELECT * FROM org_sync_memberships ORDER BY provider,team_id,user_id')
    ).rows;
    await expect(sync.apply(input)).rejects.toMatchObject({ code: 'replacement_preview_changed' });
    expect(
      (await w.pool.query('SELECT * FROM team_members ORDER BY team_id,user_id')).rows
    ).toEqual(before);
    expect(
      (await w.pool.query('SELECT * FROM org_sync_memberships ORDER BY provider,team_id,user_id'))
        .rows
    ).toEqual(ownership);
    expect((await w.pool.query('SELECT * FROM org_sync_operations')).rows).toEqual([]);
    const refreshed = await sync.preview(input);
    const applied = await sync.apply({ ...input, snapshotDigest: refreshed.snapshotDigest });
    expect(applied).toMatchObject({
      summary: {
        membershipsRemoved:
          change === 'added-ownership' ? 2 : change === 'other-source-added' ? 0 : 1
      }
    });
  },
  60000
);

it.each(['missing', 'tampered'] as const)(
  'refuses a %s replacement plan stored with an unexecuted preview',
  async (change) => {
    const w = await world();
    await w.pool.query(
      "INSERT INTO team_members(team_id,user_id,role,added_by) VALUES($1,$2,'member',$2)",
      [w.teamId, w.actor.id]
    );
    await w.pool.query("INSERT INTO org_sync_memberships VALUES($1,'feishu',$2,$3)", [
      w.tenantId,
      w.teamId,
      w.actor.id
    ]);
    const { sync, input } = await replacement(w);
    if (change === 'missing')
      await w.pool.query("UPDATE org_sync_snapshots SET snapshot=snapshot-'replacementPlan'");
    else
      await w.pool.query(
        "UPDATE org_sync_snapshots SET snapshot=jsonb_set(snapshot,'{replacementPlan,entries}','[]'::jsonb)"
      );
    await expect(sync.apply(input)).rejects.toMatchObject({
      code: change === 'missing' ? 'replacement_preview_required' : 'snapshot_conflict'
    });
    expect((await w.pool.query('SELECT * FROM team_members')).rows).toHaveLength(1);
    expect((await w.pool.query('SELECT * FROM org_sync_operations')).rows).toEqual([]);
  },
  60000
);

it('round trips the console department, monthly limits and primary member without rewriting unrelated records', async () => {
  const w = await world();
  const post = (url: string, payload: Record<string, unknown> = {}) =>
    w.app.inject({ method: 'POST', url, headers: w.headers, payload });
  await w.pool.query(
    'INSERT INTO tenant_quotas(tenant_id,member_monthly_token_limit,member_monthly_cost_limit) VALUES($1,50,1) ON CONFLICT DO NOTHING',
    [w.tenantId]
  );
  let response = await post('/api/v1/teams', { name: '研发', parentTeamId: w.foreignTeamId });
  expect(response.statusCode, response.body).toBe(404);
  response = await post('/api/v1/teams', {
    name: '研发',
    parentTeamId: w.teamId,
    monthlyTokenLimit: 9000,
    monthlyCostLimitCents: 10005,
    memberMonthlyTokenLimit: 500,
    memberMonthlyCostLimitCents: 1050
  });
  expect(response.statusCode, response.body).toBe(201);
  const teamId = response.json().id;
  expect(response.json()).toMatchObject({
    name: '研发',
    parentTeamId: w.teamId,
    monthlyTokenLimit: 9000,
    monthlyCostLimitCents: 10005,
    memberMonthlyTokenLimit: 500,
    memberMonthlyCostLimitCents: 1050
  });
  response = await post('/api/v1/teams', { name: '研发', parentTeamId: w.teamId });
  expect(response.statusCode, response.body).toBe(409);
  response = await post('/api/v1/teams/update?teamId=' + w.teamId, { parentTeamId: teamId });
  expect(response.statusCode, response.body).toBe(400);
  response = await post('/api/v1/teams/delete?teamId=' + w.teamId);
  expect(response.statusCode, response.body).toBe(409);
  await w.pool.query('INSERT INTO team_members(team_id,user_id,is_primary) VALUES($1,$2,true)', [
    w.teamId,
    w.actor.id
  ]);
  response = await post('/api/v1/teams/members?teamId=' + teamId, {
    userIds: [w.actor.id, w.foreignUserId]
  });
  expect(response.statusCode, response.body).toBe(404);
  expect(
    (
      await w.pool.query('SELECT team_id,is_primary FROM team_members WHERE user_id=$1', [
        w.actor.id
      ])
    ).rows
  ).toEqual([{ team_id: w.teamId, is_primary: true }]);
  response = await post('/api/v1/teams/members?teamId=' + teamId, { userIds: [w.actor.id] });
  expect(response.statusCode, response.body).toBe(201);
  response = await post('/api/v1/teams/update?teamId=' + teamId, {
    name: '平台',
    memberMonthlyTokenLimit: 1500
  });
  expect(response.statusCode, response.body).toBe(200);
  expect(response.json()).toMatchObject({
    name: '平台',
    monthlyTokenLimit: 9000,
    monthlyCostLimitCents: 10005,
    memberMonthlyTokenLimit: 1500
  });
  response = await w.app.inject({ url: '/api/v1/identity/members-governance', headers: w.headers });
  expect(response.statusCode, response.body).toBe(200);
  expect(
    response.json().members.find((row: { id: string }) => row.id === w.actor.id)
  ).toMatchObject({
    primaryTeamId: teamId,
    quotaSource: 'team',
    quotaTokenLimit: 1500,
    quotaCostLimitYuan: 10.5
  });
  response = await post('/api/v1/teams/delete?teamId=' + teamId);
  expect(response.statusCode, response.body).toBe(409);
  response = await post('/api/v1/teams/members/delete?teamId=' + teamId + '&userId=' + w.actor.id);
  expect(response.statusCode, response.body).toBe(200);
  response = await post('/api/v1/teams/delete?teamId=' + teamId);
  expect(response.statusCode, response.body).toBe(200);
  expect(
    (await w.pool.query('SELECT deleted FROM teams WHERE id=$1', [teamId])).rows[0]
  ).toMatchObject({ deleted: true });
  response = await post('/api/v1/teams', { name: '平台', parentTeamId: w.teamId });
  expect(response.statusCode, response.body).toBe(201);
  expect(response.json().id).not.toBe(teamId);
}, 60000);
