import { recordedResultFacts } from '@keeco/plugins/composition/recorded-results';
import { cordisOfficeMount } from './helpers/cordis-office-mount.js';
import {
  boundedTestDatabase,
  dropTestSchema,
  migrateTestSchema
} from './helpers/bounded-test-database.js';
import { Context } from '@keeco/cordis';
import { recordApprovalFixture } from './helpers/approved-agent-fixture.js';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { configSchema, loadConfig } from '@keeco/config';
import { createPool, postgresEngine } from '@keeco/storage';
import {
  SkillService,
  SqlSkillStore,
  SkillPublicationService,
  SqlSkillPublicationStore
} from '@keeco/skills';
import {
  AgentAuthoringService,
  AgentLifecycleService,
  newCandidateConfigurationResolution,
  SqlAgentPlatformStore
} from '@keeco/agent-platform';
import { composeExecutionWorker, createAgentRunSessionExecutionPort } from '@keeco/execution-plane';
import {
  PgSessionAdmission,
  SessionService,
  SessionDelegation,
  PgSessionDelegationStore
} from '@keeco/session';
import {
  GatewaySecurityPolicyService,
  createModelProviderFetch,
  type ContextBudgetPolicy
} from '@keeco/model-gateway';
import { PgRunStore, referenceOfRun } from '@keeco/agent-runtime';
import { buildApp } from '../apps/api/src/app.js';
import { logPgFailures } from './helpers/log-pg-failures.js';

// The host reports a database failure by code only; name the statement behind it.
logPgFailures();

const describePg = existsSync(process.env.KEECO_TEST_DATABASE_CONFIG ?? '.local/test-database.yaml')
  ? describe
  : describe.skip;
