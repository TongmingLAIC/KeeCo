import { createModelProviderFetch } from '@keeco/model-gateway';
import { dropTestSchema, migrateTestSchema } from './helpers/bounded-test-database.js';
import { cordisOfficeMount } from './helpers/cordis-office-mount.js';
import { recordApprovalFixture } from './helpers/approved-agent-fixture.js';
import {
  AutomationDispatcher,
  automationCreatorTools,
  SqlAutomationStore,
  createAutomationPlugin,
  type AutomationExecutionPort
} from '@keeco/automation';
import { PgRunStore } from '@keeco/agent-runtime';
import { NativeAutomationExecution, SqlAutomationExecutionRecords } from '@keeco/execution-plane';
import { createSessionAutomationTools } from '@keeco/automation';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { createServer, type Server } from 'node:http';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Pool } from 'pg';
import { Context, type Fiber } from '@keeco/cordis';
import type { ExecutionWorkerOptions } from '@keeco/execution-plane';
import { configSchema, loadConfig, type AppConfig } from '@keeco/config';
import { createPool, postgresEngine } from '@keeco/storage';
import {
  AgentAuthoringService,
  AgentLifecycleService,
  newCandidateConfigurationResolution,
  SqlAgentPlatformStore
} from '@keeco/agent-platform';
import { composeExecutionWorker } from '@keeco/execution-plane';
import { buildApp } from '../apps/api/src/app.js';

const databaseConfig = process.env.KEECO_TEST_DATABASE_CONFIG ?? '.local/test-database.yaml';
const describePg = existsSync(databaseConfig) ? describe : describe.skip;
const digest = `sha256:${'a'.repeat(64)}`;
async function until(check: () => Promise<boolean>) {
  for (let i = 0; i < 400; i++) {
    if (await check()) return;
    await new Promise((done) => setTimeout(done, 25));
  }
  throw new Error('Automation did not converge');
}

