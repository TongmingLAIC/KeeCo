import { expect, it } from 'vitest';
import { newEntityId } from '@keeco/ids';
import { cloudCredentialWorld } from './helpers/cloud-credentials.js';
import type { FastifyInstance } from 'fastify';
async function publish(
  app: FastifyInstance,
  headers: Record<string, string>,
  enterpriseId?: string
) {
  const query = enterpriseId ? `?scope=platform&enterpriseId=${enterpriseId}` : '?scope=own';
  const p = await app.inject({
    method: 'POST',
    url: '/api/v1/model-providers' + query,
    headers,
    payload: {
      providerKey: 'provider',
      name: 'Private provider',
      baseUrl: 'https://private-enterprise-model.example.test/v1'
    }
  });
  expect(p.statusCode, p.body).toBe(201);
  const m = await app.inject({
    method: 'POST',
    url: '/api/v1/models' + query,
    headers,
    payload: {
      providerId: p.json().data.id,
      modelId: 'model',
      upstreamModelId: 'upstream-model',
      name: 'Published descriptor',
      protocolCapabilities: { 'openai.chat': { tools: true } }
    }
  });
  expect(m.statusCode, m.body).toBe(201);
  const target = enterpriseId ? `?enterpriseId=${enterpriseId}` : '';
  const capture = await app.inject({
    method: 'POST',
    url: `/api/v1/models/${m.json().data.id}/descriptor-revisions${target}`,
    headers,
    payload: {}
  });
  expect(capture.statusCode, capture.body).toBe(201);
  expect(capture.body).not.toContain('private-enterprise-model');
  const url = `/api/v1/models/${m.json().data.id}/store-publications${target}`;
  const payload = {
    descriptorRevisionId: capture.json().descriptorRevisionId,
    idempotencyKey: 'initial'
  };
  const published = await app.inject({ method: 'POST', url, headers, payload });
  expect(published.statusCode, published.body).toBe(200);
  return {
    url,
    payload,
    receipt: published.json(),
    modelId: m.json().data.id,
    providerId: p.json().data.id
  };
}
it('actual Web account creates a credential-free descriptor and private publication, preserving original account identity across restart', async () => {
  const w = await cloudCredentialWorld();
  try {
    const email = 'model-owner@example.test',
      password = 'isolated-model-owner-123';
    const registration = await w.app.inject({
      method: 'POST',
      url: '/api/v1/auth/register',
      payload: { email, password }
    });
    expect(registration.statusCode, registration.body).toBe(201);
    const login = await w.app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { email, password }
    });
    expect(login.statusCode, login.body).toBe(200);
    const headers = { cookie: w.cookieOf(login), origin: 'http://localhost' };
    const result = await publish(w.app, headers);
    expect(result.receipt.item.owner).toEqual({
      kind: 'account',
      id: registration.json().accountId
    });
    expect(result.receipt.item.visibility).toBe('owner');
    const proof = (
      await w.pool.query(
        "SELECT body FROM model_source_evidence WHERE kind='model' AND resource_id=$1",
        [result.modelId]
      )
    ).rows[0].body;
    expect(proof.creator).toEqual({ kind: 'account', id: registration.json().accountId });
    expect(proof.scope.userId).not.toBe(proof.creator.id);
    await w.restart();
    const replay = await w.app.inject({
      method: 'POST',
      url: result.url,
      headers,
      payload: result.payload
    });
    expect(replay.statusCode, replay.body).toBe(200);
    expect(replay.json()).toEqual(result.receipt);
  } finally {
    await w.close();
  }
}, 60000);
it('enterprise original ownership survives creator departure but current independent management and model/store rights remain required', async () => {
  const w = await cloudCredentialWorld();
  try {
    const tenantId = newEntityId();
    await w.pool.query(
      "INSERT INTO identity_tenants(id,name,kind,status) VALUES($1,'Descriptor enterprise','organization','active')",
      [tenantId]
    );
    async function member(email: string) {
      const password = 'isolated-enterprise-model-123';
      const registration = await w.app.inject({
        method: 'POST',
        url: '/api/v1/auth/register',
        payload: { email, password }
      });
      expect(registration.statusCode, registration.body).toBe(201);
      const accountId = registration.json().accountId,
        userId = newEntityId();
      await w.pool.query(
        "INSERT INTO identity_users(id,tenant_id,email,display_name,status,roles,password_hash,created_at,updated_at) VALUES($1,$2,$3,'Publisher','active','[\"tenant_admin\"]','!',now(),now())",
        [userId, tenantId, email]
      );
      await w.pool.query(
        'INSERT INTO identity_account_memberships(user_id,account_id,tenant_id) VALUES($1,$2,$3)',
        [userId, accountId, tenantId]
      );
      await w.pool.query(
        "INSERT INTO identity_user_roles(user_id,role_id) SELECT $1,id FROM identity_roles WHERE code='tenant_admin' AND NOT deleted",
        [userId]
      );
      const login = await w.app.inject({
        method: 'POST',
        url: '/api/v1/auth/login',
        payload: { email, password }
      });
      expect(login.statusCode, login.body).toBe(200);
      const cookie = w.cookieOf(login);
      await w.installConsole(tenantId);
      const issued = await w.app.inject({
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
          cookie: `${cookie}; ${w.cookieOf(issued, true)}`,
          origin: 'http://localhost',
          'x-keeco-credential-audience': 'management'
        }
      };
    }
    const creator = await member('model-creator@example.test'),
      manager = await member('model-manager@example.test');
    const result = await publish(w.app, creator.headers, tenantId);
    expect(result.receipt.item.owner).toEqual({ kind: 'enterprise', id: tenantId });
    const conflict = await w.app.inject({
      method: 'POST',
      url: result.url,
      headers: creator.headers,
      payload: { ...result.payload, enterpriseId: newEntityId() }
    });
    expect(conflict.statusCode, conflict.body).toBe(400);
    const noCredential = await w.app.inject({
      method: 'POST',
      url: result.url,
      headers: { ...manager.headers, cookie: manager.headers.cookie.split('; ')[0]! },
      payload: result.payload
    });
    expect(noCredential.statusCode, noCredential.body).toBe(403);
    const exportPersonal = await w.app.inject({
      method: 'POST',
      url: result.url.split('?')[0]!,
      headers: creator.headers,
      payload: { ...result.payload, visibility: 'public' }
    });
    expect(exportPersonal.statusCode, exportPersonal.body).toBe(403);
    await w.pool.query(
      "UPDATE identity_account_memberships SET status='left',left_at=now() WHERE user_id=$1",
      [creator.userId]
    );
    await w.pool.query("UPDATE identity_users SET status='disabled' WHERE id=$1", [creator.userId]);
    const edit = await w.app.inject({
      method: 'POST',
      url: `/api/v1/model-providers/update?scope=platform&id=${result.providerId}&enterpriseId=${tenantId}`,
      headers: manager.headers,
      payload: { rpmLimit: 44 }
    });
    expect(edit.statusCode, edit.body).toBe(200);
    const capture = await w.app.inject({
      method: 'POST',
      url: `/api/v1/models/${result.modelId}/descriptor-revisions?enterpriseId=${tenantId}`,
      headers: manager.headers,
      payload: {}
    });
    expect(capture.statusCode, capture.body).toBe(201);
    const fresh = await w.app.inject({
      method: 'POST',
      url: result.url,
      headers: manager.headers,
      payload: {
        descriptorRevisionId: capture.json().descriptorRevisionId,
        idempotencyKey: 'new-manager'
      }
    });
    expect(fresh.statusCode, fresh.body).toBe(200);
    expect(fresh.json().item.owner).toEqual(result.receipt.item.owner);
    const replay = await w.app.inject({
      method: 'POST',
      url: result.url,
      headers: manager.headers,
      payload: result.payload
    });
    expect(replay.statusCode, replay.body).toBe(200);
    expect(replay.json()).toEqual(result.receipt);
    for (const permission of ['model.manage', 'app-store.manage']) {
      const removed = await w.pool.query(
        'DELETE FROM identity_role_permissions rp USING identity_roles r,identity_permissions p WHERE rp.role_id=r.id AND rp.permission_id=p.id AND r.code=$1 AND p.code=$2 RETURNING rp.role_id,rp.permission_id',
        ['tenant_admin', permission]
      );
      expect(removed.rows).toHaveLength(1);
      const denied = await w.app.inject({
        method: 'POST',
        url: result.url,
        headers: manager.headers,
        payload: result.payload
      });
      expect(denied.statusCode, denied.body).toBe(403);
      await w.pool.query(
        'INSERT INTO identity_role_permissions(role_id,permission_id) VALUES($1,$2)',
        [removed.rows[0].role_id, removed.rows[0].permission_id]
      );
    }
    await w.pool.query(
      "UPDATE identity_account_memberships SET status='left',left_at=now() WHERE user_id=$1",
      [manager.userId]
    );
    const removed = await w.app.inject({
      method: 'POST',
      url: result.url,
      headers: manager.headers,
      payload: result.payload
    });
    expect(removed.statusCode, removed.body).toBe(403);
  } finally {
    await w.close();
  }
}, 60000);