const digest = `sha256:${'a'.repeat(64)}`;
async function until(check: () => Promise<true | string>) {
  const started = performance.now();
  for (;;) {
    const result = await check();
    if (result === true) return;
    const elapsed = Math.round(performance.now() - started);
    if (elapsed >= 15_000)
      throw new Error(`Execution did not converge after ${elapsed}ms: ${result}`);
    await new Promise((done) => setTimeout(done, 50));
  }
}
describePg('production API and worker execution composition', () => {
  it.each([
    { countingEnabled: false, strategy: 'office-history-v3', providerCounting: false },
    { countingEnabled: true, strategy: 'office-combined-v2', providerCounting: false },
    { countingEnabled: true, strategy: 'working-set-v1', providerCounting: false },
    { countingEnabled: true, strategy: 'working-set-v1', providerCounting: true }
  ])(
    'runs personal API and worker assemblies with $strategy, counting=$countingEnabled, provider=$providerCounting',
    async ({ countingEnabled, strategy, providerCounting }) => {
      const loaded = await loadConfig(
        process.env.KEECO_TEST_DATABASE_CONFIG ?? '.local/test-database.yaml'
      );
      if (!loaded.database) throw new Error('Integration database required');
      const schema = `wiring_${randomBytes(8).toString('hex')}`;
      const directory = await mkdtemp(join(tmpdir(), 'keeco-production-wiring-'));
      const database = boundedTestDatabase(loaded.database, schema);
      const pool = createPool(database, () => {}, configSchema.parse({}).runtime.authority);
      const requests: string[] = [];
      const countedInputs: string[] = [];
      let exceedCapacity = false;
      const modelOutputCapacity = 128;
      const plannedOutputReserve = 20;
      const contextBudget: ContextBudgetPolicy = {
        reservedOutputTokens: plannedOutputReserve,
        counter: {
          execution: 'local',
          async count({ model, input }) {
            expect(model).toMatchObject({
              upstreamModelId: 'fixture',
              protocol: 'openai.chat',
              contextWindowTokens: 4096
            });
            countedInputs.push(JSON.stringify(input));
            return {
              method: 'fixture-only',
              version: '1',
              scope: 'provider-input',
              lowerBound: exceedCapacity ? 5000 : 10,
              upperBound: exceedCapacity ? 5000 : 10
            };
          }
        }
      };
      const budgetOptions = countingEnabled && !providerCounting ? { contextBudget } : {};
      const provider = createServer(async (request, response) => {
        let body = '';
        for await (const chunk of request) body += String(chunk);
        response.setHeader('content-type', 'application/json');
        if (request.url?.endsWith('/input_tokens')) {
          countedInputs.push(body);
          response.end(
            JSON.stringify({
              input_tokens: exceedCapacity ? 5000 : 10,
              object: 'response.input_tokens'
            })
          );
          return;
        }
        requests.push(body);
        const parsed = JSON.parse(body) as {
          tools?: { name?: string; function?: { name: string } }[];
        };
        const finish = parsed.tools?.find((tool) =>
          ['agent_finish', 'agent.finish'].includes(tool.function?.name ?? tool.name ?? '')
        );
        const message = finish
          ? {
              role: 'assistant',
              content: null,
              tool_calls: [
                {
                  id: 'finish-request',
                  type: 'function',
                  function: {
                    name: finish.function?.name ?? finish.name!,
                    arguments: JSON.stringify({ status: 'completed', summary: 'confirmed' })
                  }
                }
              ]
            }
          : { role: 'assistant', content: 'confirmed' };
        if (providerCounting) {
          response.end(
            JSON.stringify({
              status: 'completed',
              output: finish
                ? [
                    {
                      type: 'function_call',
                      call_id: 'finish-request',
                      name: finish.name,
                      arguments: JSON.stringify({ status: 'completed', summary: 'confirmed' })
                    }
                  ]
                : [
                    {
                      type: 'message',
                      role: 'assistant',
                      content: [{ type: 'output_text', text: 'confirmed' }]
                    }
                  ],
              usage: { input_tokens: 10, output_tokens: 2, total_tokens: 12 }
            })
          );
          return;
        }
        response.end(
          JSON.stringify({
            id: 'fixture-completion',
            object: 'chat.completion',
            model: 'fixture',
            choices: [
              {
                index: 0,
                message,
                finish_reason: finish ? 'tool_calls' : 'stop'
              }
            ],
            usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 }
          })
        );
      });
      await new Promise<void>((done) => provider.listen(0, '127.0.0.1', done));
      const address = provider.address();
      if (!address || typeof address === 'string') throw new Error('Provider socket required');
      let built: Awaited<ReturnType<typeof buildApp>> | undefined;
      let worker: Awaited<ReturnType<typeof composeExecutionWorker>> | undefined;
      try {
        await migrateTestSchema(pool, schema);
        const config = configSchema.parse({
          database,
          artifacts: { directory },
          runtime: { context: { strategy } },
          ...(providerCounting
            ? {
                modelGateway: {
                  contextBudget: {
                    providerCountingBaseUrls: [`http://127.0.0.1:${address.port}/v1`],
                    reservedOutputTokens: plannedOutputReserve
                  }
                }
              }
            : {}),
          logging: { level: 'error' },
          secrets: { masterKey: 'AQIDBAUGBwgJCgsMDQ4PEBESExQVFhcYGRobHB0eHyA=' }
        });
        built = await buildApp(config, {
          ...budgetOptions,
          modelProviderFetch: createModelProviderFetch({ allowPrivate: true })
        });
        const registered = await built.app.inject({
          method: 'POST',
          url: '/api/v1/auth/register',
          payload: { email: 'wiring@example.test', password: 'wiring-password-123' }
        });
        expect(registered.statusCode).toBe(201);
        const cookies = registered.headers['set-cookie'];
        const cookie = (Array.isArray(cookies) ? cookies[0] : cookies)?.split(';')[0];
        if (!cookie) throw new Error('Missing registration session');
        const headers = { cookie };
        const tenantId = registered.json().tenantId as string;
        const actor = (await built.app.inject({ url: '/api/v1/me', headers })).json().id as string;
        const memoryScope = {
          kind: 'personal',
          id: (await built.app.inject({ url: '/api/v1/account/profile', headers })).json().accountId
        };
        const manualMemory = await built.app.inject({
          method: 'POST',
          url: '/api/v1/memory/records',
          headers,
          payload: {
            commandId: 'manual-memory',
            scope: memoryScope,
            expectedRevision: 0,
            title: '停用记忆',
            body: 'MANUAL_MEMORY_MUST_NOT_LEAK',
            enabled: false,
            private: false
          }
        });
        expect(manualMemory.statusCode, manualMemory.body).toBe(200);
        const remembered = await built.app.inject({
          method: 'POST',
          url: '/api/v1/memory/records',
          headers,
          payload: {
            commandId: 'runtime-memory',
            scope: memoryScope,
            expectedRevision: manualMemory.json().revision,
            title: '沟通偏好',
            body: 'PERSONAL_MEMORY_WIRING_CANARY {{literal}}',
            enabled: true,
            private: false
          }
        });
        expect(remembered.statusCode, remembered.body).toBe(200);
        const connection = await built.app.inject({
          method: 'POST',
          url: '/api/v1/model-providers?scope=own',
          headers,
          payload: {
            providerKey: 'wire',
            name: 'Wire',
            baseUrl: `http://127.0.0.1:${address.port}/v1`,
            apiKey: 'fixture-credential'
          }
        });
        expect(connection.statusCode, connection.body).toBe(201);
        const model = await built.app.inject({
          method: 'POST',
          url: '/api/v1/models?scope=own',
          headers,
          payload: {
            providerId: connection.json().data.id,
            modelId: 'wire-model',
            upstreamModelId: 'fixture',
            protocol: providerCounting ? 'openai.responses' : 'openai.chat',
            name: 'Fixture',
            contextLength: 4096,
            maxOutputTokens: modelOutputCapacity
          }
        });
        expect(model.statusCode, model.body).toBe(201);
        expect(
          (
            await built.app.inject({
              method: 'POST',
              url: '/api/v1/models/preference/update',
              headers,
              payload: { modelScope: 'personal', defaultModelId: 'wire-model' }
            })
          ).statusCode
        ).toBe(200);
        const policies = new GatewaySecurityPolicyService(pool);
        await policies.update(tenantId, actor, { allowTools: false });
        const refused = await built.app.inject({
          method: 'POST',
          url: '/api/self/v1/gateway/chat/completions',
          headers,
          payload: {
            model: 'wire-model',
            messages: [{ role: 'user', content: 'blocked' }],
            tools: [{}]
          }
        });
        expect(refused.statusCode, refused.body).toBe(403);
        expect(requests).toHaveLength(0);
        const key = await built.app.inject({
          method: 'POST',
          url: '/api/self/v1/gateway/api-keys',
          headers,
          payload: { name: 'policy-test', modelScope: [model.json().data.id], expiresAt: null }
        });
        expect(key.statusCode, key.body).toBe(201);
        const copied = await built.app.inject({
          method: 'POST',
          headers,
          url: '/api/self/v1/gateway/api-keys/copy?id=' + key.json().id
        });
        expect(copied.statusCode).toBe(200);
        const keyDenied = await built.app.inject({
          method: 'POST',
          url: '/api/llm/v1/chat/completions',
          headers: { authorization: `Bearer ${copied.json().token}` },
          payload: {
            model: 'wire/fixture',
            messages: [{ role: 'user', content: 'blocked' }],
            tools: [{}]
          }
        });
        expect(keyDenied.statusCode, keyDenied.body).toBe(403);
        expect(requests).toHaveLength(0);
        const direct = await built.app.inject({
          method: 'POST',
          url: providerCounting
            ? '/api/self/v1/gateway/responses'
            : '/api/self/v1/gateway/chat/completions',
          headers,
          payload: {
            model: 'wire-model',
            ...(providerCounting
              ? { input: 'AD_HOC_COUNTING_CANARY' }
              : { messages: [{ role: 'user', content: 'AD_HOC_COUNTING_CANARY' }] })
          }
        });
        expect(direct.statusCode, direct.body).toBe(200);
        const checked = await built.app.inject({
          method: 'POST',
          url: '/api/v1/models/check',
          headers,
          payload: { modelId: 'wire-model' }
        });
        expect(checked.statusCode, checked.body).toBe(200);
        expect(checked.json().status).toBe('available');
        if (countingEnabled)
          expect(countedInputs.some((input) => input.includes('Reply with OK only.'))).toBe(true);
        const native = await built.app.inject({
          method: 'POST',
          url: '/api/v1/runs',
          headers,
          payload: { idempotencyKey: 'personal-production', prompt: 'personal native execution' }
        });
        expect(native.statusCode, native.body).toBe(202);
        await until(async () => {
          const rows = await pool.query<{ status: string; failure: unknown }>(
            'SELECT status, failure FROM agent_runs WHERE tenant_id=$1',
            [tenantId]
          );
          const failed = rows.rows.find((run) => ['failed', 'canceled'].includes(run.status));
          if (failed)
            throw new Error(
              `Production execution failed: ${JSON.stringify({ ...failed, events: built!.runtime.context.monitor.snapshot().events.filter((event) => event.level === 'error') })}`
            );
          return (
            rows.rows.filter((run) => run.status === 'succeeded').length === 1 ||
            `native run: ${JSON.stringify(rows.rows)}`
          );
        });
        const checkpoint = await pool.query<{ data: { version: string; prompt: string } }>(
          'SELECT data FROM agent_working_checkpoints WHERE tenant_id=$1',
          [tenantId]
        );
        expect(checkpoint.rows).toContainEqual(
          expect.objectContaining({
            data: expect.objectContaining({
              version: 'working-checkpoint-v1',
              prompt: 'personal native execution'
            })
          })
        );
        // Experience is ordinary titled content, with the same explicit usage switch.
        let revision = remembered.json().revision;
        for (const record of [
          { enabled: false, body: 'UNREVIEWED_EXPERIENCE_MUST_NOT_LEAK' },
          {
            enabled: true,
            body: 'PERSONAL_MEMORY_WIRING_CANARY {{literal}}\nEXPERIENCE_WIRING_CANARY'
          }
        ]) {
          const result = await built.app.inject({
            method: 'POST',
            url: '/api/v1/memory/records',
            headers,
            payload: {
              commandId: record.enabled ? 'active-experience' : 'unreviewed-experience',
              expectedRevision: revision,
              scope: memoryScope,
              title: '工作经验',
              ...record,
              private: false
            }
          });
          expect(result.statusCode, result.body).toBe(200);
          revision = result.json().revision;
        }
        const skills = new SkillService(
          new SqlSkillStore(postgresEngine(pool, { detached: true }))
        );
        const skill = await skills.createSkill({
          tenantId,
          key: 'production-instruction',
          name: 'Instruction',
          actor
        });
        const published = await skills.publishRevision({
          tenantId,
          skillId: skill.id,
          actor,
          sourceDigest: digest,
          manifest: {
            instructionTemplate: 'PINNED_SKILL_WIRING_CANARY',
            operations: ['execute'],
            inputSchemaDigest: digest,
            outputSchemaDigest: digest
          }
        });
        const platform = new SqlAgentPlatformStore(postgresEngine(pool, { detached: true }), {
          personalDataOwner: 'accountId'
        });
        const skillPin = await new SkillPublicationService(
          skills,
          new SqlSkillPublicationStore(postgresEngine(pool, { detached: true }))
        ).capture(tenantId, published.revision.id);
        const lifecycle = new AgentLifecycleService(platform);
        const agents = [];
        for (const key of ['alpha', 'beta']) {
          const { agent } = await new AgentAuthoringService(platform).createAgent({
            tenantId,
            name: key,
            actor,
            spec: {
              apiVersion: 'agent.tlaic.io/v1alpha1',
              kind: 'Agent',
              metadata: { key, name: key },
              instructions: { system: 'Follow the skill' },
              executionRequirements: {
                networkPolicy: 'isolated',
                deploymentTarget: 'platform',
                sandboxProvider: ''
              },
              dependencyRequirements: [
                {
                  id: 'instruction',
                  kind: 'skill',
                  revisionDigest:
                    key === 'alpha' ? published.revision.manifestDigest! : skillPin.revisionDigest
                }
              ],
              graph: { nodes: [], controlEdges: [] },
              triggerContract: { triggers: [{ id: 'chat', kind: 'conversation' }] }
            }
          });
          const { candidate } = await lifecycle.createCandidate({
            tenantId,
            agentId: agent.id,
            requiredSuites: ['fixture'],
            actor
          });
          // Seed an immutable release-configuration fixture; runtime resolution and
          // instruction loading below use the production database adapters.
          await platform.createOrGetCandidateConfigurationResolution(
            newCandidateConfigurationResolution({
              tenantId,
              id: `cfg_${key}`,
              agentId: agent.id,
              candidateId: candidate.id,
              candidateDigest: candidate.candidateDigest!,
              artifactRevisionId: 'fixture-artifact',
              artifactRevisionDigest: digest,
              dependencies: [
                {
                  id: 'instruction',
                  kind: 'skill',
                  revisionId: published.revision.id,
                  revisionDigest:
                    key === 'alpha' ? published.revision.manifestDigest! : skillPin.revisionDigest
                }
              ],
              models: [],
              plugins: [],
              actor,
              now: new Date()
            })
          );
          const { revision } = await recordApprovalFixture(platform, lifecycle, {
            tenantId,
            candidateId: candidate.id,
            outcome: 'approved',
            evidenceSetDigest: digest,
            waiverSetDigest: `sha256:${'0'.repeat(64)}`,
            policyRevision: 'fixture',
            attestationKeyId: 'fixture',
            attestation: 'fixture',
            actor
          });
          if (!revision) throw new Error('Revision missing');
          const { release } = await lifecycle.publishRelease({
            tenantId,
            agentId: agent.id,
            revisionId: revision.id,
            channel: 'stable',
            releaseNotes: 'test',
            actor
          });
          const installation = await lifecycle.install({
            tenantId,
            agentId: agent.id,
            releaseId: release.id,
            actor
          });
          agents.push({ agentId: agent.id, installationId: installation.id });
        }
        // The retired collaboration write face has been removed. Exercise the
        // current Session admission owner for both history and follow-up input.
        const historyDraft = await built.app.inject({
          method: 'POST',
          url: '/api/v1/session-drafts',
          headers
        });
        expect(historyDraft.statusCode, historyDraft.body).toBe(201);
        const message = await built.app.inject({
          method: 'POST',
          url: '/api/v1/session-inputs',
          headers,
          payload: {
            submissionToken: historyDraft.json().submissionToken,
            kind: 'advance',
            text: 'SHARED_HISTORY_OPEN public context SHARED_HISTORY_END'
          }
        });
        expect([200, 202], message.body).toContain(message.statusCode);
        expect(message.json()).toMatchObject({ status: 'accepted' });
        expect(typeof message.json().inputId).toBe('string');
        const historySessionId = message.json().sessionId as string;
        const followupDraft = await built.app.inject({
          method: 'POST',
          url: '/api/v1/session-drafts',
          headers
        });
        expect(followupDraft.statusCode, followupDraft.body).toBe(201);
        const accepted = await built.app.inject({
          method: 'POST',
          url: '/api/v1/session-inputs',
          headers,
          payload: {
            submissionToken: followupDraft.json().submissionToken,
            sessionId: historySessionId,
            kind: 'advance',
            text: 'Use the skill'
          }
        });
        expect([200, 202], accepted.body).toContain(accepted.statusCode);
        expect(accepted.json()).toMatchObject({ status: 'accepted', sessionId: historySessionId });
        expect(typeof accepted.json().inputId).toBe('string');
        // Both accepted inputs mint mainline runs. A busy Session queues the
        // second until the first settles; together with native launch, three succeed.
        try {
          await until(
            async () =>
              (
                await pool.query(
                  "SELECT 1 FROM agent_runs WHERE tenant_id=$1 AND status='succeeded'",
                  [tenantId]
                )
              ).rowCount === 3 || 'waiting for both history inputs'
          );
        } catch (error) {
          const facts = await pool.query(
            `SELECT id, status, failure, driver_state FROM agent_runs WHERE tenant_id=$1 ORDER BY created_at`,
            [tenantId]
          );
          const inputs = await pool.query(
            `SELECT id, status, claim, blocked_reason FROM session_inputs WHERE tenant_id=$1 ORDER BY created_at`,
            [tenantId]
          );
          throw new Error(
            `API queue did not converge: ${JSON.stringify({ runs: facts.rows, inputs: inputs.rows })}`,
            { cause: error }
          );
        }
        // These free Session inputs do not select an installed agent, so the
        // pinned Skill canary belongs only to the selected-agent runs below.
        expect(requests.some((body) => body.includes('Use the skill'))).toBe(true);
        expect(requests.find((body) => body.includes('Use the skill'))).toContain(
          'PERSONAL_MEMORY_WIRING_CANARY'
        );
        expect(requests.find((body) => body.includes('personal native execution'))).toContain(
          'PERSONAL_MEMORY_WIRING_CANARY'
        );
        expect(requests.join('\n')).not.toContain('MANUAL_MEMORY_MUST_NOT_LEAK');
        expect(requests.find((body) => body.includes('Use the skill'))).toContain(
          'EXPERIENCE_WIRING_CANARY'
        );
        expect(requests.join('\n')).not.toContain('UNREVIEWED_EXPERIENCE_MUST_NOT_LEAK');
        expect(requests.filter((body) => body.includes('PINNED_SKILL_WIRING_CANARY'))).toHaveLength(
          0
        );
        const invalidInput = await built.app.inject({
          method: 'POST',
          url: '/api/v1/session-inputs',
          headers,
          payload: {
            submissionToken: followupDraft.json().submissionToken,
            sessionId: historySessionId,
            kind: 'invented',
            text: 'Do not run'
          }
        });
        expect(invalidInput.statusCode).toBe(400);
        expect(invalidInput.json().error.code).toBe('invalid_request');
        // E2: one multi-agent input must produce the same real per-agent results
        // when the API admits it and when the independent worker owns the lane.
        const selection = agents.map(({ agentId }) => ({ agentId }));
        const multiAgentText = 'Both selected agents independently confirm the request.';
        const sessionResults = async (sessionId: string) =>
          (
            await pool.query<{
              run_role: string;
              status: string;
              failure: unknown;
              output: unknown;
              agent_id: string | null;
              installation_id: string | null;
            }>(
              `SELECT run_role, status, failure, output, binding->'agent'->>'agentId' AS agent_id,
                 binding->'agent'->>'installationId' AS installation_id
            FROM agent_runs WHERE tenant_id=$1 AND input->'sessionContext'->>'sessionId'=$2
            ORDER BY run_role, binding->'agent'->>'agentId'`,
              [tenantId, sessionId]
            )
          ).rows;
        const sessionReady = async (lane: string, sessionId: string) => {
          const rows = await sessionResults(sessionId);
          if (rows.length === 3 && rows.every((row) => row.status === 'succeeded')) return true;
          const states = rows.map(({ run_role, agent_id, status, failure }) => ({
            run_role,
            agent_id,
            status,
            failure
          }));
          const detail = `${lane} session ${sessionId}: ${JSON.stringify(states)}`;
          if (rows.some((row) => ['failed', 'canceled'].includes(row.status)))
            throw new Error(detail);
          return detail;
        };
        const draft = await built.app.inject({
          method: 'POST',
          url: '/api/v1/session-drafts',
          headers
        });
        expect(draft.statusCode, draft.body).toBe(201);
        const apiInput = await built.app.inject({
          method: 'POST',
          url: '/api/v1/session-inputs',
          headers,
          payload: {
            submissionToken: draft.json().submissionToken,
            kind: 'advance',
            text: multiAgentText,
            agents: selection
          }
        });
        expect([200, 202]).toContain(apiInput.statusCode);
        const apiSessionId = apiInput.json().sessionId as string;
        await until(() => sessionReady('API', apiSessionId));
        const apiResults = await sessionResults(apiSessionId);
        expect(
          apiResults
            .filter((row) => row.run_role === 'child')
            .map((row) => row.agent_id)
            .sort()
        ).toEqual(agents.map((agent) => agent.agentId).sort());
        await built.app.close();
        built = undefined;
        let submitWorkerSelection = false;
        let workerSessionId: string | null = null;
        worker = await composeExecutionWorker({
          modelProviderFetch: createModelProviderFetch({ allowPrivate: true }),
          mountOffice: cordisOfficeMount(),
          ...budgetOptions,
          context: new Context(),
          config,
          afterRunPass: async (lane) => {
            if (!submitWorkerSelection || workerSessionId) return;
            if (!lane.resolveAgent) throw new Error('Worker must expose installed-agent authority');
            const sessionStore = new PgSessionDelegationStore(pool);
            const admission = new PgSessionAdmission(pool);
            const execution = createAgentRunSessionExecutionPort({
              recordedResults: recordedResultFacts,
              runs: lane.service,
              graphRuns: () => lane.graphRuns ?? null,
              runStore: new PgRunStore(pool),
              workspaceId: config.runtime.workspaceId,
              nativeTools: lane.nativeTools,
              resolveAgent: lane.resolveAgent,
              session: {
                store: sessionStore,
                admission,
                verifyDocumentReferences: lane.verifyDocumentReferences
              }
            });
            const sessions: SessionService = new SessionService({
              store: sessionStore,
              admission,
              execution,
              fanoutAgents: (scope, sessionId, hint) =>
                delegations.fanoutAgentSelections(scope, sessionId, hint)
            });
            const delegations: SessionDelegation = new SessionDelegation({
              store: sessionStore,
              delegations: sessionStore,
              sessions,
              execution,
              admission
            });
            const sessionActor = {
              type: 'human' as const,
              id: actor,
              authorityCeiling: { tenantId, workspaceId: config.runtime.workspaceId }
            };
            const workerDraft = await sessions.createDraft(tenantId, sessionActor);
            const result = await sessions.submit(
              { tenantId, workspaceId: config.runtime.workspaceId },
              sessionActor,
              {
                submissionToken: workerDraft.submissionToken,
                kind: 'advance',
                text: multiAgentText,
                agents: selection
              }
            );
            expect(result.ok, JSON.stringify(result)).toBe(true);
            if (!result.ok) throw new Error(result.message);
            workerSessionId = result.sessionId;
          }
        });
        const previous = await new PgRunStore(pool).getRun(native.json().run.runId);
        const reference = previous && referenceOfRun(previous);
        if (!reference) throw new Error('Missing previous transcript');
        const submitted = await worker.service.submit(
          { idempotencyKey: 'skill-worker', prompt: 'Use worker history' },
          {
            history: { references: [reference] },
            principal: {
              tenantId,
              workspaceId: config.runtime.workspaceId,
              subject: { kind: 'user', id: actor },
              source: 'http-session',
              delegatedBy: null
            },
            agent: agents[0]!
          }
        );
        expect(submitted.outcome, JSON.stringify(submitted)).toBe('created');
        await worker.runOnce();
        expect(requests.at(-1)).toContain('PINNED_SKILL_WIRING_CANARY');
        expect(requests.at(-1)).toContain('Use worker history');
        expect(
          (
            await pool.query(
              "SELECT data->>'version' AS version FROM agent_working_checkpoints WHERE tenant_id=$1 AND data->>'prompt'='Use worker history'",
              [tenantId]
            )
          ).rows
        ).toEqual([{ version: 'working-checkpoint-v1' }]);
        expect(requests.at(-1)).toContain('EXPERIENCE_WIRING_CANARY');
        expect(requests.at(-1)).not.toContain('UNREVIEWED_EXPERIENCE_MUST_NOT_LEAK');
        // E01 history: the server-pinned native transcript joins the request.
        expect(requests.at(-1)).toContain('personal native execution');
        // Reconcile actual provider attempts, not Run count: a multi-agent root
        // can make another model call when a child result arrives.
        const usage = (
          await pool.query<{
            request_id: string;
            status: string;
            prompt_tokens: number;
            completion_tokens: number;
          }>(
            'SELECT request_id,status,prompt_tokens,completion_tokens FROM usage_events WHERE tenant_id=$1 ORDER BY request_id',
            [tenantId]
          )
        ).rows;
        const traces = (
          await pool.query<{
            request_id: string;
            status: string;
            request_snapshot: {
              operation?: string;
              inputSize?: { version: string; totalBytes: number };
              contextPack?: { version: string; inputDigest: string };
              contextBudget?: {
                decision: string;
                count: unknown;
                inputDigest: string;
                reservedOutputTokens: number | null;
              };
            };
          }>(
            'SELECT request_id,status,request_snapshot FROM request_traces WHERE tenant_id=$1 ORDER BY request_id',
            [tenantId]
          )
        ).rows;
        expect(usage.length).toBe(requests.length);
        const inferenceTraces = traces.filter(
          (trace) => trace.request_snapshot.operation !== 'count_tokens'
        );
        expect(inferenceTraces.map((trace) => trace.request_id)).toEqual(
          usage.map((event) => event.request_id)
        );
        for (const event of usage)
          expect(event).toMatchObject({
            status: 'succeeded',
            prompt_tokens: 10,
            completion_tokens: 2
          });
        const nativeTraces = inferenceTraces.filter((trace) => !trace.request_snapshot.inputSize);
        expect(nativeTraces).toHaveLength(1);
        expect(nativeTraces[0]).toMatchObject({
          status: 'succeeded',
          request_snapshot: {
            protocol: providerCounting ? 'openai.responses' : 'openai.chat',
            operation: 'inference',
            encoding: 'json'
          }
        });
        for (const trace of inferenceTraces.filter((row) => row !== nativeTraces[0])) {
          expect(trace.status).toBe('succeeded');
          expect(trace.request_snapshot.inputSize?.version).toBe('runtime-model-input-size-v1');
          expect(trace.request_snapshot.inputSize?.totalBytes).toBeGreaterThan(0);
          expect(trace.request_snapshot.contextPack?.version).toBe('context-pack-v1');
          expect(trace.request_snapshot.contextPack?.inputDigest).toMatch(/^sha256:[a-f0-9]{64}$/);
          expect(trace.request_snapshot.contextBudget?.decision).toBe(
            countingEnabled ? 'fits' : 'unknown'
          );
          if (countingEnabled) {
            expect(trace.request_snapshot.contextBudget?.reservedOutputTokens).toBe(
              plannedOutputReserve
            );
            expect(trace.request_snapshot.contextBudget?.count).toMatchObject({
              method: providerCounting ? 'openai.responses/input-tokens' : 'fixture-only',
              lowerBound: 10,
              upperBound: 10
            });
          } else expect(trace.request_snapshot.contextBudget?.count).toBeNull();
          expect(trace.request_snapshot.contextBudget?.inputDigest).toBe(
            trace.request_snapshot.contextPack?.inputDigest
          );
        }
        if (countingEnabled) {
          expect(countedInputs.some((input) => input.includes('personal native execution'))).toBe(
            true
          );
          expect(
            countedInputs.some(
              (input) =>
                input.includes('Use worker history') && input.includes('PINNED_SKILL_WIRING_CANARY')
            )
          ).toBe(true);
          // The provider request uses the catalog-bounded output allowance.
          for (const body of requests.slice(1)) {
            const limit = JSON.parse(body)[providerCounting ? 'max_output_tokens' : 'max_tokens'];
            expect(limit).toBe(modelOutputCapacity);
          }
        } else expect(countedInputs).toHaveLength(0);
        submitWorkerSelection = true;
        const workerRequestStart = requests.length;
        await until(async () => {
          await worker!.runOnce();
          if (!workerSessionId) return 'worker session not submitted';
          return sessionReady('worker', workerSessionId);
        });
        expect(await sessionResults(workerSessionId!)).toEqual(apiResults);
        expect(
          requests
            .slice(workerRequestStart)
            .some((body) => body.includes('PERSONAL_MEMORY_WIRING_CANARY'))
        ).toBe(true);
        if (countingEnabled) {
          exceedCapacity = true;
          const previousRequests = requests.length;
          const denied = await worker.service.submit(
            { idempotencyKey: 'context-capacity-refusal', prompt: 'OVERSIZED_CONTEXT_CANARY' },
            {
              principal: {
                tenantId,
                workspaceId: config.runtime.workspaceId,
                subject: { kind: 'user', id: actor },
                source: 'http-session',
                delegatedBy: null
              },
              agent: agents[0]!
            }
          );
          if (denied.outcome !== 'created') throw new Error('Expected new oversized run');
          await worker.runOnce();
          const refusedRun = await new PgRunStore(pool).getRun(denied.run.id);
          expect(refusedRun?.status).toBe('failed');
          expect(JSON.stringify(refusedRun?.failure)).toContain('context capacity exceeded');
          expect(countedInputs.some((input) => input.includes('OVERSIZED_CONTEXT_CANARY'))).toBe(
            true
          );
          expect(requests).toHaveLength(previousRequests);
          const refusedTrace = await pool.query<{
            request_snapshot: { contextBudget: { decision: string } };
          }>(
            `SELECT request_snapshot FROM request_traces WHERE tenant_id=$1 AND status='refused'`,
            [tenantId]
          );
          expect(refusedTrace.rows.length).toBeGreaterThan(0);
          expect(
            refusedTrace.rows.every(
              (trace) => trace.request_snapshot.contextBudget.decision === 'exceeded'
            )
          ).toBe(true);
        }
      } finally {
        await worker?.close();
        await built?.app.close();
        await new Promise<void>((done, reject) =>
          provider.close((error) => (error ? reject(error) : done()))
        );
        try {
          await dropTestSchema(pool, schema);
        } finally {
          await pool.end();
          await rm(directory, { recursive: true, force: true });
        }
      }
    }
  );
});
