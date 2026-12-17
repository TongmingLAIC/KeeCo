import { existsSync } from 'node:fs';
import { newEntityId } from '@keeco/ids';
import { allowedEnterpriseResources, enterpriseResourceKey } from '@keeco/identity';
import { expect, it } from 'vitest';
import { cloudCredentialWorld } from './helpers/cloud-credentials.js';

it.skipIf(!existsSync(process.env.KEECO_TEST_DATABASE_CONFIG ?? '.local/test-database.yaml'))(
  'uses enterprise management authority for workflow and agent publication',
  async () => {
    const world = await cloudCredentialWorld();
    try {
      const tenantId = newEntityId();
      await world.pool.query(
        "INSERT INTO identity_tenants(id,name,kind,status) VALUES($1,'Enterprise','organization','active')",
        [tenantId]
      );
      const memberLogin = async (role: 'tenant_admin' | 'member') => {
        const id = newEntityId();
        const payload = { email: role + '@example.test', password: 'workflow-test-password' };
        const registered = await world.app.inject({
          method: 'POST',
          url: '/api/v1/auth/register',
          payload
        });
        expect(registered.statusCode, registered.body).toBe(201);
        await world.pool.query(
          "INSERT INTO identity_users(id,tenant_id,email,display_name,status,roles,password_hash,created_at,updated_at) VALUES($1,$2,$3,$4,'active',$5,'!',now(),now())",
          [id, tenantId, payload.email, role, JSON.stringify([role])]
        );
        await world.pool.query(
          'INSERT INTO identity_user_roles(user_id,role_id) SELECT $1,id FROM identity_roles WHERE code=$2 AND NOT deleted',
          [id, role]
        );
        await world.pool.query(
          'INSERT INTO identity_account_memberships(user_id,account_id,tenant_id) VALUES($1,$2,$3)',
          [id, registered.json().accountId, tenantId]
        );
        const login = await world.app.inject({
          method: 'POST',
          url: '/api/v1/auth/login',
          payload
        });
        expect(login.statusCode).toBe(200);
        return {
          id,
          accountId: registered.json().accountId as string,
          cookie: world.cookieOf(login)
        };
      };
      const admin = await memberLogin('tenant_admin');
      const member = await memberLogin('member');
      const origin = 'http://localhost';
      await world.installConsole(tenantId);
      const activation = await world.app.inject({
        method: 'POST',
        url: '/api/v1/auth/management-session',
        headers: { cookie: admin.cookie, origin },
        payload: { tenantId }
      });
      expect(activation.statusCode, activation.body).toBe(200);
      const headers = {
        cookie: [admin.cookie, world.cookieOf(activation, true)].join('; '),
        origin,
        'x-keeco-credential-audience': 'management'
      };
      const base = '/api/v1/workflows';
      const target = 'enterpriseId=' + tenantId;
      const created = await world.app.inject({
        method: 'POST',
        url: base + '?' + target,
        headers,
        payload: {
          name: 'Enterprise draft',
          spec: {
            apiVersion: 'workflow.tlaic.io/v1alpha1',
            kind: 'Workflow',
            metadata: { key: 'enterprise-draft', name: 'Enterprise draft' },
            graph: { nodes: [{ id: 'extract', kind: 'tool', name: 'Extract' }], controlEdges: [] },
            triggerContract: {
              triggers: [{ id: 'manual', kind: 'manual' }]
            }
          }
        }
      });
      expect(created.statusCode, created.body).toBe(201);
      const workflowId = created.json().id;
      const query = '?workflowId=' + workflowId;
      const resourceUrl = '/api/v1/enterprise-resource-grants?tenantId=' + tenantId;
      const workflow = { kind: 'Workflow', id: workflowId } as const;
      const resources = async () =>
        (await world.app.inject({ url: resourceUrl, headers })).json().resources;
      const workflowAccess = () =>
        allowedEnterpriseResources(world.pool, member.accountId, tenantId, [workflow]);
      expect(await resources()).not.toContainEqual(expect.objectContaining(workflow));
      const readDraft = () =>
        world.app.inject({ url: base + '/draft' + query + '&' + target, headers });
      expect(
        (
          await world.pool.query('SELECT tenant_id,created_by FROM workflows WHERE id=$1', [
            workflowId
          ])
        ).rows
      ).toEqual([{ tenant_id: tenantId, created_by: admin.id }]);
      const draft = await readDraft();
      expect(draft.statusCode).toBe(200);
      const { spec, version } = draft.json();
      const use = { cookie: member.cookie, origin };
      for (const request of [
        { method: 'GET', url: base + '/draft' + query },
        { method: 'GET', url: base + '/releases' + query },
        { method: 'POST', url: base + '/candidates' + query },
        { method: 'POST', url: base + '/releases/revocations' + query },
        {
          method: 'POST',
          url: base + '/draft/save' + query,
          payload: { spec, expectedVersion: version }
        },
        { method: 'POST', url: base + '/debug-snapshots' + query },
        { method: 'GET', url: base + '/approvers?' + target }
      ] as const) {
        const response = await world.app.inject({ ...request, headers: use });
        expect(response.statusCode, request.url).toBe(403);
      }
      expect((await readDraft()).json().version).toBe(version);
      const list = await world.app.inject({ url: base + query, headers: use });
      expect(list.statusCode).toBe(200);
      expect(list.json().some((workflow: { id: string }) => workflow.id === workflowId)).toBe(
        false
      );
      const approvers = await world.app.inject({ url: base + '/approvers?' + target, headers });
      expect(approvers.statusCode, approvers.body).toBe(200);

      const operation = (path: string, values: Record<string, string> = {}, payload?: object) =>
        world.app.inject({
          method: 'POST',
          url:
            base +
            path +
            '?' +
            new URLSearchParams({ workflowId, enterpriseId: tenantId, ...values }),
          headers,
          ...(payload ? { payload } : {})
        });
      const candidate = await operation('/candidates');
      expect(candidate.statusCode, candidate.body).toBe(201);
      const candidateId = candidate.json().candidate.id as string;
      const evidence = await operation('/candidates/validations', { candidateId });
      expect(evidence.statusCode, evidence.body).toBe(200);
      expect(evidence.json()).toEqual(
        expect.arrayContaining([expect.objectContaining({ result: 'passed' })])
      );
      const admission = await operation('/candidates/admission-decisions', { candidateId });
      expect(admission.statusCode, admission.body).toBe(201);
      expect(admission.json().decision.outcome).toBe('approved');
      const published = await operation(
        '/releases',
        {},
        {
          revisionId: admission.json().revision.id,
          channel: 'stable',
          environmentId: 'production'
        }
      );
      expect(published.statusCode, published.body).toBe(201);
      const releaseId = published.json().release.id as string;
      expect(await resources()).toContainEqual(expect.objectContaining(workflow));
      expect(await workflowAccess()).toEqual(new Set());
      const granted = await world.app.inject({
        method: 'POST',
        url: resourceUrl,
        headers,
        payload: {
          kind: workflow.kind,
          resourceId: workflowId,
          binding: workflowId,
          tenantId,
          scope: 'user',
          subjectId: member.id
        }
      });
      expect(granted.statusCode, granted.body).toBe(200);
      expect(await workflowAccess()).toEqual(new Set([enterpriseResourceKey(workflow)]));
      const directory = async () => {
        const rows = await world.app.inject({ url: base + '?' + target, headers });
        expect(rows.statusCode, rows.body).toBe(200);
        return (rows.json() as Array<{ id: string }>).find((row) => row.id === workflowId);
      };
      expect(await directory()).toMatchObject({
        releaseStatus: 'stable',
        latestRelease: { id: releaseId },
        graph: { nodeCount: 1 }
      });
      const revoked = await operation(
        '/releases/revocations',
        { releaseId },
        { reasonCode: 'test' }
      );
      expect(revoked.statusCode, revoked.body).toBe(200);
      expect(await workflowAccess()).toEqual(new Set());
      expect(await resources()).not.toContainEqual(expect.objectContaining(workflow));
      expect(await directory()).toMatchObject({ releaseStatus: 'revoked', latestRelease: null });

      const agentBase = '/api/v1/agents';
      const agent = await world.app.inject({
        method: 'POST',
        url: agentBase + '?' + target,
        headers,
        payload: {
          name: 'Enterprise agent',
          spec: {
            apiVersion: 'agent.tlaic.io/v1alpha1',
            kind: 'Agent',
            metadata: { key: 'enterprise-agent', name: 'Enterprise agent' },
            instructions: { system: 'You help users.' },
            graph: { nodes: [], controlEdges: [] },
            executionRequirements: {
              deploymentTarget: 'platform',
              sandboxProvider: '',
              networkPolicy: 'isolated'
            },
            triggerContract: { triggers: [{ id: 't1', kind: 'conversation' }] }
          }
        }
      });
      expect(agent.statusCode, agent.body).toBe(201);
      const agentId = agent.json().id as string;
      const agentQuery = '?agentId=' + agentId + '&' + target;
      const built = await world.app.inject({
        method: 'POST',
        url: agentBase + '/candidates/build' + agentQuery,
        headers,
        payload: { expectedDraftVersion: 1 }
      });
      expect(built.statusCode, built.body).toBe(201);
      const agentApproval = await world.app.inject({
        method: 'POST',
        url:
          agentBase +
          '/candidates/admission-decisions' +
          agentQuery +
          '&candidateId=' +
          built.json().candidate.id,
        headers,
        payload: {}
      });
      expect(agentApproval.statusCode, agentApproval.body).toBe(201);
      expect(agentApproval.json().decision.outcome, agentApproval.body).toBe('approved');
      const publishAgent = (requestHeaders: typeof headers) =>
        world.app.inject({
          method: 'POST',
          url: agentBase + '/releases' + agentQuery,
          headers: requestHeaders,
          payload: {
            revisionId: agentApproval.json().revision.id,
            channel: 'stable',
            publicationTarget: 'enterprise'
          }
        });
      expect((await publishAgent({ ...headers, origin: 'http://other.example' })).statusCode).toBe(
        403
      );
      const enterpriseRelease = await publishAgent(headers);
      expect(enterpriseRelease.statusCode, enterpriseRelease.body).toBe(201);
      const release = enterpriseRelease.json();
      expect(release).toMatchObject({ agentId, channel: 'stable' });
      expect(release).not.toHaveProperty('store');
    } finally {
      await world.close();
    }
  },
  60_000
);