it('personal ownership remains available without enabling shared catalog management through a legacy role', async () => {
  const w = await cloudCredentialWorld();
  try {
    const email = 'shared-personal-model@example.test',
      password = 'isolated-shared-model-123';
    const registration = await w.app.inject({
      method: 'POST',
      url: '/api/v1/auth/register',
      payload: { email, password }
    });
    expect(registration.statusCode, registration.body).toBe(201);
    const accountId = registration.json().accountId;
    const user = (
      await w.pool.query('SELECT owner_user_id FROM identity_accounts WHERE id=$1', [accountId])
    ).rows[0].owner_user_id;
    await w.pool.query(
      "INSERT INTO identity_user_roles(user_id,role_id) SELECT $1,id FROM identity_roles WHERE code='tenant_admin' AND NOT deleted ON CONFLICT DO NOTHING",
      [user]
    );
    const login = await w.app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { email, password }
    });
    expect(login.statusCode, login.body).toBe(200);
    const headers = { cookie: w.cookieOf(login), origin: 'http://localhost' };
    // The current operation profile rejects personal shared-catalog administration,
    // even when a historical directory role still carries model.manage.
    const refused = await w.app.inject({
      method: 'POST',
      url: '/api/v1/model-providers?scope=platform',
      headers,
      payload: {
        providerKey: 'shared-not-allowed',
        name: 'Shared',
        baseUrl: 'https://shared.example.test/v1'
      }
    });
    expect(refused.statusCode, refused.body).toBe(403);
    expect(refused.json().error.code).toBe('modelhub_unauthorized');
    const result = await publish(w.app, headers);
    expect(result.receipt.item.owner).toEqual({ kind: 'account', id: accountId });
    expect(
      (await w.pool.query('SELECT owner_user_id FROM models WHERE id=$1', [result.modelId])).rows[0]
        .owner_user_id
    ).toBe(user);
    const removed = await w.pool.query(
      "DELETE FROM identity_role_permissions rp USING identity_permissions p WHERE rp.permission_id=p.id AND p.code='model.manage' AND rp.role_id IN (SELECT role_id FROM identity_user_roles WHERE user_id=$1) RETURNING rp.role_id,rp.permission_id",
      [user]
    );
    expect(removed.rowCount).toBeGreaterThan(0);
    const replay = await w.app.inject({
      method: 'POST',
      url: result.url,
      headers,
      payload: result.payload
    });
    expect(replay.statusCode, replay.body).toBe(200);
    expect(replay.json()).toEqual(result.receipt);
  } finally {
    await w.close();
  }
}, 60000);
