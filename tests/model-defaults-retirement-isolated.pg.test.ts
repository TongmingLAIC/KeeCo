import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { configSchema, loadConfig } from '@keeco/config';
import type { Pool } from 'pg';
import { createPool, migrate, postgresEngine } from '@keeco/storage';
import { newEntityId } from '@keeco/ids';
import { hashSessionToken, type AccountAuthentication } from '@keeco/identity';
import { SecretsBox } from '@keeco/secrets';
import {
  ProviderCredentialResolver,
  resolveDefaultModelIdentifier,
  TenantScopeModelAccessPolicy,
  SqlModelCatalogStore
} from '@keeco/model-gateway';
import { buildApp } from '../apps/api/src/app.js';
import { MatterService, PgMatterStore } from './helpers/retired-matter/index.js';
import { dropTestSchema, migrateTestSchema } from './helpers/bounded-test-database.js';

const suite = existsSync('.local/test-database.yaml') ? describe : describe.skip;

/** The default account in the shape the pre-0254 schema stores it; today's account store needs a later schema. */
async function seedLocalDefault(
  pool: Pool
): Promise<{ token: string; authentication: AccountAuthentication }> {
  const accountId = newEntityId();
  const tenantId = newEntityId();
  const userId = newEntityId();
  const deviceId = newEntityId();
  const sessionId = newEntityId();
  const email = `default.${accountId}@accounts.invalid`;
  const token = `acs_${randomBytes(32).toString('base64url')}`;
  await pool.query("INSERT INTO identity_accounts(id,authentication_mode) VALUES ($1,'account')", [
    accountId
  ]);
  await pool.query(
    "INSERT INTO identity_account_credentials(account_id,email,display_name,password_hash) VALUES ($1,$2,'default','unusable:local-default')",
    [accountId, email]
  );
  await pool.query("INSERT INTO identity_tenants(id,name,kind) VALUES ($1,'default','personal')", [
    tenantId
  ]);
  await pool.query(
    `INSERT INTO identity_users(id,tenant_id,email,display_name,status,roles,password_hash,password_change_required,created_at,updated_at)
     VALUES ($1,$2,$3,'default','active','["tenant_admin"]','unusable:account',false,now(),now())`,
    [userId, tenantId, email]
  );
  await pool.query(
    'INSERT INTO identity_account_memberships(user_id,account_id,tenant_id) VALUES ($1,$2,$3)',
    [userId, accountId, tenantId]
  );
  await pool.query('UPDATE identity_accounts SET owner_user_id=$1 WHERE id=$2', [
    userId,
    accountId
  ]);
  await pool.query(
    "INSERT INTO identity_user_roles(user_id,role_id) SELECT $1,id FROM identity_roles WHERE code='tenant_admin'",
    [userId]
  );
  await pool.query(
    'INSERT INTO identity_login_devices(id,account_id,is_primary) VALUES ($1,$2,true)',
    [deviceId, accountId]
  );
  await pool.query(
    `INSERT INTO identity_account_sessions(id,account_id,credential_version,token_hash,expires_at,device_id,authenticated_by)
     VALUES ($1,$2,1,$3,now()+interval '1 hour',$4,'local-default')`,
    [sessionId, accountId, hashSessionToken(token), deviceId]
  );
  await pool.query('INSERT INTO identity_local_defaults(account_id) VALUES ($1)', [accountId]);
  return { token, authentication: { kind: 'account-session', accountId, sessionId } };
}
suite('account model defaults and historical retirement (isolated TEST)', () => {
  it('migrates owner preferences without rewriting evidence, binds Session/companion defaults, preserves read-only matter records', async () => {
    const loaded = await loadConfig('.local/test-database.yaml');
    if (!loaded.database) throw new Error('Independent TEST database required');
    const schema = 'model_defaults_' + randomBytes(8).toString('hex');
    const directory = mkdtempSync(resolve(tmpdir(), 'keeco-defaults-'));
    const connection = new URL(loaded.database.connectionString);
    connection.searchParams.set('options', `-c search_path=${schema} -c transaction_timeout=30s`);
    const database = { ...loaded.database, schema, connectionString: connection.toString() };
    const pool = createPool(database, () => {});
    const config = configSchema.parse({
      database,
      artifacts: { directory },
      identity: {
        mode: 'local-default',
        localOrigin: 'http://127.0.0.1:4310',
        cookieName: 'test_' + schema
      },
      runtime: { tenantId: newEntityId() },
      secrets: { masterKey: randomBytes(32).toString('base64') },
      logging: { level: 'silent' }
    });
    let app: Awaited<ReturnType<typeof buildApp>>['app'] | undefined;
    try {
      await migrate(pool, resolve('migrations'), schema, { throughVersion: '0253' });
      // The pre-0254 catalog lacks columns written by the current catalog service.
      const login = await seedLocalDefault(pool);
      const headers = {
        host: '127.0.0.1:4310',
        cookie: config.identity.cookieName + '=' + login.token
      };
      const request = async (method: 'GET' | 'POST', url: string, payload?: unknown) => {
        const response = await app!.inject({
          method,
          url,
          headers,
          ...(payload === undefined ? {} : { payload: payload as object })
        });
        expect(response.statusCode, url + ': ' + response.body).toBeLessThan(300);
        return response.json();
      };
      const owner = (
        await pool.query(
          'SELECT a.owner_user_id,u.tenant_id FROM identity_accounts a JOIN identity_users u ON u.id=a.owner_user_id WHERE a.id=$1',
          [login.authentication.accountId]
        )
      ).rows[0];
      const actor = {
        tenantId: owner.tenant_id as string,
        userId: owner.owner_user_id as string,
        admin: false,
        accountAuthentication: login.authentication
      };
      const credentials = new ProviderCredentialResolver(
        new SecretsBox({ masterKey: config.secrets!.masterKey! })
      );
      const providerId = newEntityId();
      const baseUrl = 'http://127.0.0.1:1/v1';
      const credentialRef = credentials.seal('isolated-secret', {
        id: providerId,
        tenantId: actor.tenantId,
        baseUrl
      });
      await pool.query(
        `INSERT INTO model_providers(id,tenant_id,owner_user_id,provider_key,name,base_url,credential_ref,status,created_at,updated_at)
         VALUES($1,$2,$3,'defaults-test','Isolated',$4,$5,'active',now(),now())`,
        [providerId, actor.tenantId, actor.userId, baseUrl, credentialRef]
      );
      // This schema predates model name localization and immutable source revisions.
      const createModel = async (name: string) => {
        const id = newEntityId();
        await pool.query(
          `INSERT INTO models(id,tenant_id,owner_user_id,provider_id,model_id,upstream_model_id,display_name,status,created_at,updated_at)
           VALUES($1,$2,$3,$4,$5,$5,$5,'enabled',now(),now())`,
          [id, actor.tenantId, actor.userId, providerId, name]
        );
        await pool.query(
          `INSERT INTO model_routes(id,tenant_id,model_catalog_id,provider_id,upstream_model_id,route_kind,created_at,updated_at)
           VALUES($1,$2,$3,$4,$5,'catalog_default',now(),now())`,
          [newEntityId(), actor.tenantId, id, providerId, name]
        );
        return { id };
      };
      const first = await createModel('default-first'),
        second = await createModel('default-second');
      await pool.query(
        "INSERT INTO model_preferences(tenant_id,user_id,model_scope,default_model_id,updated_at) VALUES($1,$2,'personal',$3,now())",
        [actor.tenantId, actor.userId, first.id]
      );
      const historical = new MatterService({
        store: PgMatterStore.forPool(pool),
        ids: () => newEntityId(),
        now: () => new Date(),
        workspaceId: config.runtime.workspaceId
      });
      const record = await historical.create(actor, {
        kind: '',
        title: 'Historical record',
        description: 'Preserved original',
        businessObjectRefs: [],
        policyRefs: [],
        closurePolicyRef: '',
        state: 'active'
      });
      const linkedSession = newEntityId(),
        membershipId = newEntityId(),
        bindingId = newEntityId();
      await pool.query(
        "INSERT INTO sessions(id,tenant_id,workspace_id,owner_id,title) VALUES($1,$2,$3,$4,'Historic context')",
        [linkedSession, actor.tenantId, config.runtime.workspaceId, actor.userId]
      );
      await pool.query(
        "INSERT INTO session_memberships(id,session_id,tenant_id,principal_type,principal_id,role,status) VALUES($1,$2,$3,'human',$4,'owner','active')",
        [membershipId, linkedSession, actor.tenantId, actor.userId]
      );
      await pool.query(
        "INSERT INTO session_matter_bindings(id,tenant_id,session_id,matter_id,state,created_by_type,created_by_id,created_at) VALUES($1,$2,$3,$4,'active','human',$5,now())",
        [bindingId, actor.tenantId, linkedSession, record.id, actor.userId]
      );
      const refsBefore = (
        await pool.query('SELECT to_jsonb(b) AS row FROM session_matter_bindings b WHERE id=$1', [
          bindingId
        ])
      ).rows[0].row;
      const before = (
        await pool.query('SELECT to_jsonb(m) AS row FROM matters m WHERE id=$1', [record.id])
      ).rows[0].row;
      await migrateTestSchema(pool, schema);
      app = (await buildApp(config)).app;
      const migrated = await request('GET', '/api/self/v1/models/default');
      expect(migrated).toMatchObject({
        defaultModelId: first.id,
        effectiveModelId: first.id,
        available: true
      });
      expect(
        (
          await pool.query('SELECT default_model_id FROM model_preferences WHERE user_id=$1', [
            actor.userId
          ])
        ).rows[0].default_model_id
      ).toBe(first.id);
      await request('POST', '/api/self/v1/models/default', { defaultModelId: second.id });
      const store = new SqlModelCatalogStore(postgresEngine(pool, { detached: true }), {
        preferences: { owner: 'account' }
      });
      expect(
        await resolveDefaultModelIdentifier(store, new TenantScopeModelAccessPolicy(store), actor)
      ).toBe(second.id);
      // Admission is exercised without dispatching any real model requests.
      const draft = await request('POST', '/api/v1/session-drafts', {});
      const input = await request('POST', '/api/v1/session-inputs', {
        submissionToken: draft.submissionToken,
        kind: 'advance',
        text: 'Check authoritative default'
      });
      const binding = (
        await pool.query(
          'SELECT binding FROM agent_runs WHERE session_id=$1 ORDER BY created_at LIMIT 1',
          [input.sessionId]
        )
      ).rows[0]?.binding;
      expect(binding?.model?.modelCatalogId).toBe(second.id);
      expect((await request('GET', '/api/self/v1/matter?matterId=' + record.id)).title).toBe(
        'Historical record'
      );
      for (const url of [
        '/api/self/v1/matters',
        '/api/self/v1/matters/capture',
        '/api/self/v1/matter/collaboration',
        '/api/self/v1/matter/update',
        '/api/self/v1/matter/complete',
        '/api/self/v1/matter-workspace/update',
        '/api/self/v1/matter-memory/update',
        '/api/self/v1/matter-members',
        '/api/self/v1/matter-members/remove',
        '/api/self/v1/collaboration-matter-bindings',
        '/api/self/v1/collaboration-matter-bindings/remove',
        '/api/self/v1/matter-facts',
        '/api/self/v1/matter-facts/evidence'
      ]) {
        const refused = await app.inject({
          method: 'POST',
          url,
          headers,
          payload: { matterId: record.id, title: 'wrong' }
        });
        expect(refused.statusCode, url).toBe(410);
        expect(refused.json().error.code, url).toBe('matter_retired');
      }
      await expect(
        pool.query('UPDATE matters SET title=$1 WHERE id=$2', ['wrong', record.id])
      ).rejects.toMatchObject({ code: '55000' });
      expect(
        (await pool.query('SELECT to_jsonb(m) AS row FROM matters m WHERE id=$1', [record.id]))
          .rows[0].row
      ).toEqual(before);
      expect(
        (await app.inject({ url: '/api/self/v1/collaboration-defaults', headers })).statusCode
      ).toBe(404);
      expect(
        (
          await pool.query('SELECT to_jsonb(b) AS row FROM session_matter_bindings b WHERE id=$1', [
            bindingId
          ])
        ).rows[0].row
      ).toEqual(refsBefore);
      expect(
        (
          await request(
            'GET',
            '/api/self/v1/collaboration-matter-context?collaborationId=' + linkedSession
          )
        ).matters[0].binding.bindingId
      ).toBe(bindingId);
      expect(
        (
          await app.inject({
            method: 'POST',
            url: '/api/self/v1/matter-goal-bindings/remove',
            headers,
            payload: { bindingId: newEntityId() }
          })
        ).statusCode
      ).toBe(410);
      await request('POST', '/api/self/v1/models/default', { defaultModelId: 'auto' });
      expect((await request('GET', '/api/self/v1/models/default')).defaultModelId).toBe('auto');
    } finally {
      await app?.close();
      try {
        await dropTestSchema(pool, schema);
      } finally {
        await pool.end();
        rmSync(directory, { recursive: true, force: true });
      }
    }
  }, 90000);
});
