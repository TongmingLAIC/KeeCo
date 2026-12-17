import type { Pool } from 'pg';
import { existsSync } from 'node:fs';
import { expect, it } from 'vitest';
import { newEntityId } from '@keeco/ids';
import {
  allowedEnterpriseResources,
  enterpriseResourceKey,
  matchedEnterpriseResourceGrants,
  ownedResourceInstallations
} from '@keeco/identity';
import { generateMasterKey } from '@keeco/secrets';
import { pgTransaction } from '@keeco/storage';
import { accountCookie, accountWorld, managementCookie } from './helpers/account-world.js';
import { testDatabaseConfigPath } from './helpers/bounded-test-database.js';

async function installedMcp(pool: Pool, tenantId: string, memberId: string) {
  const installationId = newEntityId(),
    packageId = newEntityId(),
    componentId = 'search',
    bindingId = newEntityId(),
    approvalId = newEntityId(),
    acquisitionKey = newEntityId();
  const packageKey = 'fixture-search',
    digest = 'sha256:' + 'a'.repeat(64);
  await pool.query(
    `INSERT INTO plugin_packages(id,tenant_id,source_namespace,package_key,version,digest,kind)
    VALUES ($1,$2,'bundle',$3,'1.0.0',$4,'plugin')`,
    [packageId, tenantId, packageKey, digest]
  );
  await pool.query(
    `INSERT INTO plugin_installations(id,tenant_id,package_id,scope_kind,desired_state,observed_state,idempotency_key)
    VALUES ($1,$2,$3,'tenant','enabled','active',$1)`,
    [installationId, tenantId, packageId]
  );
  const component = { id: componentId, kind: 'mcp-server' };
  await pool.query('INSERT INTO plugin_standard_revisions(id,tenant_id,record) VALUES ($1,$2,$3)', [
    packageId,
    tenantId,
    {
      packageId,
      tenantId,
      packageKey,
      digest,
      owner: { kind: 'team', id: tenantId },
      components: [component]
    }
  ]);
  await pool.query('INSERT INTO plugin_standard_controls(id,tenant_id,record) VALUES ($1,$2,$3)', [
    installationId,
    tenantId,
    {
      installationId,
      tenantId,
      phase: 'idle',
      acquisitions: [
        { componentId, packageId, controlVersion: 1, key: acquisitionKey, resourceId: bindingId }
      ]
    }
  ]);
  const actor = { tenantId, workspaceId: tenantId, subjectId: memberId, subjectKind: 'user' };
  const now = new Date().toISOString();
  const common = { tenantId, createdAt: now, updatedAt: now, tools: ['query'] };
  await pool.query(
    'INSERT INTO mcp_installed_tenants (tenant_id) VALUES ($1) ON CONFLICT DO NOTHING',
    [tenantId]
  );
  await pool.query('INSERT INTO mcp_installed_approvals(id,tenant_id,facts) VALUES($1,$2,$3)', [
    approvalId,
    tenantId,
    {
      ...common,
      id: approvalId,
      principal: actor,
      revision: 1,
      installationId,
      componentId,
      packageDigest: digest,
      configDigest: digest,
      artifactId: newEntityId(),
      artifactDigest: digest,
      artifactBytes: 12,
      url: 'https://private.example.test',
      addresses: [],
      allowPrivateNetwork: false,
      profile: 'auto',
      sealedHeaders: 'fixture-sealed',
      status: 'approved'
    }
  ]);
  await pool.query(
    "INSERT INTO mcp_installed_bindings(id,tenant_id,state,facts) VALUES($1,$2,'ready',$3)",
    [
      bindingId,
      tenantId,
      {
        ...common,
        id: bindingId,
        acquisitionKey,
        fingerprint: digest,
        context: {
          actor,
          installationId,
          acquisitionKey,
          component,
          packageId,
          revisionDigest: digest,
          controlVersion: 1
        },
        ownerId: newEntityId(),
        ownerLeaseUntil: null,
        packageKey,
        approvalId,
        approvalRevision: 1,
        state: 'ready',
        failure: null
      }
    ]
  );
  return { installationId, componentId, packageId, bindingId, approvalId };
}

