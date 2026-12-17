import { expect, it } from 'vitest';
import { cloudCredentialWorld } from './helpers/cloud-credentials.js';
it('plain Skill authoring stays private until an explicit authenticated store publication and replays after restart', async () => {
  const world = await cloudCredentialWorld();
  try {
    const email = 'skill-store-root@example.test',
      password = 'isolated-skill-store-123';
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
    const created = await world.app.inject({
      method: 'POST',
      url: '/api/v1/skill',
      headers,
      payload: {
        name: 'Local review',
        instruction: 'Review the supplied text.',
        creation: { creator: { kind: 'account', id: newEntityId() } },
        nativeBuild: { producer: 'forged' },
        sourceDigest: 'sha256:' + '0'.repeat(64)
      }
    });
    expect(created.statusCode, created.body).toBe(201);
    const skill = created.json();
    const creation = (
      await world.pool.query('SELECT creation_evidence FROM skills WHERE id=$1', [skill.id])
    ).rows[0].creation_evidence;
    expect(creation.creator).toEqual({ kind: 'account', id: registered.json().accountId });
    expect(creation.scope.userId).not.toBe(creation.creator.id);
    expect(created.body).not.toContain('creation');
    const original = (
      await world.pool.query('SELECT manifest FROM skill_revisions WHERE id=$1', [
        skill.latestRevisionId
      ])
    ).rows[0].manifest;
    for (const entry of ['', '  \t'])
      for (const instructionTemplate of ['First API edit.', 'Second API edit.']) {
        const malformed = await world.app.inject({
          method: 'POST',
          url: '/api/v1/skill/revisions?id=' + skill.id,
          headers,
          payload: { manifest: { ...original, entry, instructionTemplate } }
        });
        expect(malformed.statusCode, malformed.body).toBe(400);
        expect(malformed.json().error.code).toBe('invalid_manifest');
        const persisted = (
          await world.pool.query('SELECT latest_revision_id FROM skills WHERE id=$1', [skill.id])
        ).rows[0];
        expect(persisted.latest_revision_id).toBe(skill.latestRevisionId);
      }
    const edit = await world.app.inject({
      method: 'POST',
      url: '/api/v1/skill/revisions?id=' + skill.id,
      headers,
      payload: {
        manifest: { ...original, instructionTemplate: 'Review the text carefully.' },
        sourceDigest: 'sha256:' + '0'.repeat(64),
        nativeBuild: { producer: 'forged' }
      }
    });
    expect(edit.statusCode, edit.body).toBe(201);
    skill.latestRevisionId = edit.json().id;
    const unknownDeclaration = await world.app.inject({
      method: 'POST',
      url: '/api/v1/skill/revisions?id=' + skill.id,
      headers,
      payload: { manifest: { ...original, dependencies: [{ id: 'external-private-reference' }] } }
    });
    expect(unknownDeclaration.statusCode, unknownDeclaration.body).toBe(400);
    const unsupported = await world.app.inject({
      method: 'POST',
      url: '/api/v1/skill/revisions?id=' + skill.id,
      headers,
      payload: { manifest: { ...original, pluginKeys: ['legacy.plugin'] } }
    });
    expect(unsupported.statusCode, unsupported.body).toBe(201);
    const refused = await world.app.inject({
      method: 'POST',
      url: '/api/v1/skill/revisions/' + unsupported.json().id + '/plugin-publications',
      headers,
      payload: { idempotencyKey: 'unsupported' }
    });
    expect(refused.statusCode, refused.body).toBe(409);

    const pin = await world.app.inject({
      method: 'POST',
      url: '/api/v1/skill/revisions/' + skill.latestRevisionId + '/publication-revisions',
      headers,
      payload: {}
    });
    expect(pin.statusCode, pin.body).toBe(201);
    expect(pin.json().revisionDigest).toMatch(/^sha256:/);
    const before = await world.app.inject({
      method: 'GET',
      url: '/api/v1/plugin-resources/management/items',
      headers
    });
    expect(before.statusCode, before.body).toBe(200);
    expect(JSON.stringify(before.json())).not.toContain('Local review');
    const url = `/api/v1/skill/revisions/${skill.latestRevisionId}/plugin-publications`;
    const payload = { idempotencyKey: 'first-publication' };
    const response = await world.app.inject({ method: 'POST', url, headers, payload });
    expect(response.statusCode, response.body).toBe(200);
    const receipt = response.json();
    expect(receipt.item.owner).toEqual({ kind: 'account', id: registered.json().accountId });
    expect(receipt.item.visibility).toBe('owner');
    expect(receipt.item.head.versionId).toBe(receipt.version.id);
    await world.restart();
    const replay = await world.app.inject({ method: 'POST', url, headers, payload });
    expect(replay.statusCode, replay.body).toBe(200);
    expect(replay.json()).toEqual(receipt);
  } finally {
    await world.close();
  }
}, 60000);

