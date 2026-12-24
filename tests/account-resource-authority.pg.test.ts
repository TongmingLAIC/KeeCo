import { consoleFixture } from './helpers/console-plugins.js';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { expect, it } from 'vitest';
import { loadConfig, configSchema } from '@keeco/config';
import { createPool, postgresEngine } from '@keeco/storage';
import { newEntityId } from '@keeco/ids';
import { pgProjects, pgSessionStore } from '@keeco/session';
import { readResourceIdentity } from '@keeco/identity';
import { SqlAutomationStore } from '@keeco/automation';
import {
  TenantScopeModelAccessPolicy,
  resolveAuthorizedModelById,
  SqlModelCatalogStore
} from '@keeco/model-gateway';
import { buildApp } from '../apps/api/src/app.js';
import {
  boundedTestDatabase,
  dropTestSchema,
  migrateTestSchema
} from './helpers/bounded-test-database.js';
import { managementCookie } from './helpers/account-world.js';

it.skipIf(!existsSync('.local/test-database.yaml'))(
  'one account discovers and opens resources without context switching; membership restrictions affect only their resources',
  async () => {
    const loaded = await loadConfig('.local/test-database.yaml');
    if (!loaded.database) throw new Error('Dedicated TEST database required');
    const schema = 'resource_authority_' + randomBytes(8).toString('hex');
    const directory = mkdtempSync(resolve(tmpdir(), 'keeco-resource-authority-'));
    const database = boundedTestDatabase(loaded.database, schema);
    const pool = createPool(database, () => {});
    let api: Awaited<ReturnType<typeof buildApp>> | undefined;
    try {
      await migrateTestSchema(pool, schema);
      api = await buildApp(
        configSchema.parse({
          consolePlugins: (await consoleFixture(directory)).config,
          database,
          artifacts: { directory },
          identity: { cookieName: 'keeco_' + schema },
          secrets: { masterKey: randomBytes(32).toString('base64') },
          logging: { level: 'silent' }
        })
      );
      const app = api.app;
      const register = async (email: string) => {
        const response = await app.inject({
          method: 'POST',
          url: '/api/v1/auth/register',
          payload: { email, password: 'Resource-authority-test-123' }
        });
        expect(response.statusCode, response.body).toBe(201);
        const raw = response.headers['set-cookie'];
        const headers = { cookie: (Array.isArray(raw) ? raw[0]! : String(raw)).split(';')[0]! };
        const me = (await app.inject({ url: '/api/v1/me', headers })).json();
        const user = (
          await pool.query<{ id: string; tenant_id: string }>(
            'SELECT id,tenant_id FROM identity_users WHERE email=$1',
            [email]
          )
        ).rows[0]!;
        return { headers, me, actor: { userId: user.id, tenantId: user.tenant_id } };
      };
      const person = await register('resource-person@example.test');
      const peer = await register('resource-peer@example.test');
      const team = (
        await app.inject({
          method: 'POST',
          url: '/api/v1/team-spaces',
          headers: person.headers,
          payload: { name: 'Resources' }
        })
      ).json();
      const invitation = (
        await app.inject({
          method: 'POST',
          url: `/api/v1/team-spaces/${team.id}/invitations`,
          headers: person.headers,
          payload: {}
        })
      ).json();
      expect(
        (
          await app.inject({
            method: 'POST',
            url: '/api/v1/team-spaces/invitations/accept',
            headers: peer.headers,
            payload: { token: invitation.token }
          })
        ).statusCode
      ).toBe(200);
      const member = { tenantId: team.id as string, userId: team.contextId as string };
      const sessions = pgSessionStore(pool);
      const projects = pgProjects(pool);
      const project = await projects.create(member, {
        name: 'Historical project',
        description: '',
        commandKey: 'existing-project'
      });
      const sessionId = newEntityId();
      await sessions.createSession({
        sessionId,
        tenantId: member.tenantId,
        workspaceId: 'default',
        ownerType: 'human',
        ownerId: member.userId,
        title: 'Historical conversation',
        now: new Date()
      });
      const baseId = newEntityId();
      await pool.query(
        "INSERT INTO knowledge_bases(id,tenant_id,owner_user_id,name,visibility) VALUES ($1,$2,$3,'Owned knowledge','private')",
        [baseId, member.tenantId, member.userId]
      );
      const automationStore = new SqlAutomationStore(postgresEngine(pool));
      const automation = await automationStore.write(member, {
        name: 'Owned automation',
        prompt: 'Review notes',
        agentId: newEntityId(),
        enabled: false,
        schedule: { kind: 'daily', time: '09:00', timezone: 'Asia/Shanghai' }
      });
      const knowledge = await app.inject({
        method: 'POST',
        url: '/api/self/v1/knowledge/query',
        headers: person.headers
      });
      expect(knowledge.statusCode, knowledge.body).toBe(200);
      expect(knowledge.json().data).toEqual(
        expect.arrayContaining([expect.objectContaining({ id: baseId })])
      );
      expect(
        (
          await app.inject({
            method: 'POST',
            url: `/api/v1/knowledge/get?id=${baseId}`,
            headers: person.headers
          })
        ).statusCode
      ).toBe(200);
      expect(
        (
          await app.inject({
            method: 'POST',
            url: `/api/v1/knowledge/get?id=${baseId}`,
            headers: peer.headers
          })
        ).statusCode
      ).toBe(403);
      const automations = await app.inject({
        url: '/api/v1/automation-tasks',
        headers: person.headers
      });
      expect(automations.statusCode, automations.body).toBe(200);
      expect(automations.json().data).toEqual(
        expect.arrayContaining([expect.objectContaining({ id: automation.id })])
      );
      expect(
        (
          await app.inject({
            url: `/api/v1/automation-tasks/detail?id=${automation.id}`,
            headers: person.headers
          })
        ).statusCode
      ).toBe(200);
      expect(
        (
          await app.inject({
            url: `/api/v1/automation-tasks/detail?id=${automation.id}`,
            headers: peer.headers
          })
        ).statusCode
      ).not.toBe(200);
      const personalSessionId = newEntityId();
      await sessions.createSession({
        sessionId: personalSessionId,
        tenantId: person.actor.tenantId,
        workspaceId: 'default',
        ownerType: 'human',
        ownerId: person.actor.userId,
        title: 'Personal conversation',
        now: new Date()
      });
      const catalogTarget = `resourceTenantId=${encodeURIComponent(team.id)}`;
      const managementHeaders = {
        'x-keeco-credential-audience': 'management',
        cookie: await managementCookie(
          app,
          person.headers.cookie,
          'Resource-authority-test-123',
          team.id as string
        )
      };
      const provider = await app.inject({
        method: 'POST',
        url: `/api/v1/model-providers?${catalogTarget}`,
        headers: managementHeaders,
        payload: {
          providerKey: 'company',
          name: 'Company',
          baseUrl: 'https://example.invalid/v1',
          apiKey: 'test-only-no-network'
        }
      });
      expect(provider.statusCode, provider.body).toBe(201);
      const model = await app.inject({
        method: 'POST',
        url: `/api/v1/models?${catalogTarget}`,
        headers: managementHeaders,
        payload: {
          providerId: provider.json().data.id,
          modelId: 'shared-model',
          upstreamModelId: 'shared-model',
          name: 'Shared model'
        }
      });
      expect(model.statusCode, model.body).toBe(201);
      const modelId = model.json().data.id as string;
      expect(
        (await app.inject({ url: '/api/v1/models/available', headers: person.headers })).json().data
      ).toEqual([]);
      const grant = await app.inject({
        method: 'POST',
        url: `/api/v1/model-grants?${catalogTarget}`,
        headers: managementHeaders,
        payload: { modelCatalogId: modelId, scope: 'user', subjectId: member.userId }
      });
      expect(grant.statusCode, grant.body).toBe(201);
      const catalog = new SqlModelCatalogStore(postgresEngine(pool, { detached: true }), {
        preferences: { owner: 'account' }
      });
      const policy = new TenantScopeModelAccessPolicy(catalog, async (principal) => {
        const identity = await readResourceIdentity(pool, {
          user: { id: principal.userId, tenantId: principal.tenantId }
        });
        return identity?.members.map((m) => ({ tenantId: m.tenant_id, userId: m.id })) ?? [];
      });
      const assertPerson = async (memberOfTeam: boolean) => {
        const current = (await app.inject({ url: '/api/v1/me', headers: person.headers })).json();
        const memberships = current.principal.memberships as { tenantId: string }[];
        expect(memberships.some((membership) => membership.tenantId === team.id)).toBe(
          memberOfTeam
        );
        expect({
          ...current,
          principal: {
            ...current.principal,
            memberships: memberships.filter((membership) => membership.tenantId !== team.id)
          }
        }).toEqual(person.me);
        expect(
          (
            await app.inject({
              url: `/api/v1/sessions/${personalSessionId}`,
              headers: person.headers
            })
          ).statusCode
        ).toBe(200);
        expect(
          (await app.inject({ url: '/api/v1/memory/scopes', headers: person.headers })).json()
            .scopes
        ).toEqual(
          expect.arrayContaining([expect.objectContaining({ kind: 'personal', writable: true })])
        );
      };
      await assertPerson(true);
      const list = await app.inject({ url: '/api/v1/sessions?limit=1', headers: person.headers });
      expect(list.statusCode, list.body).toBe(200);
      const next = await app.inject({
        url: '/api/v1/sessions?limit=1&cursor=' + encodeURIComponent(list.json().nextCursor),
        headers: person.headers
      });
      expect(
        new Set([...list.json().sessions, ...next.json().sessions].map((s: { id: string }) => s.id))
      ).toEqual(new Set([sessionId, personalSessionId]));
      expect(
        (await app.inject({ url: `/api/v1/sessions/${sessionId}`, headers: person.headers }))
          .statusCode
      ).toBe(200);
      expect(
        (await app.inject({ url: '/api/v1/projects', headers: person.headers })).json().projects
      ).toEqual(expect.arrayContaining([expect.objectContaining({ id: project.id })]));
      expect(
        (await app.inject({ url: `/api/v1/projects/${project.id}`, headers: person.headers }))
          .statusCode
      ).toBe(200);
      // Membership alone is not Session/Project membership or ownership.
      expect(
        (await app.inject({ url: `/api/v1/sessions/${sessionId}`, headers: peer.headers }))
          .statusCode
      ).not.toBe(200);
      expect(
        (await app.inject({ url: `/api/v1/projects/${project.id}`, headers: peer.headers }))
          .statusCode
      ).not.toBe(200);
      expect(
        (await app.inject({ url: '/api/v1/models/available', headers: person.headers })).json().data
      ).toEqual(expect.arrayContaining([expect.objectContaining({ id: modelId })]));
      expect(
        (await resolveAuthorizedModelById(catalog, policy, person.actor, modelId)).provider.tenantId
      ).toBe(team.id);
      expect(
        (await resolveAuthorizedModelById(catalog, policy, person.actor, modelId)).resourcePrincipal
      ).toEqual(member);
      // Tenant-level system_admin must not become global-memory authority.
      await pool.query(
        "INSERT INTO identity_user_roles(user_id,role_id) SELECT $1,id FROM identity_roles WHERE code='system_admin' ON CONFLICT DO NOTHING",
        [member.userId]
      );
      expect(
        (await app.inject({ url: '/api/v1/memory/scopes', headers: person.headers }))
          .json()
          .scopes.find((s: { kind: string }) => s.kind === 'global').writable
      ).toBe(false);
      expect(
        (
          await app.inject({
            url: '/api/v1/models/available',
            headers: { ...person.headers, 'x-keeco-context': member.userId }
          })
        ).statusCode
      ).toBe(403);
      for (const [restriction, membershipVisible] of [
        ['UPDATE identity_tenants SET sso_required=true WHERE id=$1', true],
        ["UPDATE identity_tenants SET sso_required=false,status='suspended' WHERE id=$1", false]
      ] as const) {
        await pool.query(restriction, [team.id]);
        await assertPerson(membershipVisible);
        expect(
          (
            await app.inject({
              method: 'POST',
              url: `/api/v1/knowledge/get?id=${baseId}`,
              headers: person.headers
            })
          ).statusCode
        ).toBe(403);
        expect(
          (
            await app.inject({
              url: `/api/v1/automation-tasks/detail?id=${automation.id}`,
              headers: person.headers
            })
          ).statusCode
        ).toBe(403);
        // The resident Kee agent keeps the person's own tasks; the team's stay hidden.
        expect(
          (await app.inject({ url: '/api/v1/automation-tasks', headers: person.headers }))
            .json()
            .data.map((row: { id: string }) => row.id)
        ).not.toContain(automation.id);

        expect(
          (await app.inject({ url: '/api/v1/models/available', headers: person.headers })).json()
            .data
        ).toEqual([]);
        expect(
          (await app.inject({ url: `/api/v1/sessions/${sessionId}`, headers: person.headers }))
            .statusCode
        ).toBe(403);
        await expect(
          resolveAuthorizedModelById(catalog, policy, person.actor, modelId)
        ).rejects.toBeDefined();
      }
      await pool.query(
        "UPDATE identity_tenants SET status='active',sso_required=false WHERE id=$1",
        [team.id]
      );
      await pool.query(
        "UPDATE identity_account_memberships SET status='left',left_at=now() WHERE user_id=$1",
        [member.userId]
      );
      await assertPerson(false);
      expect(
        (await app.inject({ url: '/api/v1/projects', headers: person.headers })).json().projects
      ).toEqual([]);
      await expect(
        resolveAuthorizedModelById(catalog, policy, person.actor, modelId)
      ).rejects.toBeDefined();
    } finally {
      await api?.app.close();
      await dropTestSchema(pool, schema);
      await pool.end();
      rmSync(directory, { recursive: true, force: true });
    }
  },
  // This scenario migrates a private schema and boots the complete API before exercising each membership state.
  60_000
);
