import { postgresEngine } from '@keeco/storage';
import { existsSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { expect, it } from 'vitest';
import { newEntityId } from '@keeco/ids';
import {
  WorkflowAuthoringService,
  WorkflowLifecycleService,
  SqlAgentPlatformStore
} from '@keeco/agent-platform';
import { accountWorld, accountCookie } from './helpers/account-world.js';
import { definition, start, end, edge, literal } from './helpers/graph-driver-fixtures.js';

// Full online API and actual account cookies in an independent TEST schema.
// This verifies production admission, not a separate worker or model execution.
it.skipIf(!existsSync('.local/test-database.yaml'))(
  'online account installations follow the target resource and preserve ownership after membership loss',
  async () => {
    const cleanup: (() => Promise<unknown>)[] = [];
    const failures: unknown[] = [];
    try {
      const { app, pool } = await accountWorld(cleanup, 'workflow_accounts', {
        secrets: { masterKey: randomBytes(32).toString('base64') }
      });
      const register = async (email: string) => {
        const response = await app.inject({
          method: 'POST',
          url: '/api/v1/auth/register',
          payload: { email, password: 'Workflow-account-test-123' }
        });
        expect(response.statusCode, response.body).toBe(201);
        const cookie = accountCookie(response);
        const me = await app.inject({ url: '/api/v1/me', headers: { cookie } });
        expect(me.statusCode, me.body).toBe(200);
        return { cookie, ...me.json() };
      };
      const owner = await register('workflow-owner@example.test');
      const peer = await register('workflow-peer@example.test');
      const request = async (
        url: string,
        body?: Record<string, unknown>,
        code = 200,
        cookie = owner.cookie
      ) => {
        const response = await app.inject({
          method: body ? 'POST' : 'GET',
          url,
          headers: { cookie },
          ...(body ? { payload: body } : {})
        });
        expect(response.statusCode, `${url}: ${response.body}`).toBe(code);
        return response.json();
      };
      const team = await request('/api/v1/team-spaces', { name: 'Workflow resources' }, 201);
      const platform = new SqlAgentPlatformStore(postgresEngine(pool, { detached: true }), {
        personalDataOwner: 'accountId'
      });
      const authoring = new WorkflowAuthoringService(platform);
      const lifecycle = new WorkflowLifecycleService(platform);
      const publish = async (tenantId: string, subjectId: string, name: string) => {
        const { workflow } = await authoring.createWorkflow({
          tenantId,
          actor: subjectId,
          name,
          spec: definition([start(), end(literal(name))], [edge('start', 'end')])
        });
        const target = { tenantId, workflowId: workflow.id, actor: subjectId };
        const { candidate } = await lifecycle.createCandidate(target);
        await lifecycle.recordValidation({ ...target, candidateId: candidate.id });
        const admitted = await lifecycle.admitCandidate({ ...target, candidateId: candidate.id });
        const release = await lifecycle.publishRelease({
          ...target,
          revisionId: admitted.revision!.id,
          channel: 'stable',
          environmentId: newEntityId()
        });
        return {
          workflowId: workflow.id,
          releaseId: release.release.id,
          runtimeId: release.runtimeRevision.id
        };
      };
      const personal = await publish(owner.tenantId, owner.id, 'Personal workflow');
      const shared = await publish(team.id, team.contextId, 'Team workflow');
      await pool.query(
        `INSERT INTO enterprise_resource_grants(
           id,tenant_id,kind,resource_id,resource_binding,scope,subject_id,granted_by_account_id
         ) VALUES ($1,$2,'Workflow',$3,$3,'tenant',$2,$4)`,
        [newEntityId(), team.id, shared.workflowId, owner.accountId]
      );
      const path = '/api/self/v1/workflow-installations';
      const install = ({ workflowId, releaseId }: typeof personal) => ({ workflowId, releaseId });
      const own = await request(path, install(personal), 201);
      expect(own.accountId).toBe(owner.accountId);
      expect(own.accountId).not.toBe(owner.id);
      await request(path, { ...install(personal), accountId: peer.accountId }, 400);
      await request(path, install(personal), 403, peer.cookie);
      await request(`${path}/${own.id}`, undefined, 404, peer.cookie);
      const teamInstall = await request(path, install(shared), 201);
      expect(teamInstall.accountId).toBe(owner.accountId);
      expect(teamInstall.tenantId).toBe(team.id);
      const catalogFirst = await request('/api/self/v1/workflows?pageSize=1');
      const catalogSecond = await request(
        `/api/self/v1/workflows?pageSize=1&cursor=${catalogFirst.nextCursor}`
      );
      expect(new Set([...catalogFirst.data, ...catalogSecond.data].map((row) => row.id))).toEqual(
        new Set([personal.workflowId, shared.workflowId])
      );
      expect(catalogFirst.data[0]).toMatchObject({
        id: shared.workflowId,
        installable: true,
        latestRelease: { id: shared.releaseId }
      });
      const first = await request(`${path}?pageSize=1`);
      const second = await request(`${path}?pageSize=1&cursor=${first.nextCursor}`);
      expect(new Set([...first.data, ...second.data].map((row) => row.id))).toEqual(
        new Set([own.id, teamInstall.id])
      );
      const execution = await request(
        '/api/runtime/v1/executions',
        {
          installationId: teamInstall.id,
          installationVersion: teamInstall.version,
          payload: 'team input',
          deliveryKey: 'accepted-team-request'
        },
        201
      );
      expect(execution.runtimeRevisionId).toBe(shared.runtimeId);
      const contractPath = `${path}/${teamInstall.id}/run-contract`;
      const contract = await request(contractPath, { expectedVersion: 1 });
      expect(contract.installation.runtimeRevisionId).toBe(shared.runtimeId);
      expect(contract.spec.interface.inputSchemaRef).toBe('#/schemas/text');
      await request(contractPath, { expectedVersion: 2 }, 409);
      await request(contractPath, { expectedVersion: 1 }, 404, peer.cookie);
      const recovery = `/api/runtime/v1/executions/delivery?runtimeRevisionId=${shared.runtimeId}&deliveryKey=accepted-team-request`;
      expect((await request(recovery)).execution.id).toBe(execution.id);
      await request(recovery, undefined, 403, peer.cookie);
      await request(
        '/api/runtime/v1/executions',
        {
          installationId: own.id,
          installationVersion: own.version,
          payload: null
        },
        422
      );

      const detail = `/api/runtime/v1/executions/detail?executionID=${execution.id}`;
      expect((await request(detail)).runtimeRevisionId).toBe(shared.runtimeId);
      await request(detail, undefined, 403, peer.cookie);
      const invitation = await request(`/api/v1/team-spaces/${team.id}/invitations`, {}, 201);
      await request(
        '/api/v1/team-spaces/invitations/accept',
        { token: invitation.token },
        200,
        peer.cookie
      );
      // Membership in the same team does not grant another author's workflow.
      await request(path, install(shared), 403, peer.cookie);
      await request(detail, undefined, 404, peer.cookie);
      await request(recovery, undefined, 404, peer.cookie);
      expect((await request('/api/self/v1/workflows', undefined, 200, peer.cookie)).data).toEqual(
        []
      );

      await pool.query('UPDATE identity_tenants SET sso_required=true WHERE id=$1', [team.id]);
      expect(
        (await request('/api/self/v1/workflows')).data.map((row: { id: string }) => row.id)
      ).toEqual([personal.workflowId]);
      await request(
        `${path}/${teamInstall.id}/update`,
        { releaseId: shared.releaseId, expectedVersion: 1 },
        403
      );
      expect((await request(`${path}/${teamInstall.id}`)).accountId).toBe(owner.accountId);
      await pool.query('UPDATE identity_tenants SET sso_required=false WHERE id=$1', [team.id]);
      const updated = await request(`${path}/${teamInstall.id}/update`, {
        releaseId: shared.releaseId,
        expectedVersion: 1
      });
      expect(updated.version).toBe(2);
      expect((await request(recovery)).execution.id).toBe(execution.id);
      await pool.query(
        "UPDATE identity_account_memberships SET status='left',left_at=now() WHERE account_id=$1 AND user_id=$2",
        [owner.accountId, team.contextId]
      );
      await request(
        '/api/runtime/v1/executions',
        {
          installationId: teamInstall.id,
          installationVersion: updated.version,
          payload: 'after leaving'
        },
        403
      );
      await request(detail, undefined, 403);
      await request(recovery, undefined, 403);
      await request(contractPath, { expectedVersion: 2 }, 403);
      expect(
        (await request('/api/self/v1/workflows')).data.map((row: { id: string }) => row.id)
      ).toEqual([personal.workflowId]);
      expect((await request(path)).data).toHaveLength(2);
      const removed = await request(`${path}/${teamInstall.id}/remove`, {
        expectedVersion: updated.version
      });
      expect(removed.status).toBe('removed');
      expect((await request(path)).data.map((row: { id: string }) => row.id)).toEqual([own.id]);
      expect((await request(`${path}/${own.id}`)).accountId).toBe(owner.accountId);
      // Revoke the actual account sessions in the isolated identity authority.
      await pool.query(
        'UPDATE identity_account_sessions SET revoked_at=now() WHERE account_id=$1',
        [owner.accountId]
      );
      await request(path, undefined, 401);
    } catch (error) {
      failures.push(error);
    } finally {
      for (const close of cleanup.reverse()) {
        try {
          await close();
        } catch (error) {
          failures.push(error);
        }
      }
    }
    if (failures.length)
      throw new AggregateError(failures, 'Online workflow account isolation failed');
  },
  180_000
);