describePg('published automation through API and independent worker', () => {
  let mountedExecution: AutomationExecutionPort;
  const fibers: Fiber[] = [];
  const mountAutomation: NonNullable<ExecutionWorkerOptions['mountAutomation']> = async (
    execution,
    pool
  ) => {
    mountedExecution = execution;
    const context = new Context();
    const fiber = context.plugin(
      createAutomationPlugin({
        store: new SqlAutomationStore(postgresEngine(pool)),
        execution,
        autoPoll: false
      })
    );
    fibers.push(fiber);
    await fiber;
    return context.automation;
  };
  let pool: Pool;
  let schema: string;
  let config: AppConfig;
  let built: Awaited<ReturnType<typeof buildApp>> | undefined;
  let worker: Awaited<ReturnType<typeof composeExecutionWorker>> | undefined;
  let provider: Server;
  let requests: string[];
  let headers: { cookie: string };
  let tenantId: string;
  let userId: string;
  let agentId: string;
  let directory: string;
  let conversationStep: number | null;
  let heldModel: Promise<void> | undefined;
  let releaseModel: (() => void) | undefined;
  beforeEach(async () => {
    const loaded = await loadConfig(databaseConfig);
    if (!loaded.database) throw new Error('Test database required');
    schema = `autoexec_${randomBytes(8).toString('hex')}`;
    const databaseUrl = new URL(loaded.database.connectionString);
    databaseUrl.searchParams.set('options', `-c search_path=${schema} -c transaction_timeout=30s`);
    const database = { ...loaded.database, schema, connectionString: databaseUrl.toString() };
    directory = mkdtempSync(resolve(tmpdir(), 'keeco-autoexec-'));
    conversationStep = null;
    heldModel = undefined;
    releaseModel = undefined;
    pool = createPool(database, () => {}, configSchema.parse({}).runtime.authority);
    await migrateTestSchema(pool, schema);
    requests = [];
    provider = createServer(async (req, res) => {
      let body = '';
      for await (const chunk of req) body += String(chunk);
      requests.push(body);
      const requestBody = JSON.parse(body);
      let toolCalls;
      const functions: Array<{ name: string; description: string }> =
        requestBody.tools?.map(
          (entry: { function: { name: string; description: string } }) => entry.function
        ) ?? [];
      if (
        conversationStep !== null &&
        !functions.some((entry) => entry.description.includes('默认用简体中文沟通')) &&
        functions.some((entry) => entry.name === 'tools_load')
      ) {
        toolCalls = [
          {
            id: 'discover-schedules',
            type: 'function',
            function: {
              name: 'tools_load',
              arguments: JSON.stringify({
                names: [
                  'automation.catalog',
                  'automation.list',
                  'automation.create',
                  'agent.finish'
                ]
              })
            }
          }
        ];
      } else if (
        conversationStep !== null &&
        functions.some((entry: { description: string }) =>
          entry.description.includes('默认用简体中文沟通')
        )
      ) {
        const step = conversationStep++;
        const operation = ['catalog', 'list', 'create'][step];
        const description = automationCreatorTools.find(
          (tool) => tool.operation === operation
        )?.description;
        const selected = functions.find((entry) =>
          step === 3
            ? entry.name.includes('finish')
            : !!description && entry.description.startsWith(description)
        );
        if (!selected || step > 3) throw new Error('Unexpected conversation tool sequence');
        toolCalls = [
          {
            id: `fixture-call-${step}`,
            type: 'function',
            function: {
              name: selected.name,
              arguments: JSON.stringify(
                step < 2
                  ? {}
                  : step === 2
                    ? {
                        task: {
                          name: '审批后的周报',
                          agentId,
                          prompt: 'AUTOMATION_PROMPT',
                          schedule: {
                            kind: 'weekly',
                            weekdays: [1],
                            time: '09:00',
                            timezone: 'Asia/Shanghai'
                          }
                        }
                      }
                    : {
                        status: 'completed',
                        summary: '已创建，可以在定时任务中查看下一次执行时间。'
                      }
              )
            }
          }
        ];
      }
      if (heldModel) await heldModel;
      res.setHeader('content-type', 'application/json');
      res.end(
        JSON.stringify({
          id: 'automation-fixture',
          object: 'chat.completion',
          model: 'fixture',
          choices: [
            {
              index: 0,
              message: {
                role: 'assistant',
                content: toolCalls ? null : 'AUTOMATION_RESULT',
                ...(toolCalls ? { tool_calls: toolCalls } : {})
              },
              finish_reason: toolCalls ? 'tool_calls' : 'stop'
            }
          ],
          usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 }
        })
      );
    });
    await new Promise<void>((done) => provider.listen(0, '127.0.0.1', done));
    const address = provider.address();
    if (!address || typeof address === 'string') throw new Error('Provider socket missing');
    config = configSchema.parse({
      database: database,
      artifacts: { directory },
      identity: { cookieName: `keeco_${schema}` },
      logging: { level: 'silent' },
      secrets: { masterKey: 'AQIDBAUGBwgJCgsMDQ4PEBESExQVFhcYGRobHB0eHyA=' }
    });
    built = await buildApp(config, {
      modelProviderFetch: createModelProviderFetch({ allowPrivate: true })
    });
    const registered = await built.app.inject({
      method: 'POST',
      url: '/api/v1/auth/register',
      payload: { email: 'automation@example.test', password: 'automation-password-123' }
    });
    expect(registered.statusCode, registered.body).toBe(201);
    const cookieHeader = registered.headers['set-cookie'];
    const cookie = (Array.isArray(cookieHeader) ? cookieHeader[0] : cookieHeader)?.split(';')[0];
    if (!cookie) throw new Error('Cookie missing');
    headers = { cookie };
    tenantId = registered.json().tenantId;
    userId = (await built.app.inject({ url: '/api/v1/me', headers })).json().id;
    const connection = await built.app.inject({
      method: 'POST',
      url: '/api/v1/model-providers?scope=own',
      headers,
      payload: {
        providerKey: 'automation',
        name: 'Automation fixture',
        baseUrl: `http://127.0.0.1:${address.port}/v1`,
        apiKey: 'fixture'
      }
    });
    expect(connection.statusCode, connection.body).toBe(201);
    const model = await built.app.inject({
      method: 'POST',
      url: '/api/v1/models?scope=own',
      headers,
      payload: {
        providerId: connection.json().data.id,
        modelId: 'automation-model',
        upstreamModelId: 'fixture',
        name: 'Fixture'
      }
    });
    expect(model.statusCode, model.body).toBe(201);
    const preference = await built.app.inject({
      method: 'POST',
      url: '/api/v1/models/preference/update',
      headers,
      payload: { modelScope: 'personal', defaultModelId: 'automation-model' }
    });
    expect(preference.statusCode, preference.body).toBe(200);
    const platform = new SqlAgentPlatformStore(postgresEngine(pool, { detached: true }), {
      personalDataOwner: 'accountId'
    });
    const lifecycle = new AgentLifecycleService(platform);
    const { agent } = await new AgentAuthoringService(platform).createAgent({
      tenantId,
      actor: userId,
      name: 'Scheduled agent',
      spec: {
        apiVersion: 'agent.tlaic.io/v1alpha1',
        kind: 'Agent',
        metadata: { key: 'scheduled', name: 'Scheduled' },
        instructions: { system: 'FROZEN_AUTOMATION_SYSTEM' },
        executionRequirements: {
          networkPolicy: 'isolated',
          deploymentTarget: 'platform',
          sandboxProvider: ''
        },
        dependencyRequirements: [],
        graph: { nodes: [], controlEdges: [] },
        triggerContract: {
          triggers: [
            { id: 'schedule', kind: 'schedule', schedule: { cron: '0 9 * * *', timezone: 'UTC' } }
          ]
        }
      }
    });
    agentId = agent.id;
    const { candidate } = await lifecycle.createCandidate({
      tenantId,
      agentId,
      requiredSuites: ['fixture'],
      actor: userId
    });
    // Durable publication fixture: runtime authority and model requests are production adapters.
    await platform.createOrGetCandidateConfigurationResolution(
      newCandidateConfigurationResolution({
        tenantId,
        id: 'cfg_automation',
        agentId,
        candidateId: candidate.id,
        candidateDigest: candidate.candidateDigest!,
        artifactRevisionId: 'fixture-artifact',
        artifactRevisionDigest: digest,
        dependencies: [],
        models: [],
        plugins: [],
        actor: userId,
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
      actor: userId
    });
    if (!revision) throw new Error('Revision missing');
    const { release } = await lifecycle.publishRelease({
      tenantId,
      agentId,
      revisionId: revision.id,
      channel: 'stable',
      releaseNotes: 'fixture',
      actor: userId
    });
    await lifecycle.install({ tenantId, agentId, releaseId: release.id, actor: userId });
    // Full migrations, API composition and publication precede every case.
  }, 30_000);
  afterEach(async () => {
    releaseModel?.();
    await worker?.close();
    worker = undefined;
    for (const fiber of fibers.splice(0)) await fiber.dispose();
    await built?.app.close();
    built = undefined;
    if (provider)
      await new Promise<void>((done, reject) =>
        provider.close((error) => (error ? reject(error) : done()))
      );
    if (pool) {
      try {
        await dropTestSchema(pool, schema);
      } finally {
        await pool.end();
      }
    }
    if (directory) rmSync(directory, { recursive: true, force: true });
  });
  const create = async (extra: Record<string, unknown> = {}) => {
    const response = await built!.app.inject({
      method: 'POST',
      url: '/api/v1/automation-tasks',
      headers,
      payload: {
        name: 'Scheduled work',
        prompt: 'AUTOMATION_PROMPT',
        agentId,
        permission: 'request_approval',
        enabled: true,
        schedule: {
          kind: 'once',
          runAt: new Date(Date.now() + 1000).toISOString(),
          timezone: 'UTC'
        },
        ...extra
      }
    });
    expect(response.statusCode, response.body).toBe(200);
    return response.json() as { id: string; version: number };
  };

  it.each(['answer', 'cancel'] as const)(
    'keeps a scheduled Session waiting for its question until %s',
    async (action) => {
      heldModel = new Promise<void>((resolve) => {
        releaseModel = resolve;
      });
      const task = await create();
      await until(async () => requests.length === 1);
      const run = (await pool.query("SELECT * FROM agent_runs WHERE status='running'")).rows[0]!;
      const sessionId = run.input.sessionContext.sessionId;
      const asked = await built!.runtime.context.genui.interactions.ask(
        { tenantId },
        { type: 'human', id: userId },
        sessionId,
        {
          sourceKey: 'scheduled-question',
          question: '需要包含附录吗？',
          options: ['包含', '不包含'],
          blocking: 'run',
          askedByRun: run.id
        }
      );
      heldModel = undefined;
      releaseModel!();
      await until(
        async () =>
          (
            await pool.query("SELECT 1 FROM agent_runs WHERE id=$1 AND status='succeeded'", [
              run.id
            ])
          ).rowCount === 1
      );
      try {
        await until(
          async () =>
            (
              await pool.query(
                "SELECT 1 FROM automation_runs WHERE task_id=$1 AND status='running'",
                [task.id]
              )
            ).rowCount === 1
        );
      } catch (error) {
        throw new Error(
          JSON.stringify({
            cause: String(error),
            automation: (
              await pool.query('SELECT * FROM automation_runs WHERE task_id=$1', [task.id])
            ).rows
          }),
          { cause: error }
        );
      }
      const history = await built!.app.inject({
        url: '/api/v1/automation-runs?taskId=' + task.id,
        headers
      });
      expect(history.statusCode, history.body).toBe(200);
      expect(history.json().data[0]).toMatchObject({
        status: 'running',
        sessionId,
        pendingInteraction: true
      });
      if (action === 'answer') {
        const answered = await built!.app.inject({
          method: 'POST',
          url: `/api/v1/genui/sessions/${sessionId}/questions/answers`,
          headers,
          payload: { answers: [{ questionId: asked.question.questionId, answer: '包含' }] }
        });
        expect(answered.statusCode, answered.body).toBe(200);
        try {
          await until(
            async () =>
              (
                await pool.query(
                  "SELECT 1 FROM automation_runs WHERE task_id=$1 AND status='succeeded'",
                  [task.id]
                )
              ).rowCount === 1
          );
        } catch (error) {
          throw new Error(
            JSON.stringify({
              cause: String(error),
              runs: (
                await pool.query('SELECT id,status,failure FROM agent_runs WHERE session_id=$1', [
                  sessionId
                ])
              ).rows,
              observations: (
                await pool.query(
                  'SELECT type,payload FROM agent_run_events WHERE run_id IN (SELECT id FROM agent_runs WHERE session_id=$1)',
                  [sessionId]
                )
              ).rows,
              inputs: (
                await pool.query(
                  'SELECT status,claim,blocked_reason FROM session_inputs WHERE session_id=$1',
                  [sessionId]
                )
              ).rows,
              questions: (
                await pool.query(
                  'SELECT status,follow_up_input_id,answer_effects_pending FROM session_questions WHERE session_id=$1',
                  [sessionId]
                )
              ).rows,
              events: (
                await pool.query(
                  "SELECT type,payload FROM session_events WHERE session_id=$1 AND type LIKE 'question.%'",
                  [sessionId]
                )
              ).rows
            }),
            { cause: error }
          );
        }
        expect(
          (await pool.query('SELECT id FROM agent_runs WHERE session_id=$1', [sessionId])).rowCount
        ).toBe(2);
      } else {
        const canceled = await built!.app.inject({
          method: 'POST',
          url: '/api/v1/automation-tasks/delete',
          headers,
          payload: { id: task.id }
        });
        expect(canceled.statusCode, canceled.body).toBe(200);
        expect(
          (await pool.query('SELECT dispatch_paused FROM sessions WHERE id=$1', [sessionId]))
            .rows[0]?.dispatch_paused
        ).toBe(true);
      }
    }
  );

  it('opens installed applications in Session and submits native triggers through the same input ledger', async () => {
    const launched = await built!.app.inject({
      method: 'POST',
      url: '/api/self/v1/agent-center/agents/launch?id=' + agentId,
      headers,
      payload: {}
    });
    expect(launched.statusCode, launched.body).toBe(200);
    const context = launched.json().context;
    const opened = await built!.app.inject({
      method: 'POST',
      url: '/api/v1/agent-executions/conversation',
      headers,
      payload: { runtimeSessionId: context.runtimeSessionId }
    });
    expect(opened.statusCode, opened.body).toBe(200);
    expect(opened.json()).toMatchObject({ agentId, sessionId: expect.any(String) });
    const sessionId = opened.json().sessionId;
    const payload = {
      runtimeSessionId: context.runtimeSessionId,
      triggerId: context.triggerId,
      kind: context.triggerKind,
      requestKey: 'unified-native-entry',
      payload: { question: 'NATIVE_ENTRY_PROMPT' }
    };
    const first = await built!.app.inject({
      method: 'POST',
      url: '/api/v1/agent-executions',
      headers,
      payload
    });
    expect(first.statusCode, first.body).toBe(201);
    const replay = await built!.app.inject({
      method: 'POST',
      url: '/api/v1/agent-executions',
      headers,
      payload
    });
    expect(replay.statusCode, replay.body).toBe(201);
    expect(replay.json().id).toBe(first.json().id);
    await until(
      async () =>
        (
          await pool.query("SELECT 1 FROM agent_runs WHERE session_id=$1 AND status='succeeded'", [
            sessionId
          ])
        ).rowCount === 1
    );
    const runs = (await pool.query('SELECT input FROM agent_runs WHERE session_id=$1', [sessionId]))
      .rows;
    expect(runs).toHaveLength(1);
    expect(runs[0]!.input.sessionContext).toMatchObject({ sessionId, sourceInputSeq: 1 });
    expect(
      (await pool.query('SELECT id FROM session_inputs WHERE session_id=$1', [sessionId])).rowCount
    ).toBe(1);
    const changed = await built!.app.inject({
      method: 'POST',
      url: '/api/v1/agent-executions',
      headers,
      payload: { ...payload, payload: 'changed' }
    });
    expect(changed.statusCode).toBeGreaterThanOrEqual(400);
    expect(
      (await pool.query('SELECT id FROM session_inputs WHERE session_id=$1', [sessionId])).rowCount
    ).toBe(1);
  });

  it('persists owner CRUD and drives real published execution, original observations and result', async () => {
    const task = await create({ idempotencyKey: 'create-once' });
    const write = await built!.app.inject({
      url: '/api/v1/automation-tasks/write-result?idempotencyKey=create-once',
      headers
    });
    expect(write.json().task.id).toBe(task.id);
    const changed = await built!.app.inject({
      method: 'POST',
      url: '/api/v1/automation-tasks/update',
      headers,
      payload: { id: task.id, name: 'Renamed', patchFields: ['name'] }
    });
    expect(changed.json()).toMatchObject({
      id: task.id,
      name: 'Renamed',
      prompt: 'AUTOMATION_PROMPT'
    });
    await until(
      async () =>
        (
          await pool.query(
            "SELECT 1 FROM automation_runs WHERE task_id=$1 AND status='succeeded'",
            [task.id]
          )
        ).rowCount === 1
    );
    const history = await built!.app.inject({
      url: `/api/v1/automation-runs?taskId=${task.id}`,
      headers
    });
    expect(history.statusCode, history.body).toBe(200);
    expect(history.json().data[0].sessionId).toBeTruthy();
    const executionId = history.json().data[0].agentExecutionId as string;
    expect(executionId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
    );
    expect(requests).toHaveLength(1);
    expect(requests[0]).toContain('FROZEN_AUTOMATION_SYSTEM');
    expect(requests[0]).toContain('AUTOMATION_PROMPT');
    const detail = await built!.app.inject({
      url: `/api/runtime/v1/agent-executions/detail?executionID=${executionId}`,
      headers
    });
    expect(detail.json()).toMatchObject({
      status: 'succeeded',
      triggerKind: 'schedule',
      runtimeSessionId: '',
      conversationId: ''
    });
    const observation = await built!.app.inject({
      url: `/api/v1/agent-executions/observation?executionID=${executionId}`,
      headers
    });
    expect(observation.statusCode, observation.body).toBe(200);
    expect(observation.json().operations).toMatchObject([
      { kind: 'model_call', status: 'succeeded', hasResult: true }
    ]);
    const result = await built!.app.inject({
      url: `/api/runtime/v1/agent-executions/result?executionID=${executionId}`,
      headers
    });
    expect(result.json()).toEqual({ executionId, payload: 'AUTOMATION_RESULT' });
    const native = (await pool.query('SELECT input,binding FROM agent_runs')).rows[0]!;
    expect(native.input.sessionContext.sessionId).toBe(history.json().data[0].sessionId);
    expect(native.input.approvalMode).toBe('always_ask');
    expect(native.binding.principal).toMatchObject({
      tenantId,
      source: 'automation',
      subject: { kind: 'user', id: userId }
    });
    expect(
      (await pool.query('SELECT 1 FROM usage_events WHERE tenant_id=$1', [tenantId])).rowCount
    ).toBe(1);
    expect(
      (await pool.query('SELECT 1 FROM request_traces WHERE tenant_id=$1', [tenantId])).rowCount
    ).toBe(1);
    const removed = await built!.app.inject({
      method: 'POST',
      url: '/api/v1/automation-tasks/delete',
      headers,
      payload: { id: task.id }
    });
    // B08 additive fact on the wire: how many in-flight admitted occurrences
    // this delete durably stopped (none were live for this task → 0).
    expect(removed.json()).toEqual({ deleted: true, id: task.id, canceledInFlight: 0 });
    expect(
      (await built!.app.inject({ url: `/api/v1/automation-tasks/detail?id=${task.id}`, headers }))
        .statusCode
    ).toBe(404);
    expect(
      (
        await built!.app.inject({ url: `/api/v1/automation-runs?taskId=${task.id}`, headers })
      ).json().data
    ).toHaveLength(1);
  });

  it('persists a conversational creation once and actually executes its occurrence', async () => {
    const host = built!.runtime.context.automation;
    const tools = createSessionAutomationTools({
      service: () => host,
      lifecycle: new AgentLifecycleService(
        new SqlAgentPlatformStore(postgresEngine(pool, { detached: true }), {
          personalDataOwner: 'accountId'
        })
      ),
      resolver: built!.runtime.context.executionBinding,
      workspaceId: 'default'
    });
    const input = {
      task: {
        name: '对话创建周报',
        agentId,
        prompt: 'AUTOMATION_PROMPT',
        schedule: {
          kind: 'once',
          runAt: new Date(Date.now() + 1500).toISOString(),
          timezone: 'Asia/Shanghai'
        }
      }
    };
    const actor = { tenantId, userId };
    const [first, replay] = await Promise.all([
      tools.create(actor, input, 'conversation-run:call'),
      tools.create(actor, input, 'conversation-run:call')
    ]);
    expect(first.task.id).toBe(replay.task.id);
    expect(first.task).toMatchObject({
      source: 'conversation',
      enabled: true,
      permission: 'request_approval'
    });
    expect(first.task.nextDueAt).toBe(input.task.schedule.runAt);
    const read = await built!.app.inject({ url: '/api/v1/automation-tasks', headers });
    expect(read.json().data).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: first.task.id })])
    );
    await until(
      async () =>
        (
          await pool.query(
            "SELECT 1 FROM automation_runs WHERE task_id=$1 AND status='succeeded'",
            [first.task.id]
          )
        ).rowCount === 1
    );
    expect((await pool.query('SELECT trigger_kind FROM agent_executions')).rows).toEqual([
      { trigger_kind: 'conversation_schedule' }
    ]);
    expect(requests).toHaveLength(1);
  });

  it('offers native schedule tools and requires concrete confirmation after account capability grants', async () => {
    conversationStep = 0;
    const available = await built!.app.inject({
      url: '/api/v1/account/permission-activity',
      headers
    });
    expect(available.statusCode, available.body).toBe(200);
    // Session bookkeeping is available through the session boundary and cannot
    // be converted into an ordinary persistent account grant or disable switch.
    for (const id of ['tools.load', 'agent.finish']) {
      const capability = available
        .json()
        .capabilities.find((item: { id: string }) => item.id === id);
      expect(capability?.registered, id).toBe(true);
      for (const enabled of [true, false]) {
        const refused = await built!.app.inject({
          method: 'POST',
          url: '/api/v1/account/capability-settings',
          headers,
          payload: { capability: id, enabled, revision: capability.settingsRevision }
        });
        expect(refused.statusCode, refused.body).toBe(410);
        expect(refused.json().error.code).toBe('capability_settings_retired');
      }
    }
    for (const id of ['automation.catalog', 'automation.list', 'automation.create']) {
      const capability = available
        .json()
        .capabilities.find((item: { id: string }) => item.id === id);
      expect(capability?.registered, id).toBe(true);
    }
    const draft = await built!.app.inject({
      method: 'POST',
      url: '/api/v1/session-drafts',
      headers,
      payload: {}
    });
    const response = await built!.app.inject({
      method: 'POST',
      url: '/api/v1/session-inputs',
      headers,
      payload: {
        submissionToken: draft.json().submissionToken,
        kind: 'advance',
        text: '请用报告助手每周一北京时间九点生成过去七天的报告，保存在产品内。',
        modelId: 'automation-model'
      }
    });
    expect(response.statusCode, response.body).toBeLessThan(300);
    const sessionId = response.json().sessionId;
    let creationConfirmations = 0;
    const conversationTasks = () =>
      pool.query("SELECT id FROM automation_tasks WHERE definition->>'source'='conversation'");
    await until(async () => {
      const session = await built!.app.inject({ url: '/api/v1/sessions/' + sessionId, headers });
      const runId = session.json().session.mainRunId;
      if (!runId) return false;
      const response = await built!.app.inject({
        url: '/api/v1/runs/' + runId + '/approvals',
        headers
      });
      for (const approval of response
        .json()
        .approvals.filter((item: { actionable: boolean }) => item.actionable)) {
        if (approval.capabilityId === 'automation.create') {
          creationConfirmations++;
          expect((await conversationTasks()).rowCount).toBe(0);
        }
        const decided = await built!.app.inject({
          method: 'POST',
          url: '/api/v1/runs/' + runId + '/approvals/' + encodeURIComponent(approval.callId),
          headers,
          payload: { decision: 'approved', requestDigest: approval.requestDigest }
        });
        expect(decided.statusCode, decided.body).toBe(200);
      }
      return (await conversationTasks()).rowCount === 1;
    });
    expect(creationConfirmations).toBe(1);
    await until(
      async () =>
        (
          await pool.query(
            "SELECT 1 FROM agent_calls c JOIN agent_runs r ON r.id=c.run_id WHERE r.session_id=$1 AND c.capability_id='automation.create' AND c.status='succeeded'",
            [sessionId]
          )
        ).rowCount === 1
    );
    const decisions = await pool.query(
      "SELECT c.status,c.approval FROM agent_calls c JOIN agent_runs r ON r.id=c.run_id WHERE r.session_id=$1 AND c.capability_id='automation.create'",
      [sessionId]
    );
    expect(decisions.rows).toHaveLength(1);
    expect(decisions.rows[0]).toMatchObject({
      status: 'succeeded',
      approval: { status: 'approved' }
    });
    const tasks = (await built!.app.inject({ url: '/api/v1/automation-tasks', headers }))
      .json()
      .data.filter((task: { source: string }) => task.source === 'conversation');
    expect(tasks).toHaveLength(1);
    expect(tasks[0]).toMatchObject({
      name: '审批后的周报',
      source: 'conversation',
      creationSession: { id: sessionId, title: expect.any(String) },
      enabled: true,
      schedule: { timezone: 'Asia/Shanghai', time: '09:00', weekdays: [1] }
    });
    expect(tasks[0].nextDueAt).toBeTruthy();
  });

  it('recovers native admission after the mapping write fails and API closes, with one Run and one model call', async () => {
    await pool.query(
      "CREATE FUNCTION fail_execution_link() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'test mapping failure'; END $$"
    );
    await pool.query(
      'CREATE TRIGGER reject_execution_link BEFORE INSERT ON agent_executions FOR EACH ROW EXECUTE FUNCTION fail_execution_link()'
    );
    const task = await create();
    await until(async () => (await pool.query('SELECT 1 FROM agent_runs')).rowCount === 1);
    await built!.app.close();
    built = undefined;
    expect((await pool.query('SELECT 1 FROM agent_executions')).rowCount).toBe(0);
    const before = (await pool.query('SELECT id,binding FROM agent_runs')).rows[0]!;
    await new SqlAutomationStore(postgresEngine(pool)).write(
      { tenantId, userId },
      { prompt: 'LATER_TASK_EDIT', patchFields: ['prompt'] },
      task.id
    );
    await pool.query('DROP TRIGGER reject_execution_link ON agent_executions');
    await pool.query(
      "UPDATE automation_runs SET available_at=now()-interval '1 second',lease_until=NULL WHERE task_id=$1",
      [task.id]
    );
    worker = await composeExecutionWorker({
      modelProviderFetch: createModelProviderFetch({ allowPrivate: true }),
      context: new Context(),
      config,
      mountAutomation,
      mountOffice: cordisOfficeMount()
    });
    expect(worker.automation).toBeTruthy();
    await worker.runOnce();
    await pool.query(
      "UPDATE automation_runs SET available_at=now()-interval '1 second',lease_until=NULL WHERE task_id=$1",
      [task.id]
    );
    await worker.runOnce();
    await until(async () => {
      // A --once worker returns after dispatch, while the model call can still
      // be settling. Drive another pass to reconcile that completed Run.
      await worker!.runOnce();
      const result = await pool.query(
        "SELECT 1 FROM automation_runs WHERE task_id=$1 AND status='succeeded'",
        [task.id]
      );
      return result.rowCount === 1;
    });
    const after = (await pool.query('SELECT id,binding FROM agent_runs')).rows[0]!;
    expect(after).toEqual(before);
    expect(requests).toHaveLength(1);
    expect(
      (await pool.query('SELECT status,agent_execution_id FROM automation_runs')).rows[0]
    ).toMatchObject({
      status: 'succeeded',
      agent_execution_id: expect.stringMatching(
        /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
      )
    });
    expect((await pool.query('SELECT 1 FROM agent_executions')).rowCount).toBe(1);
  }, 30_000);

  it.each(['prepare', 'start'] as const)(
    'a missing local executor during %s leaves the occurrence for a capable worker instead of settling failure',
    async (phase) => {
      const task = await create();
      await built!.app.close();
      built = undefined;
      worker = await composeExecutionWorker({
        modelProviderFetch: createModelProviderFetch({ allowPrivate: true }),
        context: new Context(),
        config,
        mountAutomation,
        mountOffice: cordisOfficeMount()
      });
      const store = new SqlAutomationStore(postgresEngine(pool), {
        now: () => new Date(Date.now() + 2000)
      });
      const unsupported = new NativeAutomationExecution({
        records: new SqlAutomationExecutionRecords(postgresEngine(pool, { detached: true })),
        ledger: new PgRunStore(pool),
        runs: worker.service,
        lifecycle: new AgentLifecycleService(
          new SqlAgentPlatformStore(postgresEngine(pool, { detached: true }), {
            personalDataOwner: 'accountId'
          })
        ),
        workspaceId: config.runtime.workspaceId,
        resolver: {
          resolveForSubmission: async () => ({
            ok: false,
            reason: 'unknown_capability',
            message: 'This test executor lacks the published capability'
          })
        }
      });
      if (phase === 'start')
        vi.spyOn(worker.service, 'submit').mockResolvedValueOnce({
          outcome: 'refused',
          reason: 'unknown_capability',
          message: 'This executor lost the capability after preparation'
        });
      const dispatcher = new AutomationDispatcher(
        store,
        phase === 'prepare' ? unsupported : mountedExecution
      );
      await expect(dispatcher.runOnce()).rejects.toThrow('remains recoverable');
      expect(
        (
          await pool.query(
            'SELECT status,agent_execution_id FROM automation_runs WHERE task_id=$1',
            [task.id]
          )
        ).rows[0]
      ).toMatchObject({ status: 'pending', agent_execution_id: null });
      expect((await pool.query('SELECT 1 FROM agent_runs')).rowCount).toBe(0);
      expect(requests).toHaveLength(0);
      await dispatcher.close();
      await pool.query(
        "UPDATE automation_runs SET available_at=now()-interval '1 second',lease_until=NULL WHERE task_id=$1",
        [task.id]
      );
      await worker.runOnce();
      expect((await pool.query('SELECT status FROM agent_runs')).rows[0]?.status).toBe('succeeded');
      expect(requests).toHaveLength(1);
    }
  );

  it('reports an automation cleanup failure while still releasing the API database pool', async () => {
    const application = built!;
    const host = application.runtime.context.automation;
    const close = host.close.bind(host);
    const end = vi.spyOn(Pool.prototype, 'end');
    const brokenClose = vi.spyOn(host, 'close').mockImplementation(async () => {
      await close();
      throw new Error('Injected automation cleanup failure');
    });
    try {
      await expect(application.app.close()).rejects.toThrow('Resource cleanup failed');
      expect(host.released).toBe(true);
      expect(end).toHaveBeenCalledOnce();
      expect(application.runtime.released).toBe(true);
    } finally {
      built = undefined;
      brokenClose.mockRestore();
      end.mockRestore();
    }
  });

  it.each(['before preparation', 'after preparation'])(
    'FS-R008: the independent worker refuses an owner disabled %s',
    async (phase) => {
      const task = await create({
        name: '下班前的飞书待处理事项',
        prompt: '只读核对我的飞书任务和日程，列出今天仍未完成的事项。'
      });
      const due = (
        await pool.query('SELECT next_due_at FROM automation_tasks WHERE id=$1', [task.id])
      ).rows[0].next_due_at as Date;
      await built!.app.close();
      built = undefined;
      await until(async () => Date.now() > due.getTime());
      worker = await composeExecutionWorker({
        modelProviderFetch: createModelProviderFetch({ allowPrivate: true }),
        context: new Context(),
        config,
        mountAutomation,
        mountOffice: cordisOfficeMount()
      });
      expect(worker.automation).toBeTruthy();
      if (phase === 'after preparation') {
        const store = new SqlAutomationStore(postgresEngine(pool), { now: () => due });
        expect(await store.materializeDue()).toBe(1);
        const work = (await store.claim())!;
        expect(await store.savePrepared(work, await mountedExecution.prepare(work))).toBe(true);
        expect(await store.release(work, 1)).toBe(true);
      }
      await pool.query("UPDATE identity_users SET status='disabled' WHERE id=$1", [userId]);
      await worker.runOnce();
      expect(
        (await pool.query('SELECT status,reason FROM automation_runs WHERE task_id=$1', [task.id]))
          .rows[0]
      ).toMatchObject({ status: 'failed', reason: 'account_disabled' });
      expect((await pool.query('SELECT 1 FROM agent_runs')).rowCount).toBe(0);
      expect(requests).toHaveLength(0);
    }
  );

  it('refuses another owner, forged actor fields and an unpublished model override without model effects', async () => {
    const task = await create({ enabled: false });
    const foreign = await built!.app.inject({
      method: 'POST',
      url: '/api/v1/auth/register',
      payload: { email: 'other@example.test', password: 'other-password-123' }
    });
    const cookieHeader = foreign.headers['set-cookie'];
    const cookie = (Array.isArray(cookieHeader) ? cookieHeader[0] : cookieHeader)?.split(';')[0];
    if (!cookie) throw new Error('Cookie missing');
    const otherHeaders = { cookie };
    expect(
      (await built!.app.inject({ url: '/api/v1/automation-tasks', headers: otherHeaders })).json()
        .data
    ).toEqual([]);
    expect(
      (
        await built!.app.inject({
          url: `/api/v1/automation-tasks/detail?id=${task.id}`,
          headers: otherHeaders
        })
      ).statusCode
    ).toBe(403);
    expect(
      (
        await built!.app.inject({
          method: 'POST',
          url: '/api/v1/automation-tasks/enablement',
          headers: otherHeaders,
          payload: { id: task.id, enabled: true }
        })
      ).statusCode
    ).toBe(403);
    expect(
      (
        await built!.app.inject({
          method: 'POST',
          url: '/api/v1/automation-tasks/update',
          headers,
          payload: { id: task.id, ownerUserId: 'forged', name: 'Forged', patchFields: ['name'] }
        })
      ).statusCode
    ).toBe(400);
    const refused = await create({ modelId: 'not-in-publication' });
    await until(
      async () =>
        (
          await pool.query("SELECT 1 FROM automation_runs WHERE task_id=$1 AND status='failed'", [
            refused.id
          ])
        ).rowCount === 1
    );
    expect(requests).toHaveLength(0);
    expect(
      (await pool.query('SELECT reason FROM automation_runs WHERE task_id=$1', [refused.id]))
        .rows[0].reason
    ).toBe('automation_model_not_in_publication');
  });
});
