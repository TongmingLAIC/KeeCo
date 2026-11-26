import {
  bindWebTools,
  dispatchWebTool,
  allowWebApplication
} from './helpers/web-application-call.js';
import { boundedTestDatabase, dropTestSchema } from './helpers/bounded-test-database.js';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { describe, it, expect } from 'vitest';
import { loadConfig, configSchema } from '@keeco/config';
import { createPool, migrate } from '@keeco/storage';
import { newEntityId, isEntityId } from '@keeco/ids';
import { PgSessionStore, PgProjects } from '@keeco/session';
import {
  CapabilityPermissions,
  callBuiltinMcp,
  currentLocationContributor
} from '@keeco/execution-plane';
import { WorkManagement, workManagementSpecs } from '@keeco/plugins/work-management';
import { projectManagementTools } from '@keeco/plugins/projects';
import { sessionManagementTools } from '@keeco/plugins/session-management';
import { PgRunStore, createCallApproval, type RunRecord } from '@keeco/agent-runtime';
import { buildApp } from '../apps/api/src/app.js';

const suite = existsSync(process.env.KEECO_TEST_DATABASE_CONFIG ?? '.local/test-database.yaml')
  ? describe
  : describe.skip;
suite('project/session management through real permissions and MCP in an isolated database', () => {
  it('discovers registered operations, enforces account and resource boundaries, persists management, and reports location', async () => {
    const test = await loadConfig(
      process.env.KEECO_TEST_DATABASE_CONFIG ?? '.local/test-database.yaml'
    );
    if (!test.database) throw Error('Independent TEST database required');
    const daily = existsSync('config/local.yaml') ? await loadConfig('config/local.yaml') : null;
    const endpoint = (connection: string) => {
      const u = new URL(connection);
      return `${['localhost', '127.0.0.1', '[::1]'].includes(u.hostname) ? 'loopback' : u.hostname}:${u.port || 5432}${u.pathname}`;
    };
    if (daily?.database)
      expect(endpoint(test.database.connectionString)).not.toBe(
        endpoint(daily.database.connectionString)
      );
    const schema = `management_${randomBytes(8).toString('hex')}`;
    const directory = mkdtempSync(resolve(tmpdir(), 'keeco-management-'));
    const database = boundedTestDatabase(test.database, schema);
    const pool = createPool(database, () => {});
    let api: Awaited<ReturnType<typeof buildApp>> | undefined;
    try {
      await migrate(pool, resolve('migrations'), schema);
      api = await buildApp(
        configSchema.parse({
          database,
          artifacts: { directory },
          identity: { cookieName: `test_${schema}` },
          logging: { level: 'silent' },
          secrets: { masterKey: randomBytes(32).toString('base64') }
        })
      );
      const register = async (email: string) => {
        const response = await api!.app.inject({
          method: 'POST',
          url: '/api/v1/auth/register',
          payload: { email, password: 'Isolated-management-123' }
        });
        expect(response.statusCode, response.body).toBe(201);
        const cookies = response.headers['set-cookie'];
        const cookie = (Array.isArray(cookies) ? cookies[0] : cookies)!.split(';')[0]!;
        const owner = (
          await pool.query(
            'SELECT u.id,u.tenant_id,m.account_id,s.id AS auth_session_id FROM identity_users u JOIN identity_account_memberships m ON m.user_id=u.id JOIN identity_account_sessions s ON s.account_id=m.account_id WHERE u.email=$1',
            [email]
          )
        ).rows[0];
        return { ...owner, cookie };
      };
      const owner = await register('management-owner@example.test');
      const other = await register('management-other@example.test');
      const actor = { tenantId: owner.tenant_id, userId: owner.id };
      const store = new PgSessionStore(pool);
      const sourceId = newEntityId();
      await store.createSession({
        sessionId: sourceId,
        tenantId: actor.tenantId,
        workspaceId: 'default',
        ownerType: 'human',
        ownerId: actor.userId,
        title: '管理当前任务',
        now: new Date()
      });
      const principal = {
        tenantId: actor.tenantId,
        workspaceId: 'default',
        subject: { kind: 'user' as const, id: actor.userId },
        source: 'http-session' as const,
        delegatedBy: null,
        accountAuthentication: {
          kind: 'account-session' as const,
          accountId: owner.account_id,
          sessionId: owner.auth_session_id
        }
      };
      const run = {
        id: newEntityId(),
        tenantId: actor.tenantId,
        workspaceId: 'default',
        status: 'running',
        barrier: { active: false },
        input: {
          prompt: '组织项目和会话',
          tools: workManagementSpecs.map((s) => s.id),
          approvalMode: 'always_ask',
          principal,
          sessionContext: {
            sessionId: sourceId,
            sourceInputSeq: 1,
            policyRevision: 0,
            digest: 'test',
            sections: []
          }
        }
      } as unknown as RunRecord;
      await pool.query(
        `INSERT INTO agent_runs(id,tenant_id,workspace_id,authority,idempotency_key,idempotency_digest,status,input,budget,usage,lease_generation,barrier,driver_state,created_at,updated_at) VALUES($1,$2,$3,'test',$1,$1,'running',$4,'{}','{}',0,$5,'{}',now(),now())`,
        [run.id, run.tenantId, run.workspaceId, run.input, run.barrier]
      );
      await bindWebTools(
        pool,
        run,
        workManagementSpecs.map((spec) => spec.id)
      );
      await allowWebApplication(pool, api.app, owner.cookie, owner.account_id, 'projects', [
        'projects.create',
        'projects.read',
        'projects.manage'
      ]);
      await allowWebApplication(pool, api.app, owner.cookie, owner.account_id, 'sessions', [
        'sessions.read'
      ]);
      const permissions = new CapabilityPermissions(
        pool,
        api.runtime.harness.capabilityCatalog.list
      );
      const management = new WorkManagement({
        pool,
        permissions,
        reconcileMessages: async () => {}
      });
      const tools = [
        ...sessionManagementTools(() => management),
        ...projectManagementTools(() => management)
      ];
      const call = async (id: string, args: Record<string, unknown> = {}, key = newEntityId()) => {
        if (id.startsWith('project.')) await dispatchWebTool(pool, run, id, args, key);
        const tool = tools.find((t) => t.id === id)!;
        return callBuiltinMcp(tool, args, (_id, input, signal) =>
          tool.run(input, run, signal, { callId: key })
        );
      };
      const catalog = (
        await api.app.inject({
          url: '/api/v1/account/capability-authorizations',
          headers: { cookie: owner.cookie }
        })
      ).json();
      const rows = catalog.capabilities.filter((c: { id: string }) =>
        tools.some((t) => t.id === c.id)
      );
      expect(rows).toHaveLength(workManagementSpecs.length);
      expect(
        rows.every((c: { enabled: boolean; registered: boolean }) => !c.enabled && c.registered)
      ).toBe(true);
      await expect(call('project.search')).rejects.toThrow('capability_permission_denied');
      const accountOperations = rows.filter(
        (c: { id: string }) => !permissions.usesProviderAvailability(c.id)
      );
      const enabled = await api.app.inject({
        method: 'POST',
        url: '/api/v1/account/capability-settings/batch',
        headers: { cookie: owner.cookie },
        payload: {
          enabled: true,
          items: accountOperations.map(
            (c: { id: string; settingsRevision: number; definitionDigest: string }) => ({
              capability: c.id,
              revision: c.settingsRevision,
              definitionDigest: c.definitionDigest
            })
          )
        }
      });
      expect(enabled.statusCode, enabled.body).toBe(200);
      expect(await permissions.offer(run, 'project.create', { name: 'test' })).toMatchObject({
        providerEnabled: true,
        canRemember: false,
        scope: { kind: 'resources' }
      });

      // Always-ask requires the exact, approved call. Disabling the installation
      // later must prevent reuse of that approval.
      const switchProjects = async (action: 'enable' | 'disable') => {
        const headers = { cookie: owner.cookie };
        const list = await api!.app.inject({
          url: '/api/v1/standard-plugins/installations',
          headers
        });
        const { installation } = list
          .json()
          .find(
            (row: { revision: { packageKey: string } }) =>
              row.revision.packageKey === '@keeco/plugins/projects'
          );
        const saved = await api!.app.inject({
          method: 'POST',
          url: `/api/v1/standard-plugins/installations/${installation.id}/${action}`,
          headers,
          payload: { expectedControlVersion: installation.controlVersion }
        });
        expect(saved.statusCode, saved.body).toBe(200);
      };
      const query = { query: 'scope check', offset: 0, limit: 20, lifecycle: 'active' };
      const confirmedCall = newEntityId();
      await expect(call('project.search', query, confirmedCall)).rejects.toThrow(
        'capability_permission_denied'
      );
      expect(await permissions.offer(run, 'project.search', query)).toMatchObject({
        confirmationRequired: true
      });
      const ledger = new PgRunStore(pool);
      const stored = (await ledger.listCalls(run.id)).find((item) => item.id === confirmedCall)!;
      const pending = createCallApproval(run, stored, 'confirmation-required')!;
      await pool.query("UPDATE agent_calls SET status='intended',approval=$2 WHERE id=$1", [
        confirmedCall,
        pending
      ]);
      expect(
        (
          await ledger.decideApproval({
            runId: run.id,
            callId: confirmedCall,
            principal,
            decision: 'approved',
            requestDigest: pending.requestDigest,
            now: new Date()
          })
        ).outcome
      ).toBe('decided');
      await pool.query("UPDATE agent_calls SET status='dispatched' WHERE id=$1", [confirmedCall]);
      expect(await call('project.search', query, confirmedCall)).toMatchObject({ projects: [] });
      await expect(
        call('project.search', { ...query, query: 'changed' }, confirmedCall)
      ).rejects.toThrow();
      await switchProjects('disable');
      await expect(call('project.search', query, confirmedCall)).rejects.toThrow(
        'capability_permission_denied'
      );
      await switchProjects('enable');
      run.input.approvalMode = 'on_demand';
      await pool.query('UPDATE agent_runs SET input=$2 WHERE id=$1', [run.id, run.input]);
      await expect(call('project.create', { name: '待确认' })).rejects.toThrow(
        'capability_permission_denied'
      );
      expect(await call('project.search', query)).toMatchObject({ projects: [] });
      run.input.approvalMode = 'full_access';
      await pool.query('UPDATE agent_runs SET input=$2 WHERE id=$1', [run.id, run.input]);
      const createKey = newEntityId();
      const creates = await Promise.all([
        call('project.create', { name: '发布计划', description: '准备演示和文档' }, createKey),
        call('project.create', { name: '发布计划', description: '准备演示和文档' }, createKey)
      ]);
      const project = creates[0]!.project as { id: string; revision: number };
      expect(isEntityId(project.id)).toBe(true);
      expect(creates[1]!.project).toEqual(creates[0]!.project);
      await expect(call('project.create', { name: 'changed' }, createKey)).rejects.toThrow();
      expect(await call('project.search', { query: '发布' })).toMatchObject({
        projects: [{ id: project.id }],
        nextOffset: null
      });
      const updated = await call('project.update', {
        projectId: project.id,
        expectedRevision: project.revision,
        name: '新发布计划'
      });
      await expect(
        call('project.update', {
          projectId: project.id,
          expectedRevision: project.revision,
          name: 'stale'
        })
      ).rejects.toThrow();
      const archive = await call('project.archive', {
        projectId: project.id,
        expectedRevision: (updated.project as { revision: number }).revision
      });
      expect(await call('project.search')).toMatchObject({ projects: [] });
      expect(await call('project.search', { lifecycle: 'archived' })).toMatchObject({
        projects: [{ id: project.id }]
      });
      await call('project.restore', {
        projectId: project.id,
        expectedRevision: (archive.project as { revision: number }).revision
      });
      expect(await call('project.materials.list', { projectId: project.id })).toMatchObject({
        materials: []
      });

      const sessionKey = newEntityId();
      const created = await call(
        'session.create',
        { title: '演示讨论', projectId: project.id },
        sessionKey
      );
      const session = created.session as { id: string; revision: number };
      expect(created).toMatchObject({ taskStarted: false, session: { projectId: project.id } });
      expect(
        await call('session.create', { title: '演示讨论', projectId: project.id }, sessionKey)
      ).toEqual(created);
      expect(
        (await pool.query('SELECT count(*) FROM session_inputs WHERE session_id=$1', [session.id]))
          .rows[0].count
      ).toBe('0');
      const found = await call('session.search', { projectId: project.id, query: '演示' });
      expect(found).toMatchObject({ sessions: [{ id: session.id }] });
      await store.renameSession(actor, session.id, '人工名称', session.revision, new Date());
      const read = await call('session.read', { sessionId: session.id });
      const renamed = await call('session.update', {
        sessionId: session.id,
        expectedRevision: (read.session as { revision: number }).revision,
        title: '演示会话'
      });
      expect(renamed).toMatchObject({ session: { title: '演示会话' } });
      expect((await store.getSession(actor, session.id))?.titleSource).toBe('delegated');
      expect(await call('session.messages.read', { sessionId: session.id })).toMatchObject({
        items: [],
        hasMore: false
      });
      expect(await call('session.status', { sessionId: session.id })).toMatchObject({
        liveRun: null,
        latestRun: null,
        pendingInputs: [],
        waitingQuestionCount: 0
      });
      const archived = await call('session.archive', {
        sessionId: session.id,
        expectedRevision: (renamed.session as { revision: number }).revision
      });
      expect(archived).toMatchObject({
        executionChanged: false,
        session: { lifecycle: 'archived' }
      });
      const restored = await call('session.restore', {
        sessionId: session.id,
        expectedRevision: (archived.session as { revision: number }).revision
      });
      const detached = await call('session.project.assign', {
        sessionId: session.id,
        projectId: null,
        expectedRevision: (restored.session as { revision: number }).revision
      });
      expect(detached).toMatchObject({ session: { projectId: null } });

      const foreign = await new PgProjects(pool).create(
        { tenantId: other.tenant_id, userId: other.id },
        { name: '他人的项目', description: '不能泄露', commandKey: 'foreign' }
      );
      await expect(call('project.read', { projectId: foreign.id })).rejects.toThrow(
        '项目不存在或你没有操作权限'
      );
      await expect(
        call('session.create', { title: '不得留下孤儿会话', projectId: foreign.id })
      ).rejects.toThrow();
      await expect(call('session.current', { accountId: other.account_id })).rejects.toThrow();

      // Membership grants reading only from the invitation boundary. Tool
      // authorization must not reveal earlier or owner-only messages.
      const sharedId = newEntityId();
      await store.createSession({
        sessionId: sharedId,
        tenantId: actor.tenantId,
        workspaceId: 'default',
        ownerType: 'human',
        ownerId: other.id,
        title: '受邀查看',
        now: new Date()
      });
      await store.addMembership({
        tenantId: actor.tenantId,
        sessionId: sharedId,
        principalType: 'human',
        principalId: owner.id,
        role: 'viewer',
        historyGrant: false,
        historyFromInputSeq: 5,
        now: new Date()
      });
      await store.appendEvents(
        actor,
        sharedId,
        [
          { text: 'earlier-secret', seq: 1, audience: 'members' as const },
          { text: 'owner-secret', seq: 5, audience: 'owner' as const },
          { text: 'visible-message', seq: 5, audience: 'members' as const }
        ].map(({ text, seq, audience }) => ({
          eventId: text,
          itemId: text,
          type: 'history.user_message',
          audience,
          actor: { type: 'human' as const, id: other.id },
          source: { kind: 'session' as const, id: sharedId, eventId: text },
          payload: { text, sourceInputSeq: seq },
          occurredAt: new Date()
        }))
      );
      const history = await call('session.messages.read', { sessionId: sharedId, limit: 1 });
      expect(JSON.stringify(history)).toContain('visible-message');
      expect(JSON.stringify(history)).not.toContain('earlier-secret');
      expect(JSON.stringify(history)).not.toContain('owner-secret');
      expect(
        await call('session.messages.read', { sessionId: sharedId, afterSeq: history.nextAfterSeq })
      ).toMatchObject({ items: [], hasMore: false });
      await expect(
        call('session.update', {
          sessionId: sharedId,
          expectedRevision: 0,
          title: 'viewer cannot rename'
        })
      ).rejects.toThrow('没有操作权限');
      await store.removeMembership(actor, sharedId, 'human', owner.id, new Date());
      await expect(call('session.read', { sessionId: sharedId })).rejects.toThrow('没有操作权限');

      // Admission of the project and creation receipt share one transaction.
      const rejectedId = newEntityId();
      await expect(
        store.createSession({
          sessionId: rejectedId,
          tenantId: actor.tenantId,
          workspaceId: 'default',
          ownerType: 'human',
          ownerId: owner.id,
          title: 'rollback',
          now: new Date(),
          management: { commandKey: 'rollback', projectId: foreign.id }
        })
      ).rejects.toThrow();
      expect(await store.getSession(actor, rejectedId)).toBeNull();

      expect(await call('session.current')).toMatchObject({
        session: { id: sourceId },
        projectState: 'none'
      });
      const contributor = currentLocationContributor(pool);
      const request = {
        principal,
        scope: { tenantId: run.tenantId, workspaceId: run.workspaceId },
        sessionId: sourceId
      } as Parameters<typeof contributor.contribute>[0];
      const savedLocation = (await contributor.contribute(request))!;
      const location = JSON.parse(savedLocation);
      expect(location.session).toEqual({ id: sourceId, lifecycle: 'open', shared: false });
      expect(location.projectState).toBe('none');
      let sourceSession = (await store.getSession(actor, sourceId))!;
      const legacyLocation = JSON.stringify({
        ...location,
        format: 'keeco.current-location.v1',
        session: {
          id: sourceId,
          title: sourceSession.title,
          revision: sourceSession.revision,
          lifecycle: 'open',
          shared: false
        }
      });
      await contributor.validate!(request, legacyLocation);
      for (const source of ['auto', 'manual'] as const) {
        const renamed = await store.renameSession(
          actor,
          sourceId,
          source + ' title',
          sourceSession.revision,
          new Date(),
          source
        );
        expect(renamed.outcome).toBe('renamed');
        sourceSession = renamed.session;
        await contributor.validate!(request, savedLocation);
        await expect(contributor.validate!(request, legacyLocation)).rejects.toThrow('当前位置');
        expect(await call('session.current')).toMatchObject({
          session: { id: sourceId, title: sourceSession.title, revision: sourceSession.revision }
        });
      }
      await new PgProjects(pool).assign(actor, sourceId, project.id, sourceSession.revision);
      expect(await call('session.current')).toMatchObject({
        project: { id: project.id },
        projectState: 'attached'
      });
      await expect(contributor.validate!(request, savedLocation)).rejects.toThrow();

      await store.addMembership({
        tenantId: actor.tenantId,
        sessionId: sourceId,
        principalType: 'human',
        principalId: other.id,
        role: 'viewer',
        historyGrant: true,
        now: new Date()
      });
      await expect(call('project.search')).rejects.toThrow('只有你参与');
      expect(await call('session.current')).toMatchObject({
        session: { projectId: null },
        project: null,
        projectState: 'not_visible'
      });
      expect(JSON.parse((await contributor.contribute(request))!)).toMatchObject({
        project: null,
        projectState: 'not_visible'
      });
      const viewerRequest = {
        ...request,
        principal: {
          ...principal,
          subject: { kind: 'user' as const, id: other.id },
          accountAuthentication: {
            kind: 'account-session' as const,
            accountId: other.account_id,
            sessionId: other.auth_session_id
          }
        }
      };
      const viewerLocation = (await contributor.contribute(viewerRequest))!;
      await store.removeMembership(actor, sourceId, 'human', other.id, new Date());
      await expect(contributor.validate!(viewerRequest, viewerLocation)).rejects.toThrow(
        'current_location_access_denied'
      );
      const off = await api.app.inject({
        method: 'POST',
        url: '/api/v1/account/capability-settings',
        headers: { cookie: owner.cookie },
        payload: { capability: 'session.current', enabled: false, revision: 1 }
      });
      expect(off.statusCode, off.body).toBe(200);
      await expect(call('session.current')).rejects.toThrow('capability_permission_denied');
    } finally {
      await api?.app.close();
      await dropTestSchema(pool, schema);
      await pool.end();
      rmSync(directory, { recursive: true, force: true });
    }
  }, 120000);
});
