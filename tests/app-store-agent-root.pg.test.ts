import { visibleAgentCardReleaseIds } from '@keeco/identity';
import { newEntityId } from '@keeco/ids';
import { expect, it } from 'vitest';
import { cloudCredentialWorld } from './helpers/cloud-credentials.js';
import { publishSkillThroughRoot } from './helpers/app-store-skill-route.js';
import { publishAgentThroughRoot } from './helpers/app-store-agent-route.js';
it('publishes through the actual Web account session and retains the publication after restart', async () => {
  const world = await cloudCredentialWorld();
  try {
    const email = 'native-agent-store@example.test',
      password = 'isolated-native-store-123';
    const registered = await world.app.inject({
      method: 'POST',
      url: '/api/v1/auth/register',
      payload: { email, password }
    });
    expect(registered.statusCode, registered.body).toBe(201);
    const login = await world.app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { email, password }
    });
    expect(login.statusCode, login.body).toBe(200);
    const headers = { cookie: world.cookieOf(login), origin: 'http://localhost' };
    const { receipt, url, payload } = await publishAgentThroughRoot(world.app, headers);
    expect(receipt.store.item.owner).toEqual({ kind: 'account', id: registered.json().accountId });
    await world.restart();
    const replay = await world.app.inject({ method: 'POST', url, headers, payload });
    expect(replay.statusCode, replay.body).toBe(200);
    expect(replay.json()).toEqual(receipt);
    const skill = await publishSkillThroughRoot(world.app, headers);
    const captured = await world.app.inject({
      method: 'POST',
      url: `/api/v1/skill/revisions/${skill.skill.latestRevisionId}/publication-revisions`,
      headers,
      payload: {}
    });
    expect(captured.statusCode, captured.body).toBe(201);
    const withSkill = await publishAgentThroughRoot(world.app, headers, undefined, {
      publicationDigest: captured.json().revisionDigest,
      itemId: skill.receipt.item.id,
      versionId: skill.receipt.version.id
    });
    expect(withSkill.receipt.store.version.manifest).toMatchObject({
      schemaVersion: 2,
      composition: {
        requires: [{ itemId: skill.receipt.item.id, versionId: skill.receipt.version.id }]
      }
    });
    await world.restart();
    const recovered = await world.app.inject({
      method: 'POST',
      url: withSkill.url,
      headers,
      payload: withSkill.payload
    });
    expect(recovered.statusCode, recovered.body).toBe(200);
    expect(recovered.json()).toEqual(withSkill.receipt);
  } finally {
    await world.close();
  }
}, 60000);

