import {
  boundedTestDatabase,
  dropTestSchema,
  migrateTestSchema
} from './helpers/bounded-test-database.js';
import { withRetiredTables } from './helpers/retired-execution/historical-schema.js';
import { Context } from '@keeco/cordis';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import {
  AgentLifecycleService,
  CandidateConfigurationService,
  CandidatePluginResolutionService,
  SqlAgentPlatformStore
} from '@keeco/agent-platform';
import { PgRunStore } from '@keeco/agent-runtime';
import {
  CollaborationService,
  PgCollaborationStore,
  approvalDecisionDigest
} from './helpers/retired-collaboration/index.js';
import { configSchema, loadConfig } from '@keeco/config';
import { createModelProviderFetch } from '@keeco/model-gateway';
import { composeExecutionWorker } from '@keeco/execution-plane';
import { pgPluginPlatformStore } from '@keeco/plugin-platform';
import { SqlInstalledMcpStore } from '@keeco/protocol-mcp';
import { StandardMcpPluginCatalog } from '../apps/api/src/standard-mcp-catalog.js';
import { pgPluginOwner } from '@keeco/identity';
import { createPool, postgresEngine } from '@keeco/storage';
import { describe, expect, it } from 'vitest';
import { buildApp } from '../apps/api/src/app.js';
import { publishedAgentResolverOf } from './helpers/collaboration-agents.js';
import { loopbackPeer } from './fixtures/mcp-installed/helpers.js';
import { cordisOfficeMount } from './helpers/cordis-office-mount.js';
import { permissionControl } from './helpers/permission-policy.js';

const configPath = resolve(process.env.KEECO_TEST_DATABASE_CONFIG ?? '.local/test-database.yaml');
const describePg = existsSync(configPath) ? describe : describe.skip;
const pluginSchema = 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json';
const mcpSchema = 'https://agent-plugins.org/schemas/1.0.0/mcp.schema.json';

