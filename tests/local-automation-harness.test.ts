import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { expect, it } from 'vitest';
import { callableTools } from '../scripts/acceptance/native-tool-result.mjs';
import { configSchema } from '@keeco/config';
import { newEntityId } from '@keeco/ids';
import { openSqliteAutomationStore } from '@keeco/automation';
import { AgentLifecycleService, openSqliteAgentPlatformStore } from '@keeco/agent-platform';
import { PgMirroringSessionLedgerQueries } from '../packages/agent-runtime/src/store/session-ledger.js';
import { startPersonalLocal } from './helpers/warm-personal-local.js';

it.each(['loop', 'graph', 'plugin'])(
  'executes a scheduled %s through personal-local Session with its current authority',
  async (kind) => {
    const root = await mkdtemp(join(tmpdir(), 'keeco-automation-harness-'));
    let host: Awaited<ReturnType<typeof startPersonalLocal>> | undefined;
    const seen: unknown[] = [];
    const wire = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const body = JSON.parse(Buffer.concat(chunks).toString());
      seen.push(body);
      if (!body.stream) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            choices: [
              { message: { role: 'assistant', content: '隔离自动化' }, finish_reason: 'stop' }
            ]
          })
        );
        return;
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const brief =
        kind === 'plugin' &&
        callableTools(body).find((tool) => tool.function.name === 'knowledge_brief');
      const alreadyCalled = body.messages.some((m: { role: string }) => m.role === 'tool');
      const callBrief = brief && !alreadyCalled;
      const delta = callBrief
        ? {
            tool_calls: [
              {
                index: 0,
                id: 'brief-call',
                type: 'function',
                function: {
                  name: brief.function.name,
                  arguments: JSON.stringify({ request: '生成本期简报' })
                }
              }
            ]
          }
        : { content: '隔离自动化已完成' };
      res.end(
        `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: null }] })}\n\ndata: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: callBrief ? 'tool_calls' : 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } })}\n\ndata: [DONE]\n\n`
      );
    });
    await new Promise<void>((done) => wire.listen(0, '127.0.0.1', done));
    const sources = JSON.stringify([{ name: '技术动态', listing: 'https://example.org/news' }]);
    const sourcesPath = join(root, 'sources.json');
    if (kind === 'plugin') await writeFile(sourcesPath, sources);
    const config = configSchema.parse({
      artifacts: { directory: join(root, 'attachments') },
      ...(kind === 'plugin'
        ? {
            knowledgeSubscription: {
              // Extra hosts are page-owned now; the custom listing host is admitted at run time.
              configuration: {
                sourcesPath,
                sourcesSha256: createHash('sha256').update(sources).digest('hex')
              }
            }
          }
        : {}),
      personal: {
        dataRoot: root,
        externalAgents: {
          codex: null,
          claudeCode: null,
          opencode: null,
          zcode: null,
          workbuddy: null
        }
      },
      identity: {
        mode: 'local-default',
        localOrigin: 'http://127.0.0.1',
        cookieName: 'isolated_automation'
      },
      logging: { level: 'silent' }
    });
    const key = randomBytes(32);
    const options = {
      admissionRuns: true,
      userTerminalHome: join(root, 'home'),
      hostKey: {
        id: 'isolated',
        state: async () => 'available' as const,
        current: async () => ({ keyId: 'isolated', key }),
        historical: async () => null,
        close: async () => {}
      }
    };
    try {
      host = await startPersonalLocal(config, options);
      const boot = await host.owners.bootstrap({
        ip: '127.0.0.1',
        userAgent: 'isolated-automation'
      });
      const headers = {
        host: '127.0.0.1',
        origin: 'http://127.0.0.1',
        cookie: `${config.identity.cookieName}=${boot.token}`
      };
      const call = async (method: 'GET' | 'POST', url: string, payload?: object, status = 200) => {
        const r = await host!.app.inject({ method, url, headers, ...(payload ? { payload } : {}) });
        expect(r.statusCode, r.body).toBe(status);
        return r.json();
      };
      const provider = await call(
        'POST',
        '/api/v1/model-providers?scope=own',
        {
          providerKey: 'isolated',
          name: '隔离模型',
          baseUrl: `http://127.0.0.1:${(wire.address() as { port: number }).port}/v1`,
          apiKey: 'fixture-only'
        },
        201
      );
      const model = await call(
        'POST',
        '/api/v1/models?scope=own',
        {
          providerId: provider.data.id,
          modelId: 'fixture',
          name: '隔离模型',
          upstreamModelId: 'fixture',
          protocol: 'openai.chat'
        },
        201
      );
      await call('POST', '/api/self/v1/models/default', { defaultModelId: model.data.id });
      if (kind === 'plugin') {
        const planUrl = '/api/v1/knowledge-subscription/plans';
        const fields = { name: '工程周报', sources: ['技术动态'], focus: '部署成本' };
        const plan = await call('POST', planUrl, fields);
        const actor = { tenantId: boot.owner.tenantId, userId: boot.owner.userId };
        const { context, composition } = host.runtime;
        const creator = context.automationCreator;
        const ref = { provider: 'knowledge-subscription', id: plan.id };
        const catalog = () => creator.invoke('catalog', actor, {}, '');
        expect(await catalog()).toMatchObject({
          agents: [],
          resources: [{ name: plan.name, ref }]
        });
        expect(await context.automation.listResources({ ...actor, userId: newEntityId() })).toEqual(
          []
        );
        expect(await call('GET', '/api/v1/automation-tasks/resources')).toMatchObject({
          data: [{ ref }]
        });
        const task = {
          name: '每周工程动态',
          prompt: '用我的工程周报方案生成简报。',
          resources: [ref],
          schedule: {
            kind: 'once',
            runAt: new Date(Date.now() + 3500).toISOString(),
            timezone: 'Asia/Shanghai'
          }
        };
        await expect(
          creator.invoke(
            'create',
            actor,
            { task: { ...task, resources: [{ ...ref, id: newEntityId() }] } },
            'missing'
          )
        ).rejects.toThrow();
        const { project } = await call('POST', '/api/v1/projects', {
          name: '工程项目',
          description: '',
          commandKey: 'automation-project'
        });
        const source = await call(
          'POST',
          '/api/v1/sessions',
          {
            title: '项目会话',
            commandKey: 'project-conversation',
            projectId: project.id
          },
          201
        );
        // Start the scheduling window after setup; authorization can take several
        // seconds on CI, and an expired one-shot is correctly saved as disabled.
        task.schedule.runAt = new Date(Date.now() + 30_000).toISOString();
        const receipt = await creator.invoke(
          'create',
          actor,
          { task },
          'schedule-plan',
          source.sessionId
        );
        expect(receipt).toMatchObject({
          saved: true,
          task: { agentId: '', resources: [ref], enabled: true, source: 'conversation' }
        });
        const taskId = (receipt.task as { id: string }).id;
        await composition.setEnabled('keeco-knowledge-subscription', false);
        expect(await catalog()).toMatchObject({ resources: [] });
        expect(await context.automation.get(actor, taskId)).toMatchObject({ resources: [ref] });
        await composition.setEnabled('keeco-knowledge-subscription', true);
        expect(await catalog()).toMatchObject({ resources: [{ ref }] });
        await call('POST', planUrl + '/' + plan.id + '/update', {
          ...fields,
          name: '工程观察',
          focus: '推理性能',
          version: 1
        });
        const scheduler = context.automation;
        await expect
          .poll(
            async () => {
              await scheduler.runOnce();
              return (await scheduler.listRuns(actor, taskId))[0];
            },
            { timeout: 45000, interval: 100 }
          )
          .toMatchObject({ pendingInteraction: true });
        const [pending] = await scheduler.listRuns(actor, taskId);
        const session = (await call('GET', '/api/v1/sessions/' + pending!.sessionId)).session;
        expect(session).toMatchObject({
          title: task.name,
          scheduledTask: true,
          projectId: project.id
        });
        const projectPage = await call('POST', '/api/v1/projects/session-pages', {
          queries: [{ projectIds: [project.id] }]
        });
        expect(projectPage.pages[0].sessions).toContainEqual(
          expect.objectContaining({ id: session.id, scheduledTask: true })
        );
        const approvals = (await call('GET', `/api/v1/runs/${session.mainRunId}/approvals`))
          .approvals;
        expect(approvals).toHaveLength(1);
        const queries = new PgMirroringSessionLedgerQueries(context.sqliteDatabase);
        const attached = await host.runs!.store.getRun(session.mainRunId);
        const guards = await queries.nativeSubjectGuards(attached!);
        expect(guards?.length).toBeGreaterThan(0);
        await expect(
          context.sqliteDatabase.withCommitGuard(guards!, () =>
            context.sqliteDatabase.query('UPDATE automation_runs SET owner_user_id=? WHERE id=?', [
              newEntityId(),
              pending!.id
            ])
          )
        ).rejects.toThrow();
        expect((await scheduler.listRuns(actor, taskId))[0]?.id).toBe(pending!.id);
        const approval = approvals[0];
        expect(approval.capabilityId).toBe('knowledge.brief');
        await call(
          'POST',
          `/api/v1/runs/${session.mainRunId}/approvals/${encodeURIComponent(approval.callId)}`,
          {
            decision: 'rejected',
            requestDigest: approval.requestDigest
          }
        );
        await expect
          .poll(
            async () => {
              await scheduler.runOnce();
              return (await scheduler.listRuns(actor, taskId))[0];
            },
            { timeout: 18000, interval: 100 }
          )
          .toMatchObject({ status: 'failed' });
        const runs = await scheduler.listRuns(actor, taskId);
        expect(runs).toHaveLength(1);
        const runRow = (
          await context.sqliteDatabase.query('SELECT id FROM agent_runs WHERE session_id=?', [
            runs[0]!.sessionId!
          ])
        ).rows[0]!;
        const run = await host.runs!.store.getRun(String(runRow.id));
        expect(run?.binding).toMatchObject({
          agent: null,
          principal: { source: 'automation', subject: { id: actor.userId } },
          tools: [
            { capability: 'knowledge.brief', sessionPlugin: { config: { planId: plan.id } } },
            { capability: 'knowledge.video', sessionPlugin: { config: { planId: plan.id } } }
          ],
          pluginComposition: [
            { entry: { config: { plan: { id: plan.id, focus: '推理性能', version: 2 } } } }
          ]
        });
        expect(seen.length).toBeGreaterThan(0);
        return;
      }
      const revision = await call(
        'POST',
        `/api/v1/models/${model.data.id}/publication-revisions`,
        {},
        201
      );
      const agent = await call(
        'POST',
        '/api/v1/agents',
        {
          name: '隔离发布智能体',
          spec:
            kind === 'graph'
              ? JSON.parse(
                  execFileSync(
                    process.execPath,
                    [
                      'node_modules/tsx/dist/cli.mjs',
                      '--tsconfig',
                      'src/client/tsconfig.json',
                      'tests/fixtures/agent-definition/from-client.mjs',
                      JSON.stringify({
                        key: 'isolated-graph',
                        name: '隔离图智能体',
                        goal: 'ISOLATED-PUBLISHED-INSTRUCTIONS-4A7',
                        modelId: revision.modelId,
                        modelCatalogId: model.data.id,
                        modelRevisionDigest: revision.revisionDigest
                      })
                    ],
                    { encoding: 'utf8' }
                  )
                ).runnableAgent
              : {
                  apiVersion: 'agent.tlaic.io/v1alpha1',
                  kind: 'Agent',
                  metadata: { key: 'isolated', name: '隔离发布智能体' },
                  instructions: { system: 'ISOLATED-PUBLISHED-INSTRUCTIONS-4A7' },
                  executionRequirements: {
                    deploymentTarget: 'platform',
                    networkPolicy: 'isolated',
                    sandboxProvider: ''
                  },
                  dependencyRequirements: [
                    { id: 'language', kind: 'model', revisionDigest: revision.revisionDigest }
                  ]
                }
        },
        201
      );
      if (kind === 'graph') {
        const draft = await call('GET', `/api/v1/agents/draft?agentId=${agent.id}`);
        const debug = await call(
          'POST',
          '/api/v1/agents/session-debug-snapshots',
          { agentId: agent.id, spec: draft.spec },
          201
        );
        const debugDraft = await call('POST', '/api/v1/session-drafts', {}, 201);
        const debugTurn = await call(
          'POST',
          '/api/v1/session-inputs',
          {
            submissionToken: debugDraft.submissionToken,
            kind: 'advance',
            text: 'Verify the isolated draft before publication.',
            agentDebug: debug
          },
          202
        );
        let debugRun: Awaited<ReturnType<NonNullable<typeof host.runs>['store']['getRun']>> = null;
        for (let i = 0; i < 240; i++) {
          const row = (
            await host.runtime.context.sqliteDatabase.query(
              'SELECT id FROM agent_runs WHERE session_id=? LIMIT 1',
              [debugTurn.sessionId]
            )
          ).rows[0];
          debugRun = row ? await host.runs!.store.getRun(String(row.id)) : null;
          if (debugRun && ['succeeded', 'failed', 'canceled'].includes(debugRun.status)) break;
          await new Promise((done) => setTimeout(done, 30));
        }
        expect(debugRun?.status, JSON.stringify(debugRun?.failure)).toBe('succeeded');
        expect(debugRun?.binding?.agentDebug).toEqual(debug);
        const history = await call(
          'GET',
          `/api/v1/agents/session-debug-sessions?agentId=${agent.id}`
        );
        expect(history.sessions.map((item: { sessionId: string }) => item.sessionId)).toContain(
          debugTurn.sessionId
        );
        const normal = await call('GET', '/api/v1/sessions');
        expect(JSON.stringify(normal)).not.toContain(debugTurn.sessionId);
        expect(
          (await call('GET', `/api/v1/agents/session-debug-sessions?agentId=${newEntityId()}`))
            .sessions
        ).toEqual([]);
      }
      const built = await call(
        'POST',
        `/api/v1/agents/candidates/build?agentId=${agent.id}`,
        { expectedDraftVersion: 1 },
        201
      );
      const admitted = await call(
        'POST',
        `/api/v1/agents/candidates/admission-decisions?agentId=${agent.id}&candidateId=${built.candidate.id}`,
        {},
        201
      );
      expect(admitted.decision.outcome).toBe('approved');
      const activated = await call(
        'POST',
        '/api/v1/agents/personal-use-activation',
        { agentId: agent.id, revisionId: admitted.revision.id },
        201
      );
      expect(
        (await call('GET', '/api/self/v1/agent-center/agents')).data.map(
          (a: { id: string }) => a.id
        )
      ).toContain(agent.id);
      const directDraft = await call('POST', '/api/v1/session-drafts', {}, 201);
      const direct = await call(
        'POST',
        '/api/v1/session-inputs',
        {
          submissionToken: directDraft.submissionToken,
          kind: 'advance',
          text: 'Execute the installed Agent from an ordinary conversation.',
          agentId: agent.id
        },
        202
      );
      let directRun: Awaited<ReturnType<NonNullable<typeof host.runs>['store']['getRun']>> = null;
      for (let i = 0; i < 240; i++) {
        const row = (
          await host.runtime.context.sqliteDatabase.query(
            'SELECT id FROM agent_runs WHERE session_id=? ORDER BY created_at LIMIT 1',
            [direct.sessionId]
          )
        ).rows[0];
        directRun = row ? await host.runs!.store.getRun(String(row.id)) : null;
        if (directRun && ['succeeded', 'failed', 'canceled'].includes(directRun.status)) break;
        await new Promise((done) => setTimeout(done, 30));
      }
      expect(directRun?.status, JSON.stringify(directRun?.failure)).toBe('succeeded');
      expect(directRun?.binding?.agent?.agentId).toBe(agent.id);
      const actor = { tenantId: boot.owner.tenantId, userId: boot.owner.userId };
      const scheduler = host.runtime.context.automation;
      // Freeze polling while staging an overdue task with the same storage API.
      await scheduler.close();
      const now = new Date();
      const past = new Date(now.getTime() - 60_000);
      const store = await openSqliteAutomationStore(host.runtime.context.sqliteDatabase, {
        now: () => past
      });
      const task = await store.write(actor, {
        name: '退出期间到期',
        prompt: 'Complete the isolated scheduled work.',
        agentId: agent.id,
        enabled: true,
        schedule: { kind: 'once', runAt: new Date(now.getTime() - 30_000).toISOString() }
      });
      expect(await store.listRuns(actor)).toEqual([]);
      await host.close();
      host = await startPersonalLocal(config, options);
      const service = host.runtime.context.automation;
      let runs: Awaited<ReturnType<typeof service.listRuns>> = [];
      for (let i = 0; i < 180; i++) {
        await service.runOnce();
        runs = await service.listRuns(actor, task.id);
        if (runs[0]?.status === 'succeeded') break;
        await new Promise((done) => setTimeout(done, 50));
      }
      expect(runs).toHaveLength(1);
      expect(runs[0], JSON.stringify(runs)).toMatchObject({
        status: 'succeeded',
        pendingInteraction: false
      });
      expect(runs[0]?.sessionId).toMatch(/^[0-9a-f-]{36}$/);
      expect(JSON.stringify(seen)).toContain('ISOLATED-PUBLISHED-INSTRUCTIONS-4A7');
      await service.runOnce();
      expect(await service.listRuns(actor, task.id)).toHaveLength(1);
      expect(await service.listRuns({ ...actor, userId: newEntityId() })).toEqual([]);
      expect(
        (await call('GET', `/api/v1/sessions/${runs[0]!.sessionId}/items`)).items.length
      ).toBeGreaterThan(0);
      const agents = await openSqliteAgentPlatformStore(host.runtime.context.sqliteDatabase);
      const lifecycle = new AgentLifecycleService(agents);
      expect(
        (
          await lifecycle.resolveInstalledConfig({
            tenantId: actor.tenantId,
            agentId: agent.id,
            allowGraph: true
          })
        ).release.id
      ).toBe(activated.release.id);
      await call(
        'POST',
        `/api/v1/agents/releases/revocations?releaseId=${activated.release.id}`,
        { reasonCode: 'isolated-revoke' },
        201
      );
      await expect(
        lifecycle.resolveInstalledConfig({
          tenantId: actor.tenantId,
          agentId: agent.id,
          allowGraph: true
        })
      ).rejects.toMatchObject({ code: 'agent_release_revoked' });
      await service.close();
      const due = await openSqliteAutomationStore(host.runtime.context.sqliteDatabase, {
        now: () => past
      });
      const revoked = await due.write(actor, {
        name: '撤销后补跑',
        prompt: 'Must not reach model.',
        agentId: agent.id,
        enabled: true,
        schedule: { kind: 'once', runAt: new Date(now.getTime() - 30_000).toISOString() }
      });
      const count = seen.length;
      await host.close();
      host = await startPersonalLocal(config, options);
      await host.runtime.context.automation.runOnce();
      expect((await host.runtime.context.automation.listRuns(actor, revoked.id))[0]).toMatchObject({
        status: 'failed',
        reason: 'agent_release_revoked'
      });
      expect(seen.length).toBe(count);
      expect(
        (
          await host.app.inject({
            url: '/api/v1/agent-installations',
            headers: { host: '127.0.0.1', origin: 'http://127.0.0.1' }
          })
        ).statusCode
      ).toBe(401);
    } finally {
      await host?.close();
      await new Promise<void>((done) => wire.close(() => done()));
      await rm(root, { recursive: true, force: true });
    }
  },
  90_000
);