it('keeps enterprise source ownership after creator departure while requiring current member management and domain rights', async () => {
  const world = await cloudCredentialWorld();
  try {
    const tenantId = newEntityId();
    await world.pool.query(
      "INSERT INTO identity_tenants(id,name,kind,status) VALUES($1,'Isolated publishing enterprise','organization','active')",
      [tenantId]
    );
    async function member(email: string) {
      const password = 'isolated-enterprise-publishing-123';
      const registration = await world.app.inject({
        method: 'POST',
        url: '/api/v1/auth/register',
        payload: { email, password }
      });
      expect(registration.statusCode, registration.body).toBe(201);
      const accountId = registration.json().accountId;
      const userId = newEntityId();
      await world.pool.query(
        "INSERT INTO identity_users(id,tenant_id,email,display_name,status,roles,password_hash,created_at,updated_at) VALUES($1,$2,$3,'Publisher','active','[\"tenant_admin\"]','!',now(),now())",
        [userId, tenantId, email]
      );
      await world.pool.query(
        'INSERT INTO identity_account_memberships(user_id,account_id,tenant_id) VALUES($1,$2,$3)',
        [userId, accountId, tenantId]
      );
      await world.pool.query(
        "INSERT INTO identity_user_roles(user_id,role_id) SELECT $1,id FROM identity_roles WHERE code='tenant_admin' AND NOT deleted",
        [userId]
      );
      const login = await world.app.inject({
        method: 'POST',
        url: '/api/v1/auth/login',
        payload: { email, password }
      });
      expect(login.statusCode, login.body).toBe(200);
      const cookie = world.cookieOf(login);
      await world.installConsole(tenantId);
      const issued = await world.app.inject({
        method: 'POST',
        url: '/api/v1/auth/management-session',
        headers: { cookie, origin: 'http://localhost' },
        payload: { tenantId, password }
      });
      expect(issued.statusCode, issued.body).toBe(200);
      return {
        accountId,
        userId,
        headers: {
          cookie: `${cookie}; ${world.cookieOf(issued, true)}`,
          origin: 'http://localhost',
          'x-keeco-credential-audience': 'management'
        }
      };
    }
    const creator = await member('agent-creator@example.test');
    const administrator = await member('agent-administrator@example.test');
    const { receipt, url, payload } = await publishAgentThroughRoot(
      world.app,
      creator.headers,
      tenantId
    );
    expect(receipt.store.item.owner).toEqual({ kind: 'enterprise', id: tenantId });
    const releases = '/api/v1/agent-center/releases';
    const catalog = await world.app.inject({ url: releases, headers: creator.headers });
    expect(catalog.json().data).toContainEqual(
      expect.objectContaining({ releaseId: receipt.id, publishedAt: receipt.createdAt })
    );
    const grantInput = { visibility: { scope: 'users', userIds: [administrator.userId] } };
    const grant = await world.app.inject({
      method: 'POST',
      url: releases + '/grants?releaseId=' + receipt.id,
      headers: creator.headers,
      payload: grantInput
    });
    expect(grant.statusCode, grant.body).toBe(201);
    const listForMember = (headers: typeof creator.headers) =>
      world.app.inject({
        url: '/api/self/v1/agent-center/grants',
        headers: { cookie: headers.cookie.split('; ')[0]! }
      });
    expect((await listForMember(administrator.headers)).json().data).toEqual([]);
    const resourceUrl = '/api/v1/enterprise-resource-grants?tenantId=' + tenantId;
    const directory = await world.app.inject({ url: resourceUrl, headers: creator.headers });
    const agentId = grant.json().agentId;
    expect(directory.json().resources).toContainEqual(
      expect.objectContaining({ kind: 'Agent', id: agentId })
    );
    const access = await world.app.inject({
      method: 'POST',
      url: resourceUrl,
      headers: creator.headers,
      payload: {
        tenantId,
        kind: 'Agent',
        resourceId: agentId,
        binding: agentId,
        scope: 'tenant',
        subjectId: tenantId
      }
    });
    expect(access.statusCode, access.body).toBe(200);
    expect((await listForMember(creator.headers)).json().data).toEqual([]);
    expect((await listForMember(administrator.headers)).json().data).toContainEqual(
      expect.objectContaining({
        grant: expect.objectContaining({
          grantId: grant.json().grantId,
          currentReleaseId: receipt.id,
          ...grantInput
        })
      })
    );

    const db = await world.pool.connect();
    try {
      await db.query('BEGIN');
      const visible = (userId: string, target = agentId) =>
        visibleAgentCardReleaseIds(db, { tenantId, userId }, [{ id: receipt.id, agentId: target }]);
      expect(await visible(administrator.userId)).toEqual(new Set());
      await db.query(
        'INSERT INTO agent_installations(id,tenant_id,agent_id,release_id,installed_by) VALUES($1,$2,$3,$4,$5)',
        [newEntityId(), tenantId, agentId, receipt.id, creator.userId]
      );
      expect(await visible(administrator.userId)).toEqual(new Set([receipt.id]));
      expect(await visible(creator.userId)).toEqual(new Set());
      expect(await visible(administrator.userId, newEntityId())).toEqual(new Set());
      const toggle = (enabled: boolean) =>
        db.query('UPDATE agent_center_grants SET enabled=$2 WHERE id=$1', [
          grant.json().grantId,
          enabled
        ]);
      await toggle(false);
      expect(await visible(administrator.userId)).toEqual(new Set());
      await toggle(true);
      expect(await visible(administrator.userId)).toEqual(new Set([receipt.id]));
      await db.query(
        "INSERT INTO agent_release_revocations(id,tenant_id,agent_id,release_id,reason_code,created_by) VALUES($1,$2,$3,$4,'withdrawn',$5)",
        [newEntityId(), tenantId, agentId, receipt.id, creator.userId]
      );
      expect(await visible(administrator.userId)).toEqual(new Set());
    } finally {
      await db.query('ROLLBACK');
      db.release();
    }

    const currentGrants = (
      await world.app.inject({ url: resourceUrl, headers: creator.headers })
    ).json().grants;
    const revoke = await world.app.inject({
      method: 'POST',
      url: '/api/v1/enterprise-resource-grants/revoke?tenantId=' + tenantId,
      headers: creator.headers,
      payload: { tenantId, id: currentGrants[0].id }
    });
    expect(revoke.statusCode, revoke.body).toBe(200);
    expect((await listForMember(administrator.headers)).json().data).toEqual([]);
    const exportPersonal = await world.app.inject({
      method: 'POST',
      url: url.replace(`&enterpriseId=${tenantId}`, ''),
      headers: creator.headers,
      payload: { revisionId: payload.revisionId, channel: 'stable', visibility: 'public' }
    });
    expect(exportPersonal.statusCode, exportPersonal.body).toBe(403);
    const conflicting = await world.app.inject({
      method: 'POST',
      url,
      headers: creator.headers,
      payload: { ...payload, enterpriseId: newEntityId() }
    });
    expect(conflicting.statusCode, conflicting.body).toBe(400);
    const missing = await world.app.inject({
      method: 'POST',
      url,
      headers: { ...creator.headers, cookie: creator.headers.cookie.split('; ')[0]! },
      payload
    });
    expect(missing.statusCode, missing.body).toBe(403);
    const missingCreate = await world.app.inject({
      method: 'POST',
      url: `/api/v1/agents?enterpriseId=${tenantId}`,
      headers: { cookie: creator.headers.cookie.split('; ')[0]!, origin: 'http://localhost' },
      payload: { name: 'Must not create a personal fallback' }
    });
    expect(missingCreate.statusCode, missingCreate.body).toBe(403);
    const wrongAccount = await world.app.inject({
      method: 'POST',
      url,
      headers: {
        ...creator.headers,
        cookie: `${administrator.headers.cookie.split('; ')[0]}; ${creator.headers.cookie.split('; ')[1]}`
      },
      payload
    });
    expect(wrongAccount.statusCode, wrongAccount.body).toBe(403);
    const wrongTarget = await world.app.inject({
      method: 'POST',
      url: url.replace(tenantId, newEntityId()),
      headers: creator.headers,
      payload
    });
    expect(wrongTarget.statusCode, wrongTarget.body).toBe(403);
    await world.pool.query(
      "UPDATE identity_account_memberships SET status='left',left_at=now() WHERE account_id=$1 AND tenant_id=$2",
      [creator.accountId, tenantId]
    );
    const departed = await world.app.inject({
      method: 'POST',
      url,
      headers: creator.headers,
      payload
    });
    expect(departed.statusCode, departed.body).toBe(403);
    const retained = await world.app.inject({
      method: 'POST',
      url,
      headers: administrator.headers,
      payload
    });
    expect(retained.statusCode, retained.body).toBe(200);
    expect(retained.json()).toEqual(receipt);
    // Enterprise publishing and grant management must not prepare either
    // administrator's personal applications.
    expect((await world.pool.query('SELECT id FROM plugin_resource_install_plans')).rows).toEqual(
      []
    );
    const plan = await world.app.inject({
      method: 'POST',
      url: `/api/v1/plugin-resources/plans?enterpriseId=${tenantId}`,
      headers: administrator.headers,
      payload: {
        itemId: receipt.store.item.id,
        versionId: receipt.store.version.id,
        host: 'web',
        versionPolicy: 'fixed',
        configuration: []
      }
    });
    expect(plan.statusCode, plan.body).toBe(503);
    expect(plan.json().error.code).toBe('app_store_host_unavailable');
    expect((await world.pool.query('SELECT id FROM plugin_resource_install_plans')).rows).toEqual(
      []
    );
    await world.pool.query(
      "UPDATE identity_management_sessions SET expires_at=now()-interval '1 second'"
    );
    const expired = await world.app.inject({
      method: 'POST',
      url,
      headers: administrator.headers,
      payload
    });
    expect(expired.statusCode, expired.body).toBe(403);

    const personal = await world.app.inject({
      url: '/api/v1/account/profile',
      headers: { cookie: administrator.headers.cookie.split('; ')[0]! }
    });
    expect(personal.statusCode, personal.body).toBe(200);
    await expect
      .poll(
        async () =>
          (
            await world.pool.query(
              `SELECT p.owner_kind,p.owner_id,s.source_key FROM plugin_resource_install_plans p
             JOIN plugin_resource_source_items s ON s.item_id=p.item_id`
            )
          ).rows
      )
      .toEqual([]);
  } finally {
    await world.close();
  }
}, 60000);