it.skipIf(!existsSync(testDatabaseConfigPath))(
  'grants only live enterprise resources to a tenant, team or exact linked account',
  async () => {
    const cleanup: (() => Promise<unknown>)[] = [];
    try {
      const { app, pool } = await accountWorld(cleanup, 'resource_grants', {
        secrets: { masterKey: generateMasterKey() }
      });
      const password = 'resource-grants-password';
      const registration = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/register',
        payload: { email: 'resources@example.test', password }
      });
      const cookie = accountCookie(registration);
      const accountId = registration.json().accountId;
      const enterprise = await app.inject({
        method: 'POST',
        url: '/api/v1/team-spaces',
        headers: { cookie },
        payload: { name: 'Enterprise' }
      });
      expect(enterprise.statusCode, enterprise.body).toBe(201);
      const tenantId = enterprise.json().id;
      const memberId = (
        await pool.query(
          'SELECT user_id FROM identity_account_memberships WHERE account_id=$1 AND tenant_id=$2',
          [accountId, tenantId]
        )
      ).rows[0].user_id;
      const headers = {
        cookie: await managementCookie(app, cookie, password, tenantId),
        'x-keeco-credential-audience': 'management',
        origin: 'http://localhost'
      };
      const path = '/api/v1/enterprise-resource-grants';
      const url = path + '?tenantId=' + tenantId;
      const read = async () => {
        const response = await app.inject({ url, headers });
        expect(response.statusCode, response.body).toBe(200);
        return response.json();
      };
      const write = async (body: object, expected = 200, action = '') => {
        const response = await app.inject({
          method: 'POST',
          url: path + action + '?tenantId=' + tenantId,
          headers,
          payload: { tenantId, ...body }
        });
        expect(response.statusCode, response.body).toBe(expected);
      };
      expect((await app.inject({ url, headers: { cookie } })).statusCode).toBe(403);
      expect(
        (await app.inject({ url: path + '?tenantId=' + newEntityId(), headers })).statusCode
      ).toBe(403);
      const web = { kind: 'Plugin', id: 'websearch' } as const;
      const refs = [
        web,
        { kind: 'Plugin', id: 'knowledge' },
        { kind: 'Skill', id: 'websearch' }
      ] as const;
      const allowed = () => allowedEnterpriseResources(pool, accountId, tenantId, refs);
      const catalog = await read();
      expect(catalog.resources).toContainEqual(expect.objectContaining(web));
      expect(catalog.resources).toContainEqual(
        expect.objectContaining({ kind: 'Plugin', id: 'meeting' })
      );
      expect(catalog.resources).not.toContainEqual(expect.objectContaining({ id: 'interactions' }));
      expect(catalog.grants).toEqual([]);
      expect(await allowed()).toEqual(new Set());
      const all = { kind: web.kind, resourceId: web.id, scope: 'tenant', subjectId: tenantId };
      await write({ ...all, tenantId: newEntityId() }, 400);
      await write({ ...all, kind: 'Model' }, 400);
      await write({ ...all, subjectId: newEntityId() }, 409);
      await write({ ...all, resourceId: 'web.search' }, 409);
      await write({ ...all, resourceId: 'nonexistent-plugin' }, 409);
      await write({ ...all, resourceId: 'interactions' }, 409);
      await write({ ...all, resourceId: '*' }, 409);
      await write({ ...all, resourceIds: [web.id, 'forged'] }, 400);
      await write({ ...all, scope: 'user', subjectId: accountId }, 409);
      await write({ ...all, scope: 'team', subjectId: newEntityId() }, 409);
      await write(all);
      await write(all);
      const { grants } = await read();
      expect(grants).toHaveLength(1);
      const key = enterpriseResourceKey(web);
      expect(await allowed()).toEqual(new Set([key]));
      expect(await allowedEnterpriseResources(pool, memberId, tenantId, refs)).toEqual(new Set());
      expect(
        await pgTransaction(pool, (db) =>
          matchedEnterpriseResourceGrants(db, accountId, tenantId, refs)
        )
      ).toEqual(new Map([[key, grants[0].id]]));
      await write({ id: grants[0].id }, 200, '/revoke');
      expect(await allowed()).toEqual(new Set());

      const createdSkill = await app.inject({
        method: 'POST',
        url: '/api/v1/skill?enterpriseId=' + tenantId,
        headers,
        payload: { name: 'Enterprise skill', instruction: 'Review the text.' }
      });
      expect(createdSkill.statusCode, createdSkill.body).toBe(201);
      const skill = { kind: 'Skill', id: createdSkill.json().id } as const;
      expect((await read()).resources).toContainEqual(expect.objectContaining(skill));
      const skillAccess = () => allowedEnterpriseResources(pool, accountId, tenantId, [skill]);
      await write({ ...all, kind: skill.kind, resourceId: skill.id, binding: skill.id });
      expect(await skillAccess()).toEqual(new Set([enterpriseResourceKey(skill)]));
      await pool.query("UPDATE skills SET status='archived' WHERE id=$1", [skill.id]);
      expect(await skillAccess()).toEqual(new Set());

      const teamId = newEntityId();
      await pool.query("INSERT INTO teams(id,tenant_id,name) VALUES ($1,$2,'Engineering')", [
        teamId,
        tenantId
      ]);
      await write({ ...all, scope: 'team', subjectId: teamId });
      expect(await allowed()).toEqual(new Set());
      await pool.query('INSERT INTO team_members(team_id,user_id) VALUES ($1,$2)', [
        teamId,
        memberId
      ]);
      expect(await allowed()).toEqual(new Set([key]));
      await pool.query('DELETE FROM team_members WHERE team_id=$1', [teamId]);
      expect(await allowed()).toEqual(new Set());

      const { installationId, componentId, packageId, bindingId, approvalId } = await installedMcp(
        pool,
        tenantId,
        memberId
      );
      const plugin = { kind: 'Plugin', id: installationId } as const;
      const mcp = { kind: 'Mcp', id: installationId + '/' + componentId } as const;
      const installed = [plugin, mcp];
      const instances = await read();
      expect(instances.resources).toContainEqual(
        expect.objectContaining({ ...plugin, binding: packageId })
      );
      expect(instances.resources).toContainEqual(
        expect.objectContaining({ ...mcp, binding: approvalId + ':1' })
      );
      expect(JSON.stringify(instances)).not.toMatch(/fixture-sealed|private.example.test/);
      const mcpCommand = { ...all, kind: mcp.kind, resourceId: mcp.id, binding: approvalId + ':1' };
      await write({ ...all, resourceId: installationId }, 409);
      await write({ ...mcpCommand, binding: approvalId + ':2' }, 409);
      await write(mcpCommand);
      const access = () => allowedEnterpriseResources(pool, accountId, tenantId, installed);
      const owned = () => ownedResourceInstallations(pool, accountId, tenantId, installed);
      expect(await access()).toEqual(new Set([enterpriseResourceKey(mcp)]));
      expect(await owned()).toEqual(new Set());
      await pool.query(
        "UPDATE mcp_installed_approvals SET facts=jsonb_set(facts,'{revision}','2') WHERE id=$1",
        [approvalId]
      );
      await pool.query(
        "UPDATE mcp_installed_bindings SET facts=jsonb_set(facts,'{approvalRevision}','2') WHERE id=$1",
        [bindingId]
      );
      expect(await access()).toEqual(new Set());
      await write(mcpCommand, 409);
      await write({ ...mcpCommand, binding: approvalId + ':2' });
      expect(await access()).toEqual(new Set([enterpriseResourceKey(mcp)]));
      await pool.query(
        "UPDATE plugin_installations SET scope_kind='user',scope_id=$2 WHERE id=$1",
        [installationId, memberId]
      );
      expect(await access()).toEqual(new Set());
      expect(await owned()).toEqual(new Set(installed.map(enterpriseResourceKey)));
      expect((await read()).resources).not.toContainEqual(expect.objectContaining(plugin));
      await write({ ...all, resourceId: installationId, binding: packageId }, 409);
      const individual = { ...all, scope: 'user', subjectId: memberId };
      await write(individual);
      expect(await allowed()).toEqual(new Set([key]));
      await pool.query(
        'UPDATE identity_account_memberships SET linked_at=clock_timestamp() WHERE user_id=$1',
        [memberId]
      );
      expect(await allowed()).toEqual(new Set());
      expect(await owned()).toEqual(new Set());
      await write(individual);
      expect(await allowed()).toEqual(new Set([key]));
      await pool.query(
        "UPDATE identity_account_memberships SET status='left',left_at=now() WHERE user_id=$1",
        [memberId]
      );
      expect(await allowed()).toEqual(new Set());
      expect((await app.inject({ url, headers })).statusCode).toBe(403);
    } finally {
      for (const close of cleanup.reverse()) await close();
    }
  },
  60000
);