describePg('published Agent + installed MCP + independent worker (PostgreSQL)', () => {
  it('executes a pinned Agent plugin and settles cancellation and failures across worker rotation', async () => {
    const loaded = await loadConfig(configPath);
    if (!loaded.database) throw new Error('Integration database is not configured');
    const schema = `agent_mcp_worker_${randomBytes(8).toString('hex')}`;
    const database = boundedTestDatabase(loaded.database, schema);
    const current = createPool(database, () => undefined);
    const historical = await withRetiredTables(database, configSchema.parse({}).runtime.authority);
    const pool = historical.reader;
    const artifactDir = mkdtempSync(resolve(tmpdir(), 'keeco-agent-mcp-'));
    const peer = await loopbackPeer();
    const modelRequests: Record<string, unknown>[] = [];
    const modelServer = createServer(async (request, response) => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
      modelRequests.push(body);
      const toolReply = (body['messages'] as { role: string; content: string }[] | undefined)?.find(
        (message) => message.role === 'tool'
      );
      if (JSON.stringify(body['messages']).includes('force model failure')) {
        // This case asserts a terminal provider refusal; transient 503s now retry.
        response.writeHead(400, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ error: 'Fixture model failure' }));
        return;
      }
      const failTool = JSON.stringify(body['messages']).includes('force tool failure');
      const observedToolError = failTool && toolReply?.content.includes('remote tool error');
      if (toolReply && !toolReply.content.includes('from-model') && !observedToolError) {
        response.writeHead(400, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ error: 'MCP result did not reach the model' }));
        return;
      }
      const tool = (body['tools'] as { function: { name: string } }[] | undefined)?.[0];
      const hangTool = JSON.stringify(body['messages']).includes('hang after approval');
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(
        JSON.stringify({
          choices: [
            !toolReply
              ? {
                  finish_reason: 'tool_calls',
                  message: {
                    role: 'assistant',
                    content: null,
                    tool_calls: [
                      {
                        id: 'call_mcp_echo',
                        type: 'function',
                        function: {
                          name: tool?.function.name,
                          arguments: JSON.stringify({
                            operation: failTool ? 'error' : hangTool ? 'hang' : 'echo',
                            arguments: { value: 'from-model' }
                          })
                        }
                      }
                    ]
                  }
                }
              : {
                  finish_reason: 'stop',
                  message: {
                    role: 'assistant',
                    content: observedToolError
                      ? 'MCP tool reported remote tool error; no successful result.'
                      : 'MCP round trip complete.'
                  }
                }
          ],
          usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 }
        })
      );
    });
    let api: Awaited<ReturnType<typeof buildApp>> | undefined;
    let worker: Awaited<ReturnType<typeof composeExecutionWorker>> | undefined;
    try {
      await migrateTestSchema(current, schema);
      await new Promise<void>((done) => modelServer.listen(0, '127.0.0.1', done));
      const baseUrl = `http://127.0.0.1:${(modelServer.address() as AddressInfo).port}/v1`;
      const config = configSchema.parse({
        database,
        artifacts: { directory: artifactDir },
        secrets: { masterKey: 'AQIDBAUGBwgJCgsMDQ4PEBESExQVFhcYGRobHB0eHyA=' },
        logging: { level: 'silent' }
      });
      api = await buildApp(config, {
        modelProviderFetch: createModelProviderFetch({ allowPrivate: true })
      });
      const call = async (
        method: 'GET' | 'POST',
        url: string,
        cookie: string,
        payload?: Record<string, unknown>
      ) => {
        const result = await api!.app.inject({
          method,
          url,
          headers: { cookie, origin: 'http://localhost' },
          ...(payload === undefined ? {} : { payload })
        });
        expect(result.statusCode, `${method} ${url}: ${result.body}`).toBeLessThan(300);
        return result.json();
      };
      const registered = await api.app.inject({
        method: 'POST',
        url: '/api/v1/auth/register',
        payload: {
          email: 'agent-mcp-worker@example.test',
          password: 'agent-mcp-worker-password-123'
        }
      });
      expect(registered.statusCode, registered.body).toBe(201);
      const rawCookie = registered.headers['set-cookie'];
      const cookie = (Array.isArray(rawCookie) ? rawCookie[0] : rawCookie)?.split(';')[0];
      if (!cookie) throw new Error('Registration did not create a session');
      const me = await call('GET', '/api/v1/me', cookie);
      const imported = await call('POST', '/api/v1/standard-plugins/imports', cookie, {
        idempotencyKey: 'agent-mcp-import',
        files: [
          {
            path: 'plugin.json',
            contentBase64: Buffer.from(
              JSON.stringify({ $schema: pluginSchema, name: 'agent-mcp-probe', version: '1.0.0' })
            ).toString('base64')
          },
          {
            path: 'mcp.json',
            contentBase64: Buffer.from(
              JSON.stringify({
                $schema: mcpSchema,
                mcpServers: { remote: { type: 'streamable-http', url: peer.url } }
              })
            ).toString('base64')
          }
        ]
      });
      const installation = await call('POST', '/api/v1/standard-plugins/installations', cookie, {
        packageId: imported.revision.packageId,
        idempotencyKey: 'agent-mcp-install'
      });
      await call('POST', '/api/v1/mcp/approvals', cookie, {
        installationId: installation.id,
        componentId: 'mcp:remote',
        packageDigest: imported.revision.digest,
        expectedRevision: null,
        url: peer.url,
        addresses: ['127.0.0.1'],
        allowPrivateNetwork: true,
        tools: ['whoami', 'echo', 'error', 'hang'],
        headers: {}
      });
      await call(
        'POST',
        `/api/v1/standard-plugins/installations/${installation.id}/enable`,
        cookie,
        {
          expectedControlVersion: installation.controlVersion
        }
      );
      // Ordinary MCP integrations must stay out of the Cordis catalog. This
      // fixture seals a historical MCP pin through the protocol adapter so
      // worker recovery of existing published Agents remains covered.
      const visiblePlugins = (await call('GET', '/api/self/v1/plugins', cookie)).data;
      expect(
        visiblePlugins.some(
          (p: { installationHandle: string }) => p.installationHandle === installation.id
        )
      ).toBe(false);
      const installedStore = new SqlInstalledMcpStore(postgresEngine(pool, { detached: true }));
      // enable above awaited activation by this API instance; capture only
      // those ready bindings, never infer ownership for arbitrary DB rows.
      const activated = await installedStore.transact(me.tenantId, (state) =>
        state.bindings
          .filter(
            (binding) =>
              binding.context.installationId === installation.id && binding.state === 'ready'
          )
          .map((binding) => binding.id)
      );
      expect(activated).toHaveLength(1);
      const legacyCatalog = new StandardMcpPluginCatalog({
        standard: pgPluginPlatformStore(pool, (tenantId) => pgPluginOwner(pool, tenantId)),
        installed: installedStore,
        isOwnedReady: (id) => activated.includes(id)
      });
      const [plugin] = await legacyCatalog.listPlugins(
        { tenantId: me.tenantId, userId: me.id, workspaceIds: [], includeAllScopes: false },
        0
      );
      if (!plugin) throw new Error('Activated legacy MCP pin was not available');
      expect(plugin.operations).toContain('echo');

      const provider = (
        await call('POST', '/api/v1/model-providers?scope=own', cookie, {
          providerKey: 'worker-loopback',
          name: 'Worker loopback',
          baseUrl,
          apiKey: 'fixture-model-secret'
        })
      ).data;
      const model = (
        await call('POST', '/api/v1/models?scope=own', cookie, {
          providerId: provider.id,
          modelId: 'agent-mcp-model',
          upstreamModelId: 'agent-mcp-upstream',
          name: 'Agent MCP model'
        })
      ).data;
      const modelRevision = await call(
        'POST',
        `/api/v1/models/${model.id}/publication-revisions`,
        cookie,
        {}
      );
      const agent = await call('POST', '/api/v1/agents', cookie, {
        name: 'Agent MCP worker',
        spec: {
          apiVersion: 'agent.tlaic.io/v1alpha1',
          kind: 'Agent',
          metadata: { key: 'agent-mcp-worker', name: 'Agent MCP worker' },
          instructions: { system: 'Use the echo tool before answering.' },
          executionRequirements: {
            networkPolicy: 'isolated',
            deploymentTarget: 'platform',
            sandboxProvider: ''
          },
          dependencyRequirements: [
            { id: 'chat', kind: 'model', revisionDigest: modelRevision.revisionDigest },
            {
              id: plugin.pluginKey,
              kind: 'plugin',
              revisionDigest: plugin.definitionRevisionDigest
            }
          ],
          pluginBindings: [
            {
              id: 'binding-echo',
              pluginDependencyId: plugin.pluginKey,
              operations: ['echo', 'error', 'hang']
            }
          ],
          graph: { nodes: [], controlEdges: [] },
          triggerContract: { triggers: [{ id: 'chat', kind: 'conversation' }] }
        }
      });
      const construction = await call(
        'POST',
        `/api/v1/agents/construction-runs?agentId=${agent.id}`,
        cookie,
        {
          expectedDraftVersion: 1,
          idempotencyKey: 'agent-mcp-build',
          source: { kind: 'native', version: 'native/v1', native: {} }
        }
      );
      const candidateId = construction.candidateId as string;
      await new CandidatePluginResolutionService(
        new SqlAgentPlatformStore(postgresEngine(pool, { detached: true }), {
          personalDataOwner: 'accountId'
        }),
        {
          packageSources: legacyCatalog,
          binder: legacyCatalog
        }
      ).resolveCandidatePlugins(
        { tenantId: me.tenantId, userId: me.id },
        {
          agentId: agent.id,
          candidateId,
          selections: [
            {
              bindingId: 'binding-echo',
              package: {
                installationHandle: plugin.installationHandle,
                projectionDigest: plugin.projectionDigest,
                componentKey: plugin.componentKey,
                definitionRevisionDigest: plugin.definitionRevisionDigest
              }
            }
          ]
        }
      );
      const base = `/api/v1/agents/candidates`;
      const validation = await call(
        'POST',
        `${base}/validations?agentId=${agent.id}&candidateId=${candidateId}`,
        cookie,
        {}
      );
      expect(validation.every((row: { result: string }) => row.result === 'passed')).toBe(true);
      const admitted = await call(
        'POST',
        `${base}/admission-decisions?agentId=${agent.id}&candidateId=${candidateId}`,
        cookie,
        {}
      );
      const refused = await api.app.inject({
        method: 'POST',
        url: `/api/v1/agents/releases?agentId=${agent.id}`,
        headers: { cookie, origin: 'http://localhost' },
        payload: { revisionId: admitted.revision.id, channel: 'stable' }
      });
      expect(refused.statusCode, refused.body).toBe(403);
      expect(refused.json().error.code).toBe('agent_admission_forbidden');
      const personal = await call('POST', '/api/v1/agents/personal-use-activation', cookie, {
        agentId: agent.id,
        revisionId: admitted.revision.id
      });
      expect(personal.release.audience).toBe('personal');
      const configuration = await call(
        'POST',
        `${base}/configuration-resolution?agentId=${agent.id}&candidateId=${candidateId}`,
        cookie,
        {}
      );
      expect(configuration.plugins).toHaveLength(1);
      expect(configuration.models).toHaveLength(1);

      await api.app.close();
      api = undefined;
      worker = await composeExecutionWorker({
        permissionControl,
        modelProviderFetch: createModelProviderFetch({ allowPrivate: true }),
        context: new Context(),
        config,
        mountOffice: cordisOfficeMount()
      });
      await worker.runOnce(); // recover the API-owned MCP binding before run admission
      const collaborationStore = new PgCollaborationStore(pool);
      const runs = new PgRunStore(pool);
      let collab = new CollaborationService({
        store: collaborationStore,
        runs: worker.service,
        runLedger: runs,
        scope: { tenantId: me.tenantId, workspaceId: config.runtime.workspaceId },
        publishedAgents: publishedAgentResolverOf(
          new AgentLifecycleService(
            new SqlAgentPlatformStore(postgresEngine(pool, { detached: true }), {
              personalDataOwner: 'accountId'
            })
          ),
          new CandidateConfigurationService(
            new SqlAgentPlatformStore(postgresEngine(pool, { detached: true }), {
              personalDataOwner: 'accountId'
            })
          )
        )
      });
      // Retryable provider failures have durable retry timestamps; convergence
      // is clock-based, not guaranteed after an arbitrary number of fast passes.
      const waitForRun = async (
        runId: string,
        matches: (run: NonNullable<Awaited<ReturnType<typeof collab.reconcile>>>) => boolean
      ) => {
        await expect
          .poll(
            async () => {
              await worker!.runOnce();
              const current = await collab.reconcile(runId);
              if (current !== null && matches(current)) return true;
              return {
                status: current?.status,
                failure: current?.innerRunId
                  ? (await runs.getRun(current.innerRunId))?.failure
                  : null
              };
            },
            { timeout: 15_000, interval: 50 }
          )
          .toBe(true);
        const current = await collab.getOuterRun(runId);
        if (!current) throw new Error('Expected a persisted collaboration run');
        return current;
      };
      const conversation = await collab.createCollaboration({
        kind: 'group',
        purpose: 'general',
        title: 'MCP worker round trip',
        ownerId: me.id
      });
      const principal = { subjectKind: 'user' as const, subjectId: me.id, source: 'http-session' };
      const drafted = await collab.draftPlan({
        collaborationId: conversation.id,
        requestKey: 'agent-mcp-collaboration',
        goal: 'Echo from-model, then answer.',
        agentIds: [agent.id],
        capabilityMode: 'auto',
        plugins: { collaborationPluginIds: [], agentOverrides: [] },
        permissionMode: 'always_ask',
        principal
      });
      expect(drafted.outcome, JSON.stringify(drafted)).toBe('drafted');
      if (drafted.outcome !== 'drafted') throw new Error('Collaboration plan refused');
      expect(drafted.plan.content['pluginCapabilities']).toMatchObject([
        { id: plugin.pluginKey, digest: configuration.plugins[0].providerRevisionDigest }
      ]);
      const submitted = await collab.confirmPlan(
        conversation.id,
        {
          planId: drafted.plan.planId,
          planRevision: drafted.plan.planRevision,
          digest: drafted.plan.digest
        },
        principal
      );
      expect(submitted.outcome, JSON.stringify(submitted)).toBe('confirmed');
      if (submitted.outcome !== 'confirmed') throw new Error('Collaboration confirmation refused');
      expect(submitted.run.branches?.[0]?.tools).toContain(`plugin.${plugin.pluginKey}`);
      const waiting = await waitForRun(submitted.run.id, (run) => Boolean(run.waiting?.nativeCall));
      expect(waiting?.status, JSON.stringify(await collab.getOuterRun(submitted.run.id))).toBe(
        'waiting_input'
      );
      expect(peer.calls).toHaveLength(0);
      if (!waiting?.waiting?.interactionId) throw new Error('Native approval was not projected');
      const interactionId = waiting.waiting.interactionId;
      const decisionKey = 'approve';
      const decision = await collab.decideApproval(submitted.run.id, {
        authorId: me.id,
        approved: true,
        interactionId,
        expectedVersion: waiting.version,
        decisionKey,
        decisionDigest: approvalDecisionDigest({
          runId: submitted.run.id,
          interactionId,
          expectedVersion: waiting.version,
          decisionKey
        })
      });
      expect(decision.outcome).toBe('accepted');
      await waitForRun(submitted.run.id, (run) =>
        ['succeeded', 'failed', 'cancelled'].includes(run.status)
      );
      const settled = await collab.getOuterRun(submitted.run.id);
      expect(settled?.status).toBe('succeeded');
      const innerRun = settled?.innerRunId ? await runs.getRun(settled.innerRunId) : null;
      expect(innerRun?.binding?.tools.map((tool) => tool.capability)).toEqual([
        `plugin.${plugin.pluginKey}`
      ]);
      expect(innerRun?.binding?.tools[0]?.plugin?.resolutionDigest).toBe(
        configuration.plugins[0].resolutionDigest
      );
      const innerCalls = settled?.innerRunId ? await runs.listCalls(settled.innerRunId) : [];
      expect(innerCalls.find((call) => call.kind === 'tool')?.status).toBe('succeeded');
      expect(peer.calls).toContainEqual({ name: 'echo', arguments: { value: 'from-model' } });
      expect(modelRequests).toHaveLength(2);
      expect(JSON.stringify(modelRequests[1]?.['messages'])).toContain('from-model');

      // A new owner instance must be able to resume the exact installation and
      // published Agent pin; the first worker's in-memory MCP session is gone.
      await worker.close();
      worker = await composeExecutionWorker({
        permissionControl,
        modelProviderFetch: createModelProviderFetch({ allowPrivate: true }),
        context: new Context(),
        config,
        mountOffice: cordisOfficeMount()
      });
      await worker.runOnce();
      collab = new CollaborationService({
        store: collaborationStore,
        runs: worker.service,
        runLedger: runs,
        scope: { tenantId: me.tenantId, workspaceId: config.runtime.workspaceId },
        publishedAgents: publishedAgentResolverOf(
          new AgentLifecycleService(
            new SqlAgentPlatformStore(postgresEngine(pool, { detached: true }), {
              personalDataOwner: 'accountId'
            })
          ),
          new CandidateConfigurationService(
            new SqlAgentPlatformStore(postgresEngine(pool, { detached: true }), {
              personalDataOwner: 'accountId'
            })
          )
        )
      });

      const submitAgain = async (requestKey: string, goal: string) => {
        const plan = await collab.draftPlan({
          collaborationId: conversation.id,
          requestKey,
          goal,
          agentIds: [agent.id],
          capabilityMode: 'auto',
          plugins: { collaborationPluginIds: [], agentOverrides: [] },
          permissionMode: 'always_ask',
          principal
        });
        expect(plan.outcome, JSON.stringify(plan)).toBe('drafted');
        if (plan.outcome !== 'drafted') throw new Error('Collaboration plan refused');
        const confirmation = await collab.confirmPlan(
          conversation.id,
          {
            planId: plan.plan.planId,
            planRevision: plan.plan.planRevision,
            digest: plan.plan.digest
          },
          principal
        );
        expect(confirmation.outcome, JSON.stringify(confirmation)).toBe('confirmed');
        if (confirmation.outcome !== 'confirmed')
          throw new Error('Collaboration confirmation refused');
        return confirmation.run;
      };

      const cancelled = await submitAgain('agent-mcp-cancel', 'Echo from-model, then cancel.');
      const cancelWait = await waitForRun(cancelled.id, (run) => Boolean(run.waiting?.nativeCall));
      expect(cancelWait?.status).toBe('waiting_input');
      const cancelResult = await collab.command(cancelled.id, 'cancel');
      expect(cancelResult.outcome).toBe('accepted');
      await waitForRun(cancelled.id, (run) => run.status === 'cancelled');
      expect((await collab.getOuterRun(cancelled.id))?.status).toBe('cancelled');
      expect(peer.calls).toHaveLength(1);

      const inFlight = await submitAgain(
        'agent-mcp-inflight-cancel',
        'Use hang after approval, then cancel.'
      );
      const inFlightWait = await waitForRun(inFlight.id, (run) => Boolean(run.waiting?.nativeCall));
      expect(inFlightWait?.status).toBe('waiting_input');
      if (!inFlightWait?.waiting?.interactionId)
        throw new Error('In-flight tool approval was not projected');
      const inFlightDecisionKey = 'approve';
      const inFlightDecision = await collab.decideApproval(inFlight.id, {
        authorId: me.id,
        approved: true,
        interactionId: inFlightWait.waiting.interactionId,
        expectedVersion: inFlightWait.version,
        decisionKey: inFlightDecisionKey,
        decisionDigest: approvalDecisionDigest({
          runId: inFlight.id,
          interactionId: inFlightWait.waiting.interactionId,
          expectedVersion: inFlightWait.version,
          decisionKey: inFlightDecisionKey
        })
      });
      expect(inFlightDecision.outcome).toBe('accepted');
      const dispatching = worker.runOnce();
      for (let tick = 0; tick < 1_000 && !peer.calls.some((call) => call.name === 'hang'); tick++)
        await new Promise((resolve) => setTimeout(resolve, 5));
      expect(peer.calls.filter((call) => call.name === 'hang')).toHaveLength(1);
      const inFlightCancel = await collab.command(inFlight.id, 'cancel');
      expect(inFlightCancel.outcome).toBe('accepted');
      await dispatching;
      await waitForRun(inFlight.id, (run) => run.status === 'cancelled');
      const inFlightSettled = await collab.getOuterRun(inFlight.id);
      expect(inFlightSettled?.status).toBe('cancelled');
      const inFlightCalls = inFlightSettled?.innerRunId
        ? await runs.listCalls(inFlightSettled.innerRunId)
        : [];
      expect(inFlightCalls.filter((call) => call.kind === 'tool')).toHaveLength(1);
      expect(inFlightCalls.find((call) => call.kind === 'tool')?.status).toBe('unknown');
      expect(peer.calls.filter((call) => call.name === 'hang')).toHaveLength(1);

      const failed = await submitAgain('agent-mcp-model-failure', 'force model failure');
      await waitForRun(failed.id, (run) => run.status === 'failed');
      expect((await collab.getOuterRun(failed.id))?.status).toBe('failed');
      expect(peer.calls).toHaveLength(2);

      const toolFailed = await submitAgain('agent-mcp-tool-failure', 'force tool failure');
      const toolWait = await waitForRun(toolFailed.id, (run) => Boolean(run.waiting?.nativeCall));
      expect(toolWait?.status).toBe('waiting_input');
      if (!toolWait?.waiting?.interactionId) throw new Error('Tool approval was not projected');
      const toolDecisionKey = 'approve';
      const toolDecision = await collab.decideApproval(toolFailed.id, {
        authorId: me.id,
        approved: true,
        interactionId: toolWait.waiting.interactionId,
        expectedVersion: toolWait.version,
        decisionKey: toolDecisionKey,
        decisionDigest: approvalDecisionDigest({
          runId: toolFailed.id,
          interactionId: toolWait.waiting.interactionId,
          expectedVersion: toolWait.version,
          decisionKey: toolDecisionKey
        })
      });
      expect(toolDecision.outcome, JSON.stringify(toolDecision)).toBe('accepted');
      // MCP isError is an observed tool result, not a transport failure. The
      // model receives it and reports the failure without inventing success or
      // replaying the remote effect.
      const toolErrorObserved = await waitForRun(
        toolFailed.id,
        (run) => run.status === 'succeeded'
      );
      if (!toolErrorObserved.innerRunId) throw new Error('Expected the real execution run');
      const toolErrorRun = await runs.getRun(toolErrorObserved.innerRunId);
      expect(JSON.stringify(toolErrorRun?.output)).toContain(
        'remote tool error; no successful result'
      );
      const errorCalls = (await runs.listCalls(toolErrorObserved.innerRunId)).filter(
        (call) => call.kind === 'tool'
      );
      expect(errorCalls).toHaveLength(1);
      expect(errorCalls[0]).toMatchObject({
        status: 'succeeded',
        result: { state: 'tool-error', isError: true, sendAttempts: 1 }
      });
      expect(peer.calls.filter((call) => call.name === 'error')).toHaveLength(1);

      // An unobserved remote effect remains fenced even after another worker
      // takes over the MCP installation; recovery must not resend tools/call.
      await worker.close();
      worker = await composeExecutionWorker({
        permissionControl,
        modelProviderFetch: createModelProviderFetch({ allowPrivate: true }),
        context: new Context(),
        config,
        mountOffice: cordisOfficeMount()
      });
      await worker.runOnce();
      expect(peer.calls.filter((call) => call.name === 'hang')).toHaveLength(1);
      expect((await collaborationStore.getOuterRun(inFlight.id))?.status).toBe('cancelled');
    } finally {
      await worker?.close();
      await api?.app.close();
      await peer.close();
      modelServer.closeAllConnections();
      await new Promise<void>((done) => modelServer.close(() => done()));
      await historical.close();
      await dropTestSchema(current, schema);
      await current.end();
      rmSync(artifactDir, { recursive: true, force: true });
    }
  }, 120_000);
});
