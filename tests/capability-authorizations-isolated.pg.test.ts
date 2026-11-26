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
import { describe, expect, it, vi } from 'vitest';
import { loadConfig, configSchema } from '@keeco/config';
import { createPool, migrate } from '@keeco/storage';
import { newEntityId } from '@keeco/ids';
import { createCallApproval, type RunRecord, type CallRecord } from '@keeco/agent-runtime';
import {
  CapabilityPermissions,
  permissionDigest,
  createRunToolApprovalPolicy,
  startMcpDshToolSync,
  createPgSessionApprovalPolicy
} from '@keeco/execution-plane';
import { knowledgeTools } from '@keeco/plugins/knowledge';
import { directoryTools, DirectoryService } from '@keeco/plugins/directory';
import { KnowledgeService, PgKnowledgeRepository, FakeKnowledgeEngine } from '@keeco/knowledge';
import { standardMcpPluginKey, type InstalledMcpReadyComponent } from '@keeco/protocol-mcp';
import { buildApp } from '../apps/api/src/app.js';

const suite = existsSync(process.env.KEECO_TEST_DATABASE_CONFIG ?? '.local/test-database.yaml')
  ? describe
  : describe.skip;
suite('unified capability authorization, isolated database', () => {
  it('enforces one account switch at admission and execution, without duplicate approval or widening old state', async () => {
    const loaded = await loadConfig(
      process.env.KEECO_TEST_DATABASE_CONFIG ?? '.local/test-database.yaml'
    );
    if (!loaded.database) throw Error('Independent TEST database required');
    const daily = existsSync('config/local.yaml') ? await loadConfig('config/local.yaml') : null;
    const endpoint = (connection: string) => {
      const u = new URL(connection);
      return `${['localhost', '127.0.0.1', '[::1]'].includes(u.hostname) ? 'loopback' : u.hostname}:${u.port || 5432}${u.pathname}`;
    };
    if (daily?.database)
      expect(endpoint(loaded.database.connectionString)).not.toBe(
        endpoint(daily.database.connectionString)
      );
    const schema = `capability_${randomBytes(8).toString('hex')}`;
    const directory = mkdtempSync(resolve(tmpdir(), 'keeco-capabilities-'));
    const database = boundedTestDatabase(loaded.database, schema);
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
          payload: { email, password: 'Isolated-capability-123' }
        });
        expect(response.statusCode, response.body).toBe(201);
        const cookies = response.headers['set-cookie'];
        const cookie = (Array.isArray(cookies) ? cookies[0] : cookies)!.split(';')[0]!;
        const row = (
          await pool.query(
            `SELECT u.id,u.tenant_id,m.account_id,s.id AS session_id FROM identity_users u
          JOIN identity_account_memberships m ON m.user_id=u.id JOIN identity_account_sessions s ON s.account_id=m.account_id WHERE u.email=$1`,
            [email]
          )
        ).rows[0];
        return { cookie, ...row };
      };
      const owner = await register('capability-owner@example.test'),
        stranger = await register('capability-stranger@example.test');
      const auth = {
        kind: 'account-session' as const,
        accountId: owner.account_id,
        sessionId: owner.session_id
      };
      const permissions = new CapabilityPermissions(pool);
      const personal = (await permissions.identity(auth)).contexts.find(
        (c) => c.kind === 'personal'
      )!;
      expect(personal).toBeDefined();
      const run = {
        id: newEntityId(),
        tenantId: personal.tenantId,
        workspaceId: 'default',
        status: 'running',
        barrier: { active: false },
        input: {
          prompt: 'synthetic',
          tools: [],
          approvalMode: 'on_demand',
          principal: {
            tenantId: personal.tenantId,
            workspaceId: 'default',
            subject: { kind: 'user', id: personal.id },
            source: 'http-session',
            delegatedBy: null,
            accountAuthentication: auth
          }
        }
      } as unknown as RunRecord;
      const endpoint = '/api/v1/account/capability-authorizations';
      const readCatalog = async () =>
        (await api!.app.inject({ url: endpoint, headers: { cookie: owner.cookie } })).json();
      const catalogReads = vi.spyOn(CapabilityPermissions.prototype, 'contextsFor');
      const catalogue = await readCatalog();
      expect(catalogReads).toHaveBeenCalledTimes(1);
      catalogReads.mockRestore();
      expect(catalogue.capabilities.length).toBeGreaterThan(30);
      expect(catalogue.capabilities.every((c: { enabled: boolean }) => !c.enabled)).toBe(true);
      const dynamic = new CapabilityPermissions(pool, () => catalogue.capabilities);
      // Directory reads must not scale database round trips with tool count.
      const participationReads = vi.spyOn(permissions.participation, 'list');
      const queries = vi.spyOn(pool, 'query');
      const allContexts = await permissions.contextsFor(
        auth,
        catalogue.capabilities.map((c: { id: string }) => c.id)
      );
      const directoryQueries = queries.mock.calls.length;
      expect(participationReads).toHaveBeenCalledTimes(1);
      expect(allContexts.capabilities.size).toBe(catalogue.capabilities.length);
      expect(
        queries.mock.calls.filter(([sql]) =>
          String(sql).includes('FROM capability_enterprise_policies')
        )
      ).toHaveLength(1);
      // One batched read per authority: executor settings and shared system policy.
      const settingsReads = queries.mock.calls.filter(([sql]) =>
        String(sql).includes('FROM account_capability_settings')
      );
      expect(settingsReads).toHaveLength(2);
      expect(settingsReads.map(([, values]) => (Array.isArray(values) ? values[2] : null))).toEqual(
        ['builtin:assistant', 'system:keeco']
      );
      queries.mockClear();
      participationReads.mockClear();
      expect(await permissions.contexts(auth, 'knowledge.search')).toEqual(
        allContexts.capabilities.get('knowledge.search')
      );
      expect(queries.mock.calls.length).toBe(directoryQueries);
      expect(participationReads).toHaveBeenCalledTimes(1); // fresh authority, no cross-request cache
      queries.mockRestore();
      participationReads.mockRestore();

      const switchUse = (
        capability: string,
        enabled: boolean,
        revision = 0,
        cookie = owner.cookie
      ) =>
        api!.app.inject({
          method: 'POST',
          url: '/api/v1/account/capability-settings',
          headers: { cookie },
          payload: { capability, enabled, revision }
        });
      const allow = async (capability: string, revision = 0) => {
        const r = await switchUse(capability, true, revision);
        expect(r.statusCode, r.body).toBe(200);
        return r.json().revision as number;
      };
      await pool.query(
        `INSERT INTO agent_runs(id,tenant_id,workspace_id,authority,idempotency_key,idempotency_digest,status,input,budget,usage,lease_generation,barrier,driver_state,created_at,updated_at)
        VALUES($1,$2,$3,'test',$1,$1,'running',$4,'{}','{}',0,$5,'{}',now(),now())`,
        [run.id, run.tenantId, run.workspaceId, run.input, run.barrier]
      );
      const request = { query: 'launch', limit: 20, offset: 0 };
      // Old availability and exact grants are retained as history, never upgraded implicitly.
      await pool.query(
        "INSERT INTO account_capability_settings(account_id,executor_key,capability,enabled,revision,mode,migrated_from) VALUES($1,'builtin:assistant','knowledge.search',true,1,'allow','account:agents')",
        [owner.account_id]
      );
      await pool.query(
        `INSERT INTO capability_authorizations(id,account_id,executor_key,capability,scope,scope_digest)
        VALUES($1,$2,'builtin:assistant','knowledge.search',$3,'legacy')`,
        [newEntityId(), owner.account_id, { kind: 'resources', contextIds: [personal.id] }]
      );
      expect(
        (await readCatalog()).capabilities.find((c: { id: string }) => c.id === 'knowledge.search')
          .enabled
      ).toBe(false);
      const unconfirmed = (await permissions.offer(run, 'knowledge.search', request))!;
      expect(unconfirmed.accountAuthorized).toBe(false);
      expect(await permissions.allows(auth, unconfirmed)).toBe(false);
      expect((await switchUse('browser.open', true)).statusCode).toBe(409);
      let revision = await allow('knowledge.search', 1);
      const policy = createRunToolApprovalPolicy(
        { getRun: async () => run },
        { waiver: async () => null },
        permissions
      );
      const decision = () =>
        policy({
          runId: run.id,
          tenantId: run.tenantId,
          capabilityId: 'knowledge.search',
          arguments: request,
          sideEffect: 'none',
          signal: new AbortController().signal
        });
      for (const mode of ['always_ask', 'on_demand', 'full_access'] as const) {
        run.input.approvalMode = mode;
        expect((await decision()).kind).toBe(mode === 'always_ask' ? 'ask' : 'allow');
      }
      const offer = (await permissions.offer(run, 'knowledge.search', request))!;
      expect(offer.accountAuthorized).toBe(true);
      // Eligibility remains true; accountAuthorized suppresses the duplicate
      // persistent grant action in the existing permission UI.
      expect(offer.canRemember).toBe(true);
      expect(await permissions.allows(auth, offer)).toBe(true);
      await permissions.assertCall(run, 'knowledge.search', request);
      const otherAgent = {
        ...run,
        binding: {
          ...run.binding!,
          tools: [],
          agent: { ...run.binding?.agent, agentId: newEntityId(), installationId: newEntityId() }
        }
      } as RunRecord;
      expect(
        await permissions.allows(
          auth,
          (await permissions.offer(otherAgent, 'knowledge.search', { query: 'different query' }))!
        )
      ).toBe(false); // an uninstalled executor cannot inherit the built-in executor's grant
      const strangerAuth = {
        kind: 'account-session' as const,
        accountId: stranger.account_id,
        sessionId: stranger.session_id
      };
      expect(await permissions.allows(strangerAuth, offer)).toBe(false);
      expect((await switchUse('knowledge.search', false, 0, stranger.cookie)).statusCode).toBe(200);
      expect((await decision()).kind).toBe('allow');
      expect((await switchUse('knowledge.search', false, 0)).statusCode).toBe(409);
      expect((await switchUse('knowledge.search', false, revision)).statusCode).toBe(200);
      revision++;
      expect((await decision()).kind).toBe('deny');
      expect(await permissions.allows(auth, offer)).toBe(false);
      // Even a previously approved call cannot override off.
      const callId = newEntityId();
      await pool.query(
        `INSERT INTO agent_run_tool_approvals(run_id,runtime_session_id,call_id,tool_name,arguments_digest,arguments_json,writer_fence,status,expires_at)
        VALUES($1,$2,$3,'knowledge.search','old',$4,'test','approved',now()+interval '10 minutes')`,
        [run.id, newEntityId(), callId, request]
      );
      await expect(
        permissions.assertCall(run, 'knowledge.search', request, callId)
      ).rejects.toThrow('capability_permission_denied');
      const legacyPolicy = createPgSessionApprovalPolicy(
        pool,
        undefined,
        () => catalogue.capabilities
      );
      const legacyInput = {
        runId: run.id,
        tenantId: run.tenantId,
        mode: 'always_ask' as const,
        capabilityId: 'knowledge.search',
        arguments: request
      };
      expect(await legacyPolicy.waiver(legacyInput)).toBe('authorization-denied');
      const legacyCall = {
        id: newEntityId(),
        kind: 'tool',
        sideEffect: 'idempotent',
        createdAt: new Date()
      } as CallRecord;
      expect(createCallApproval(run, legacyCall, 'authorization-denied')).toMatchObject({
        status: 'rejected',
        decidedBy: 'policy:authorization-denied'
      });
      revision = await allow('knowledge.search', revision);
      expect(await legacyPolicy.waiver(legacyInput)).toBeNull();
      expect(
        createCallApproval(
          { ...run, input: { ...run.input, approvalMode: 'always_ask' } },
          legacyCall,
          'persistent-grant'
        )
      ).toMatchObject({ status: 'pending', reason: 'operation-confirmation' });
      expect(
        (await readCatalog()).capabilities.find((c: { id: string }) => c.id === 'knowledge.search')
          .enabled
      ).toBe(true);
      expect(
        (
          await pool.query(
            'SELECT count(*)::int n FROM account_capability_setting_events WHERE account_id=$1',
            [owner.account_id]
          )
        ).rows[0].n
      ).toBe(3);
      // Actual knowledge discovery still pages and checks resource ownership.
      const knowledge = new KnowledgeService(
        new PgKnowledgeRepository(pool),
        new FakeKnowledgeEngine()
      );
      const actor = { tenantId: personal.tenantId, userId: personal.id, permissions: [] };
      const bases = [];
      for (let i = 0; i < 23; i++)
        bases.push(
          await knowledge.create(actor, {
            name: `Launch ${i}`,
            description: 'synthetic',
            kind: 'vector',
            visibility: 'private',
            ownerUserId: '',
            config: {},
            engineConfig: {}
          })
        );
      const foreign = await knowledge.create(
        { tenantId: stranger.tenant_id, userId: stranger.id, permissions: [] },
        {
          name: 'Foreign',
          description: '',
          kind: 'vector',
          visibility: 'private',
          ownerUserId: '',
          config: {},
          engineConfig: {}
        }
      );
      await allow('knowledge.bases.search');
      await allow('knowledge.sources.read');
      const businessPermissions = new CapabilityPermissions(
        pool,
        api.runtime.harness.capabilityCatalog.list
      );
      const business = [
        ...knowledgeTools({ pool, permissions: businessPermissions, knowledge }),
        ...directoryTools({
          pool,
          permissions: businessPermissions,
          directory: new DirectoryService(pool)
        })
      ];
      const invoke = async (id: string, args: Record<string, unknown>) => {
        const callId = newEntityId();
        if (id === 'organization.people.search') await dispatchWebTool(pool, run, id, args, callId);
        return business
          .find((tool) => tool.id === id)!
          .run(args, run, new AbortController().signal, { callId });
      };
      const first = await invoke('knowledge.bases.search', { query: '', limit: 20, offset: 0 });
      expect(first.items).toHaveLength(20);
      expect(first.nextOffset).toBe(20);
      expect(
        (await invoke('knowledge.bases.search', { query: '', limit: 20, offset: 20 })).items
      ).toHaveLength(3);
      expect(
        (
          await invoke('knowledge.bases.search', {
            baseIds: [foreign.id],
            query: '',
            limit: 20,
            offset: 0
          })
        ).items
      ).toEqual([]);
      expect((await invoke('knowledge.search', request)).searchedBaseIds).toHaveLength(20);
      const doc = await knowledge.createDocument(actor, bases[0]!.id, {
        knowledgeBaseId: bases[0]!.id,
        name: 'Source.txt',
        mimeType: 'text/plain',
        sizeBytes: 9,
        checksum: 'synthetic',
        uploaderUserId: actor.userId,
        data: Buffer.from('Synthetic')
      });
      await knowledge.addChunk(actor, bases[0]!.id, doc.id, { content: 'Source evidence' });
      expect(
        (
          await invoke('knowledge.sources.read', {
            baseId: bases[0]!.id,
            engineDocumentId: doc.engineDocumentId,
            limit: 30
          })
        ).chunks
      ).toEqual([expect.objectContaining({ content: 'Source evidence' })]);
      await expect(
        invoke('knowledge.sources.read', {
          baseId: foreign.id,
          engineDocumentId: doc.engineDocumentId,
          limit: 30
        })
      ).rejects.toThrow('knowledge_source_unavailable');
      // New enterprise membership does not silently expand existing grants.
      const tenantId = newEntityId(),
        memberId = newEntityId();
      await pool.query(
        "INSERT INTO identity_tenants(id,name,status,kind) VALUES($1,'Synthetic enterprise','active','organization')",
        [tenantId]
      );
      await pool.query(
        `INSERT INTO identity_users(id,tenant_id,email,display_name,status,roles,password_hash,created_at,updated_at)
        VALUES($1,$2,'directory-member@example.test','Directory Person','active','[]','',now(),now())`,
        [memberId, tenantId]
      );
      await pool.query(
        'INSERT INTO identity_account_memberships(user_id,account_id,tenant_id) VALUES($1,$2,$3)',
        [memberId, owner.account_id, tenantId]
      );
      expect((await permissions.offer(run, 'knowledge.search', request))!.scope).toEqual({
        kind: 'resources',
        contextIds: [personal.id]
      });
      expect((await switchUse('organization.people.search', true)).statusCode).toBe(410);
      await pool.query(
        "INSERT INTO identity_user_roles(user_id,role_id) SELECT $1,id FROM identity_roles WHERE code='tenant_admin'",
        [memberId]
      );
      await permissions.setEnterprisePolicy(auth, {
        tenantId,
        capability: 'organization.people.search',
        allowUse: true,
        allowDelegation: true,
        allowPersistent: true,
        revision: 0
      });
      await bindWebTools(pool, run, ['organization.people.search']);
      await allowWebApplication(pool, api.app, owner.cookie, owner.account_id, 'directory', [
        'directory.read'
      ]);

      expect(
        (await invoke('organization.people.search', { query: 'Directory', limit: 20, offset: 0 }))
          .items
      ).toEqual([
        {
          memberId,
          accountId: owner.account_id,
          organizationId: tenantId,
          name: 'Directory Person',
          email: 'directory-member@example.test'
        }
      ]);
      const installedBundles = await api.app.inject({
        url: '/api/v1/standard-plugins/installations',
        headers: { cookie: owner.cookie }
      });
      expect(installedBundles.statusCode, installedBundles.body).toBe(200);
      const directoryBundle = installedBundles
        .json()
        .find(
          (entry: { revision: { packageKey: string } }) =>
            entry.revision.packageKey === '@keeco/plugins/directory'
        );
      expect(directoryBundle).toBeDefined();
      const directoryPath = `/api/v1/standard-plugins/installations/${directoryBundle.installation.id}`;
      const directorySettings = await api.app.inject({
        url: `/api/v1/plugins/installations/${directoryBundle.installation.id}/permissions`,
        headers: { cookie: owner.cookie }
      });
      expect(directorySettings.statusCode, directorySettings.body).toBe(200);
      expect(directorySettings.json().capabilities).toEqual([
        expect.objectContaining({ id: 'directory.read', mode: 'allow' })
      ]);
      const stoppedDirectory = await api.app.inject({
        method: 'POST',
        url: directoryPath + '/disable',
        headers: { cookie: owner.cookie },
        payload: { expectedControlVersion: directoryBundle.installation.controlVersion }
      });
      expect(stoppedDirectory.statusCode, stoppedDirectory.body).toBe(200);
      await expect(
        invoke('organization.people.search', { query: 'Directory', limit: 20, offset: 0 })
      ).rejects.toThrow('capability_permission_denied');
      const resumedDirectory = await api.app.inject({
        method: 'POST',
        url: directoryPath + '/enable',
        headers: { cookie: owner.cookie },
        payload: { expectedControlVersion: stoppedDirectory.json().controlVersion }
      });
      expect(resumedDirectory.statusCode, resumedDirectory.body).toBe(200);
      expect(
        (await invoke('organization.people.search', { query: 'Directory', limit: 20, offset: 0 }))
          .items
      ).toHaveLength(1);
      await pool.query(
        `UPDATE capability_enterprise_policies SET allow_persistent=false,revision=revision+1,updated_by=$2 WHERE tenant_id=$1 AND capability='organization.people.search'`,
        [tenantId, memberId]
      );
      const taskOnlyOffer = (await permissions.offer(run, 'organization.people.search', {}))!;
      expect(taskOnlyOffer).toMatchObject({ accountAuthorized: false, canRemember: false });
      // The installation still permits this task, but cannot create a persistent grant.
      expect(await permissions.allows(auth, taskOnlyOffer, run)).toBe(true);
      await pool.query(
        "UPDATE capability_enterprise_policies SET allow_use=false,revision=revision+1 WHERE tenant_id=$1 AND capability='organization.people.search'",
        [tenantId]
      );
      expect(await permissions.offer(run, 'organization.people.search', {})).toBeNull();
      expect(await permissions.allows(auth, taskOnlyOffer, run)).toBe(false);
      expect(
        (await readCatalog()).capabilities.find(
          (c: { id: string }) => c.id === 'organization.people.search'
        ).enabled
      ).toBe(false);
      expect((await switchUse('organization.people.search', true, 1)).statusCode).toBe(410);
      await expect(
        invoke('organization.people.search', { query: 'Directory', limit: 20, offset: 0 })
      ).rejects.toThrow('capability_permission_denied');
      expect((await invoke('knowledge.search', request)).searchedBaseIds).toHaveLength(20);
      // A general tool grant covers different calls and sessions, but not schema changes or off.
      await allow('workflow-authoring.create');
      run.input.approvalMode = 'always_ask';
      const general = createRunToolApprovalPolicy(
        { getRun: async () => run },
        { waiver: async () => null },
        dynamic
      );
      expect(
        (
          await general({
            runId: run.id,
            tenantId: run.tenantId,
            capabilityId: 'workflow-authoring.create',
            arguments: { displayName: 'New workflow' },
            sideEffect: 'idempotent',
            signal: new AbortController().signal
          })
        ).kind
      ).toBe('ask');
      const generalOffer = (await dynamic.offer(run, 'workflow-authoring.create', {
        displayName: 'Different workflow'
      }))!;
      expect(await dynamic.allows(auth, generalOffer)).toBe(true);
      const changed = new CapabilityPermissions(pool, () =>
        catalogue.capabilities.map((c: { id: string }) =>
          c.id === 'workflow-authoring.create'
            ? { ...c, schema: { type: 'object', properties: { changed: { type: 'string' } } } }
            : c
        )
      );
      const changedOffer = (await changed.offer(run, 'workflow-authoring.create', {}))!;
      expect(changedOffer.accountAuthorized).toBe(false);
      expect(await changed.allows(auth, changedOffer)).toBe(false);
      await dynamic.setEnabled(auth, 'workflow-authoring.create', false, 1);
      expect(await dynamic.allows(auth, generalOffer)).toBe(false);
      await expect(
        dynamic.assertCall(run, 'workflow-authoring.create', {}, newEntityId())
      ).rejects.toThrow('capability_permission_denied');
      await pool.query('UPDATE agent_runs SET barrier=$2 WHERE id=$1', [run.id, { active: true }]);
      await expect(invoke('knowledge.search', request)).rejects.toThrow('permission_request_stale');
      // A plugin uses the same catalogue, switch and dispatch policy as built-ins.
      const extensionTool = {
        name: 'example-plugin.search',
        description: 'Search owned records',
        parameters: { type: 'object' as const, properties: {}, additionalProperties: false },
        executionPin: { capability: 'plugin.example', operation: 'search' },
        sideEffect: 'none' as const,
        output: { schema: { type: 'object' as const }, render: () => [] },
        execute: async () => ({ ok: true })
      };
      const removeExtension = api.runtime.harness.registerCapabilityPlugin({
        provider: { id: 'example-plugin', name: '隔离测试插件', kind: 'plugin' },
        tools: [extensionTool]
      });
      const pluginPermissions = new CapabilityPermissions(
        pool,
        api.runtime.harness.capabilityCatalog.list
      );
      const pluginRun: RunRecord = {
        ...run,
        barrier: { active: false, reason: null, targetCheckpointId: null }
      };
      const pluginPolicy = createRunToolApprovalPolicy(
        { getRun: async () => pluginRun },
        { waiver: async () => null },
        pluginPermissions
      );
      const pluginInput = {
        runId: run.id,
        tenantId: run.tenantId,
        toolName: extensionTool.name,
        capabilityId: 'plugin.example',
        toolOperation: 'search',
        toolSchema: extensionTool.parameters,
        arguments: {},
        toolArguments: {},
        sideEffect: 'none' as const,
        signal: new AbortController().signal
      };
      try {
        const row = (await readCatalog()).capabilities.find(
          (c: { id: string }) => c.id === extensionTool.name
        );
        expect(row.provider).toEqual({
          id: 'example-plugin',
          name: '隔离测试插件',
          kind: 'plugin'
        });
        expect((await pluginPolicy(pluginInput)).kind).toBe('ask');
        expect((await switchUse(extensionTool.name, true)).statusCode).toBe(410);
        expect((await switchUse(extensionTool.name, false)).statusCode).toBe(410);
        expect((await pluginPolicy(pluginInput)).kind).toBe('ask');
      } finally {
        removeExtension();
      }
      expect(
        (await readCatalog()).capabilities.some((c: { id: string }) => c.id === extensionTool.name)
      ).toBe(false);
      expect((await pluginPolicy(pluginInput)).kind).toBe('deny'); // full_access cannot resurrect an uninstalled plugin

      // Identical public names retain account-scoped contracts and task-selected
      // installation authority through the real API + PostgreSQL grant store.
      const mcpName = 'mcp.scoped-test.server.search';
      const mcpCapability = `plugin.${standardMcpPluginKey('scoped-test', 'server')}`;
      const mcpInstance = (
        subject: { id: string; tenantId: string },
        field: string
      ): InstalledMcpReadyComponent => ({
        tenantId: subject.tenantId,
        installationId: newEntityId(),
        packageKey: 'scoped-test',
        packageDigest: 'revision',
        componentId: 'server',
        componentName: 'Server',
        controlVersion: 1,
        principal: {
          tenantId: subject.tenantId,
          workspaceId: 'default',
          subjectId: subject.id,
          subjectKind: 'user',
          source: 'http-session'
        },
        tools: [
          {
            name: 'search',
            capabilityId: 'fixture:search',
            description: `${field} records`,
            inputSchema: {
              type: 'object',
              properties: { [field]: { type: 'string' } },
              required: [field],
              additionalProperties: false
            }
          }
        ]
      });
      const mineA = mcpInstance(personal, 'query'),
        mineB = mcpInstance(personal, 'term');
      const theirs = mcpInstance(
        { id: stranger.id, tenantId: stranger.tenant_id },
        'privateOtherAccount'
      );
      let instances = [theirs, mineB, mineA];
      const mcpSync = startMcpDshToolSync({
        owner: { readyComponents: () => instances },
        pollMs: 0,
        register: (defs) => api!.runtime.harness.registerCapabilityTools(defs)
      });
      const mcpRunFor = (instance: InstalledMcpReadyComponent): RunRecord => ({
        ...pluginRun,
        binding: {
          principal: run.input.principal!,
          tools: [
            {
              capability: mcpCapability,
              operations: ['search'],
              plugin: {
                installationId: instance.installationId,
                packageKey: instance.packageKey,
                packageDigest: instance.packageDigest,
                installationControlVersion: instance.controlVersion,
                provider: {
                  kind: 'package',
                  protocol: 'mcp',
                  sourceId: instance.installationId,
                  sourceRevisionId: instance.componentId
                }
              }
            }
          ]
        } as unknown as NonNullable<RunRecord['binding']>
      });
      let mcpRun = mcpRunFor(mineA);
      const mcpPolicy = createRunToolApprovalPolicy(
        { getRun: async () => mcpRun },
        { waiver: async () => null },
        pluginPermissions
      );
      const checkInstance = (instance: InstalledMcpReadyComponent) => {
        mcpRun = mcpRunFor(instance);
        return mcpPolicy({
          ...pluginInput,
          toolName: mcpName,
          capabilityId: mcpCapability,
          toolSchema: instance.tools[0]!.inputSchema,
          sideEffect: 'external-unknown'
        });
      };
      try {
        const mine = (await readCatalog()).capabilities.filter(
          (c: { id: string }) => c.id === mcpName
        );
        expect(mine).toHaveLength(1);
        expect(mine[0].instances).toHaveLength(2);
        expect(JSON.stringify(mine)).not.toContain('privateOtherAccount');
        expect((await checkInstance(mineA)).kind).toBe('ask');
        expect((await switchUse(mcpName, true)).statusCode).toBe(410);
        expect((await checkInstance(mineA)).kind).toBe('ask');
        expect((await checkInstance(mineB)).kind).toBe('ask');
        // An account-wide operation switch cannot authorize another account's connection.
        expect((await checkInstance(theirs)).kind).toBe('deny');
        const before = (await readCatalog()).capabilities.find(
          (c: { id: string }) => c.id === mcpName
        );
        instances = [
          mineA,
          mineB,
          {
            ...theirs,
            controlVersion: 7,
            tools: [{ ...theirs.tools[0]!, inputSchema: { type: 'object' } }]
          }
        ];
        mcpSync.resync();
        const after = (await readCatalog()).capabilities.find(
          (c: { id: string }) => c.id === mcpName
        );
        expect(after.definitionDigest).toBe(before.definitionDigest);
        expect(after.enabled).toBe(before.enabled);
        expect((await checkInstance(mineB)).kind).toBe('ask');
        // The switch grants the operation, not a specific connection. Another
        // authorized installation with the same contract needs no duplicate grant.
        const equivalent = { ...mineA, installationId: newEntityId() };
        instances.push(equivalent);
        mcpSync.resync();
        expect((await checkInstance(equivalent)).kind).toBe('ask');
        // Reject a schema change under the same pinned revision.
        const changed = {
          ...mineB,
          tools: [
            {
              ...mineB.tools[0]!,
              inputSchema: { type: 'object', properties: { changed: { type: 'boolean' } } }
            }
          ]
        };
        instances = [mineA, changed];
        mcpSync.resync();
        expect((await checkInstance(changed)).kind).toBe('deny');
        expect((await checkInstance(mineA)).kind).toBe('ask');
        expect((await switchUse(mcpName, false)).statusCode).toBe(410);
        instances = instances.filter(
          (instance) => instance.installationId !== mineA.installationId
        );
        mcpSync.resync();
        expect((await checkInstance(mineA)).kind).toBe('deny');
        const onlyOther = [theirs];
        instances = onlyOther;
        mcpSync.resync();
        expect(
          (await readCatalog()).capabilities.some((c: { id: string }) => c.id === mcpName)
        ).toBe(false);
        expect((await switchUse(mcpName, true)).statusCode).toBe(410);
      } finally {
        mcpSync.stop();
      }

      // Batch writes share one transaction, including audit events.
      const batchEndpoint = '/api/v1/account/capability-settings/batch';
      const batchIds = ['knowledge.bases.search', 'knowledge.search'];
      const itemsFor = async () =>
        (await readCatalog()).capabilities
          .filter((c: { id: string }) => batchIds.includes(c.id))
          .map((c: { id: string; settingsRevision: number; definitionDigest: string }) => ({
            capability: c.id,
            revision: c.settingsRevision,
            definitionDigest: c.definitionDigest
          }));
      const batchWrite = (
        items: { capability: string; revision: number; definitionDigest: string }[],
        enabled: boolean,
        cookie = owner.cookie
      ) =>
        api!.app.inject({
          method: 'POST',
          url: batchEndpoint,
          headers: { cookie },
          payload: { items, enabled }
        });
      expect((await batchWrite(await itemsFor(), false)).statusCode).toBe(200);
      const offItems = await itemsFor();
      const auditCount = async () =>
        Number(
          (
            await pool.query(
              'SELECT count(*) FROM account_capability_setting_events WHERE account_id=$1',
              [owner.account_id]
            )
          ).rows[0].count
        );
      const beforeFailure = await auditCount();
      // The second update conflicts after the first has written; neither persists.
      expect(
        (
          await batchWrite(
            offItems.map((i: { capability: string; revision: number; definitionDigest: string }) =>
              i.capability === 'knowledge.search' ? { ...i, revision: 0 } : i
            ),
            true
          )
        ).statusCode
      ).toBe(409);
      expect(await itemsFor()).toEqual(offItems);
      expect(await auditCount()).toBe(beforeFailure);
      expect(
        (await readCatalog()).capabilities
          .filter((c: { id: string }) => batchIds.includes(c.id))
          .every((c: { enabled: boolean }) => !c.enabled)
      ).toBe(true);
      // A provider-managed operation rejects the entire legacy settings batch.
      expect(
        (
          await batchWrite(
            [
              ...offItems,
              {
                capability: 'organization.people.search',
                revision: 1,
                definitionDigest: (await readCatalog()).capabilities.find(
                  (c: { id: string }) => c.id === 'organization.people.search'
                ).definitionDigest
              }
            ],
            true
          )
        ).statusCode
      ).toBe(410);
      expect(await itemsFor()).toEqual(offItems);
      expect(await auditCount()).toBe(beforeFailure);
      expect(
        (
          await batchWrite(
            offItems.map(
              (item: { capability: string; revision: number; definitionDigest: string }) => ({
                ...item,
                definitionDigest: '0'.repeat(64)
              })
            ),
            true
          )
        ).statusCode
      ).toBe(409);
      expect(await itemsFor()).toEqual(offItems);
      expect((await batchWrite([offItems[0], offItems[0]], true)).statusCode).toBe(400);
      expect((await batchWrite([], true)).statusCode).toBe(400);
      expect((await batchWrite(offItems, true, stranger.cookie)).statusCode).toBe(409);
      expect(await itemsFor()).toEqual(offItems);
      // Competing submissions cannot partially overwrite one another.
      const races = await Promise.all([batchWrite(offItems, true), batchWrite(offItems, true)]);
      expect(races.map((r) => r.statusCode).sort()).toEqual([200, 409]);
      expect(await auditCount()).toBe(beforeFailure + 2);
      expect(
        (await readCatalog()).capabilities
          .filter((c: { id: string }) => batchIds.includes(c.id))
          .every((c: { enabled: boolean }) => c.enabled)
      ).toBe(true);
      expect((await batchWrite(await itemsFor(), false)).statusCode).toBe(200);
      expect(
        (await readCatalog()).capabilities
          .filter((c: { id: string }) => batchIds.includes(c.id))
          .every((c: { enabled: boolean }) => !c.enabled)
      ).toBe(true);
      // No pool reads while holding the transaction client: max=1 must work too.
      const singlePool = createPool({ ...database, maxConnections: 1 }, () => {});
      try {
        const single = new CapabilityPermissions(singlePool);
        const items = (await itemsFor()).map((item: { capability: string; revision: number }) => ({
          ...item,
          definitionDigest: permissionDigest(single.definition(item.capability))
        }));
        const client = await singlePool.connect();
        const statements = vi.spyOn(client, 'query');
        client.release();
        const result = await single.setEnabledBatch(auth, items, true);
        expect(
          statements.mock.calls.filter(([sql]) =>
            String(sql).includes('INSERT INTO account_capability_settings')
          )
        ).toHaveLength(1);
        expect(
          statements.mock.calls.filter(([sql]) =>
            String(sql).includes('INSERT INTO account_capability_setting_events')
          )
        ).toHaveLength(1);
        statements.mockRestore();
        expect(result.changes).toHaveLength(2);
        expect(result.changes.every((c) => c.enabled)).toBe(true);
        const settings = await single.contextsFor(auth, batchIds);
        expect([...settings.capabilities.values()].every((c) => c.enabled)).toBe(true);
      } finally {
        await singlePool.end();
      }
      const resetCapability = 'knowledge.search';
      const setting = await permissions.contexts(auth, resetCapability);
      const resetItem = {
        capability: resetCapability,
        revision: setting.settingsRevision,
        definitionDigest: permissionDigest(permissions.definition(resetCapability))
      };
      const reset = await permissions.setMode(auth, resetItem, 'unset');
      expect(reset.changes[0]).toMatchObject({
        enabled: false,
        mode: 'unset',
        revision: resetItem.revision + 1
      });
      const offerAfterReset = await permissions.offer(run, resetCapability, {});
      expect(offerAfterReset).not.toBeNull();
      expect(await permissions.allows(auth, offerAfterReset!, run)).toBe(false);
      await expect(permissions.setMode(auth, resetItem, 'allow')).rejects.toThrow(
        'capability_setting_conflict'
      );
      expect(
        (
          await pool.query(
            'SELECT mode,revision,authorization_scope FROM account_capability_setting_events WHERE account_id=$1 AND capability=$2 ORDER BY revision DESC LIMIT 1',
            [owner.account_id, resetCapability]
          )
        ).rows[0]
      ).toMatchObject({
        mode: 'unset',
        revision: resetItem.revision + 1,
        authorization_scope: null
      });
    } finally {
      await api?.app.close();
      await dropTestSchema(pool, schema);
      await pool.end();
      rmSync(directory, { recursive: true, force: true });
    }
  }, 120_000);
});