import { publishSkillThroughRoot } from './helpers/app-store-skill-route.js';
import { newEntityId } from '@keeco/ids';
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
    const creator = await member('skill-creator@example.test');
    const administrator = await member('skill-administrator@example.test');
    const { receipt, url, payload, skill } = await publishSkillThroughRoot(
      world.app,
      creator.headers,
      tenantId
    );
    expect(receipt.item.owner).toEqual({ kind: 'enterprise', id: tenantId });
    const exportPersonal = await world.app.inject({
      method: 'POST',
      url: url.replace(`?enterpriseId=${tenantId}`, ''),
      headers: creator.headers,
      payload: { ...payload, visibility: 'public' }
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
      url: `/api/v1/skill?enterpriseId=${tenantId}`,
      headers: { cookie: creator.headers.cookie.split('; ')[0]!, origin: 'http://localhost' },
      payload: { name: 'Must not create a personal fallback', instruction: 'Review text.' }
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
    const fresh = await world.app.inject({
      method: 'POST',
      url,
      headers: administrator.headers,
      payload: { ...payload, idempotencyKey: 'after-creator-departure' }
    });
    expect(fresh.statusCode, fresh.body).toBe(200);
    expect(fresh.json().item.id).toBe(receipt.item.id);
    expect(fresh.json().version.id).not.toBe(receipt.version.id);
    const revisionId = skill.latestRevisionId;
    const domainRevision = (
      await world.pool.query('SELECT skill_id,manifest FROM skill_revisions WHERE id=$1', [
        revisionId
      ])
    ).rows[0];
    const edited = await world.app.inject({
      method: 'POST',
      url: '/api/v1/skill/revisions?id=' + domainRevision.skill_id + '&enterpriseId=' + tenantId,
      headers: administrator.headers,
      payload: {
        manifest: {
          ...domainRevision.manifest,
          instructionTemplate: 'Review as the authorized enterprise editor.'
        }
      }
    });
    expect(edited.statusCode, edited.body).toBe(201);
    const newVersion = await world.app.inject({
      method: 'POST',
      url:
        '/api/v1/skill/revisions/' +
        edited.json().id +
        '/plugin-publications?enterpriseId=' +
        tenantId,
      headers: administrator.headers,
      payload: { idempotencyKey: 'edited-by-new-administrator' }
    });
    expect(newVersion.statusCode, newVersion.body).toBe(200);
    expect(newVersion.json().item.id).toBe(receipt.item.id);
    const proof = (
      await world.pool.query(
        'SELECT s.creation_evidence,r.native_build FROM skills s JOIN skill_revisions r ON r.skill_id=s.id WHERE r.id=$1',
        [edited.json().id]
      )
    ).rows[0];
    expect(proof.creation_evidence.creator.id).toBe(creator.accountId);
    expect(proof.native_build.author.id).toBe(administrator.accountId);
    for (const permission of ['workspace.content.manage', 'app-store.manage']) {
      const removed = await world.pool.query(
        'DELETE FROM identity_role_permissions rp USING identity_roles r,identity_permissions p WHERE rp.role_id=r.id AND rp.permission_id=p.id AND r.code=$1 AND p.code=$2 RETURNING rp.role_id,rp.permission_id',
        ['tenant_admin', permission]
      );
      expect(removed.rows).toHaveLength(1);
      const denied = await world.app.inject({
        method: 'POST',
        url,
        headers: administrator.headers,
        payload: { ...payload, idempotencyKey: 'without-' + permission }
      });
      expect(denied.statusCode, denied.body).toBe(403);
      await world.pool.query(
        'INSERT INTO identity_role_permissions(role_id,permission_id) VALUES($1,$2)',
        [removed.rows[0].role_id, removed.rows[0].permission_id]
      );
    }
    const plan = await world.app.inject({
      method: 'POST',
      url: `/api/v1/plugin-resources/plans?enterpriseId=${tenantId}`,
      headers: administrator.headers,
      payload: {
        itemId: receipt.item.id,
        versionId: receipt.version.id,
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
  } finally {
    await world.close();
  }
}, 60000);
