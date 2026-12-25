import { setLocalPluginAvailability } from './helpers/local-application-permissions.js';
import { expectedToolApprovals } from './fixtures/expected-tool-approvals.js';
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { expect, it, vi } from 'vitest';
import { callableToolNames } from '../scripts/acceptance/native-tool-result.mjs';
import { SessionGoalContinuation } from '@keeco/session';
import { ContextPolicyService } from '@keeco/harness';
import { configSchema } from '@keeco/config';
import { SqliteDatabase } from '@keeco/storage';
import {
  confirmedContextOverflow,
  reducedContextRecoveryInput
} from '../packages/execution-plane/src/harness/context-overflow.js';
import { Session, SessionId, type SessionEvent } from '@keeco/harness/runtime/session';
import { startPersonalLocal } from './helpers/warm-personal-local.js';
import { codingSkillDefinitions } from '../packages/plugins/src/modules/coding/index.js';
import { withoutToolReceipt } from './helpers/native-peer-tool.js';
import { localRunLedger } from '../apps/api/src/local-run-ledger.js';

type WireRequest = {
  stream?: boolean;
  max_tokens?: number;
  tools?: { function: { name: string } }[];
  messages: { role: string; content?: unknown }[];
};

it('refuses direct coding skill pins, permits model reads and enforces task modes and output recovery', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-coding-skills-'));
  const repository = join(root, 'project');
  await mkdir(repository);
  await writeFile(join(repository, 'hello.ts'), 'export const answer = 41;\n');
  const largeSource = '// source evidence\n' + 'const readable = true;\n'.repeat(800);
  await writeFile(join(repository, 'large.ts'), largeSource);
  await writeFile(join(repository, 'AGENTS.md'), 'Keep exported names unchanged.\n');
  let host: Awaited<ReturnType<typeof startPersonalLocal>> | undefined;
  let mode: 'ask' | 'plan' | 'execute' = 'ask';
  let step = 0;
  let skillRead: unknown;
  const approvals = expectedToolApprovals(['workspace.files.edit']);
  let compact = false;
  let semantic = false;
  let overflow = false;
  let overflowRejected = false;
  let summaries = 0;
  let observedSummary: boolean;
  let expectedSummarySessions = 0;
  let observingPressure = false;
  const pressureEvidence: {
    estimated: number;
    available: number;
    recovery: boolean;
    reduction: string;
  }[] = [];
  const reduce = ContextPolicyService.prototype.reduction;
  vi.spyOn(ContextPolicyService.prototype, 'reduction').mockImplementation(async function (
    this: ContextPolicyService,
    ...args
  ) {
    const result = await reduce.apply(this, args);
    if (observingPressure)
      pressureEvidence.push({
        estimated: args[0].estimatedInputTokens,
        available: args[0].availableInputTokens,
        recovery: args[0].recovery,
        reduction: result.value
      });
    return result;
  });
  let goalBudget = false;
  let goalCompletion = false;
  let reviews = 0;
  const completionObjective = '核对 hello.ts 的答案为 42，并报告整个目标完成。';
  let version: number;
  let wireError: unknown;
  const seen: WireRequest[] = [];
  const wire = createServer(async (req, res) => {
    try {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const body = JSON.parse(Buffer.concat(chunks).toString()) as WireRequest;
      if (!body.stream) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            choices: [
              { message: { role: 'assistant', content: '编程技能核验' }, finish_reason: 'stop' }
            ]
          })
        );
        return;
      }
      if (JSON.stringify(body.messages).includes('运行记录压缩器')) {
        summaries++;
        expect(body.tools ?? []).toHaveLength(0);
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.end(
          `data: ${JSON.stringify({ choices: [{ index: 0, delta: { role: 'assistant', content: '已读取 large.ts，后续需要回读历史结果；未修改文件。' }, finish_reason: null }] })}\n\n` +
            `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 } })}\n\ndata: [DONE]\n\n`
        );
        return;
      }
      seen.push(body);
      if (compact && overflow && step === 5 && !overflowRejected) {
        overflowRejected = true;
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            error: { code: 'context_length_exceeded', message: 'fixture context rejected' }
          })
        );
        return;
      }
      const names = callableToolNames(body);
      const last = body.messages.filter((message) => message.role === 'tool').at(-1);
      let call: { name: string; arguments: string } | undefined;
      const readStep = mode === 'execute' ? 2 : 3;
      const reviewing =
        goalCompletion &&
        JSON.stringify(body.messages).includes(
          'Independently verify the entire original objective'
        ) &&
        !names.length;
      let decision;
      if (reviewing) {
        expect(JSON.stringify(body.messages)).toContain('answer = 42');
        expect(JSON.stringify(body.messages)).toContain(reviews ? '答案是 42' : '答案是 41');
        decision = JSON.stringify(
          reviews++ === 0
            ? { choice: 'revise', reason: '报告与文件内容不符。' }
            : { choice: 'accept', reason: '报告符合文件内容。' }
        );
      } else if (goalCompletion) {
        if (step === 0)
          call = {
            name: 'tools_load',
            arguments: JSON.stringify({ names: ['workspace.files.read', 'agent.finish'] })
          };
        else if (step === 1)
          call = { name: 'workspace_files_read', arguments: JSON.stringify({ path: 'hello.ts' }) };
        else if (step === 2 || step === 3) {
          expect(JSON.stringify(last)).toContain(
            step === 2 ? 'answer = 42' : 'goal_review_revision_required'
          );
          call = {
            name: 'agent_finish',
            arguments: JSON.stringify({
              status: 'completed',
              summary: step === 2 ? '答案是 41' : '答案是 42',
              goalCompletion: {
                objective: completionObjective,
                summary: '项目文件答案已确认为 42。',
                criteria: [
                  {
                    requirement: '读取实际 hello.ts 并确认 answer 为 42',
                    callIds: ['coding-call-2']
                  }
                ]
              }
            })
          };
        } else
          throw new Error(
            'Goal completion must not start another inference: ' + JSON.stringify(last)
          );
      } else if (goalBudget) {
        expect(body.max_tokens).toBe(1024);
        call =
          step === 0
            ? {
                name: 'tools_load',
                arguments: JSON.stringify({ names: ['workspace.files.read'] })
              }
            : {
                name: 'workspace_files_read',
                arguments: JSON.stringify({ path: 'hello.ts' })
              };
      } else if (compact) {
        if (step === 0) {
          call = {
            name: 'tools_load',
            arguments: JSON.stringify({ names: ['workspace.files.read'] })
          };
        } else if (step <= 4) {
          // Request the full character page so this exercises large-result offload.
          // The default first 80 lines of this fixture are under the offload threshold.
          call = {
            name: 'workspace_files_read',
            arguments: JSON.stringify({ path: 'large.ts', offset: 0 })
          };
        } else if (step === 5) {
          const receipts = body.messages
            .filter((message) => message.role === 'tool')
            .map((message) => {
              try {
                return JSON.parse(withoutToolReceipt(String(message.content))) as Record<
                  string,
                  unknown
                >;
              } catch {
                return {};
              }
            });
          const offloaded = receipts.find(
            (receipt) =>
              (receipt.historicalEvidence as { version?: string } | undefined)?.version ===
              'coding-current-run-v1'
          );
          const summary = body.messages
            .filter((message) => message.role === 'user')
            .map((message) => {
              try {
                return JSON.parse(String(message.content));
              } catch {
                return null;
              }
            })
            .find((value) => value?.kind === 'historical-run-summary');
          observedSummary = Boolean(summary);
          expect(
            overflow ? Boolean(summary) : Boolean(summary || offloaded),
            `governed request must contain the adopted history view (semantic=${semantic}, overflow=${overflow}, summaries=${summaries}, bytes=${JSON.stringify(body).length})`
          ).toBe(true);
          if (!overflow)
            expect(receipts.slice(-2).every((receipt) => receipt.text === largeSource)).toBe(true);
          if (offloaded) {
            const expanded = structuredClone(body);
            expanded.messages = expanded.messages.map((message) => {
              if (message.role !== 'tool') return message;
              const receipt = JSON.parse(withoutToolReceipt(String(message.content))) as Record<
                string,
                unknown
              >;
              if (!receipt.historicalEvidence) return message;
              const { historicalEvidence: _reference, ...metadata } = receipt;
              return { ...message, content: JSON.stringify({ ...metadata, text: largeSource }) };
            });
            expect(Buffer.byteLength(JSON.stringify(body))).toBeLessThan(
              Buffer.byteLength(JSON.stringify(expanded))
            );
          }
          const read = summary
            ? summary.receipts.find(
                (receipt: { tool: string }) => receipt.tool === 'workspace.files.read'
              ).read
            : (
                offloaded!.historicalEvidence as {
                  read: { callId: string; expectedDigest: string };
                }
              ).read;
          call = {
            name: 'agent_result',
            arguments: JSON.stringify({
              callId: read.callId,
              part: 'result',
              maxCharacters: 32_768,
              expectedDigest: read.expectedDigest
            })
          };
        } else {
          const readback = JSON.parse(withoutToolReceipt(String(last?.content)));
          expect(JSON.parse(readback.content).text).toBe(largeSource);
        }
      } else if (step === 0 || (mode !== 'execute' && step === 1)) {
        if (step === 1)
          expect(JSON.stringify(last)).toContain(
            'Only tools currently available for this run can be discovered'
          );
        call = {
          name: 'tools_load',
          arguments: JSON.stringify({
            names:
              step === 0
                ? ['workspace.files.read', 'workspace.files.edit', 'skill.read']
                : ['workspace.files.read', 'skill.read']
          })
        };
      } else if (step === readStep - 1) {
        call = { name: 'skill_read', arguments: JSON.stringify({ name: 'coding-development' }) };
      } else if (step === readStep) {
        skillRead = JSON.parse(withoutToolReceipt(String(last?.content)));
        if (mode !== 'execute') expect(names).not.toContain('workspace_files_edit');
        call = { name: 'workspace_files_read', arguments: JSON.stringify({ path: 'hello.ts' }) };
      } else if (step === readStep + 1) {
        const result = JSON.parse(
          typeof last?.content === 'string'
            ? withoutToolReceipt(last.content)
            : JSON.stringify(last?.content)
        );
        expect(JSON.stringify(result)).toContain('export const answer = 41;');
        expect(JSON.stringify(result)).toContain('Keep exported names unchanged.');
        version = result.file.version;
        if (mode === 'execute')
          call = {
            name: 'workspace_files_edit',
            arguments: JSON.stringify({
              path: 'hello.ts',
              oldString: '41',
              newString: '42',
              expectedVersion: version
            })
          };
      }
      if (call) expect(names, JSON.stringify({ mode, step, last })).toContain(call.name);
      approvals.observe(call);
      if (!reviewing) step += 1;
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const delta = call
        ? {
            role: 'assistant',
            tool_calls: [{ index: 0, id: `coding-call-${step}`, type: 'function', function: call }]
          }
        : { role: 'assistant', content: decision ?? '已根据实际项目文件完成核验。' };
      for (const choice of [
        { index: 0, delta, finish_reason: null },
        { index: 0, delta: {}, finish_reason: call ? 'tool_calls' : 'stop' }
      ])
        res.write(
          `data: ${JSON.stringify({ id: 'coding-wire', object: 'chat.completion.chunk', choices: [choice] })}\n\n`
        );
      if (goalBudget)
        res.write(
          `data: ${JSON.stringify({
            id: 'coding-wire',
            object: 'chat.completion.chunk',
            choices: [],
            usage: { prompt_tokens: 60_000, completion_tokens: 1, total_tokens: 60_001 }
          })}\n\n`
        );
      res.end('data: [DONE]\n\n');
    } catch (error) {
      wireError = error;
      res.writeHead(500);
      res.end('fixture assertion failed');
    }
  });
  await new Promise<void>((done) => wire.listen(0, '127.0.0.1', done));
  const config = configSchema.parse({
    personal: {
      dataRoot: join(root, 'data'),
      externalAgents: {
        codex: null,
        claudeCode: null,
        opencode: null,
        zcode: null,
        workbuddy: null
      }
    },
    artifacts: { directory: join(root, 'attachments') },
    identity: {
      mode: 'local-default',
      localOrigin: 'http://127.0.0.1',
      cookieName: 'isolated_coding_skills'
    },
    logging: { level: 'silent' }
  });
  const key = randomBytes(32);
  try {
    host = await startPersonalLocal(config, {
      admissionRuns: true,
      hostKey: {
        id: 'coding-skills-test',
        state: async () => 'available',
        current: async () => ({ keyId: 'coding-skills-test', key }),
        historical: async () => null,
        close: async () => {},
        chooseProjectDirectory: async () => repository
      }
    });
    const denied = await host.app.inject({
      method: 'GET',
      url: '/api/v1/skill',
      headers: { host: '127.0.0.1' }
    });
    expect(denied.statusCode).toBe(401);
    const boot = await host.owners.bootstrap({
      ip: '127.0.0.1',
      userAgent: 'isolated-coding'
    });
    const headers = {
      host: '127.0.0.1',
      origin: 'http://127.0.0.1',
      cookie: `${config.identity.cookieName}=${boot.token}`
    };
    const call = async (method: 'GET' | 'POST', url: string, payload?: object, status = 200) => {
      const result = await host!.app.inject({
        method,
        url,
        headers,
        ...(payload ? { payload } : {})
      });
      expect(result.statusCode, result.body).toBe(status);
      return result.json();
    };
    const catalog = (await call('GET', '/api/v1/skill')).data;
    expect(
      catalog.filter((skill: { key: string }) => skill.key.startsWith('builtin.coding.'))
    ).toHaveLength(4);
    const development = catalog.find(
      (skill: { key: string }) => skill.key === 'builtin.coding.coding-development'
    );
    expect(development.latestPublicationDigest).toMatch(/^sha256:/);
    const provider = await call(
      'POST',
      '/api/v1/model-providers?scope=own',
      {
        providerKey: 'fixture',
        name: '编程隔离模型',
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
        name: '编程隔离模型',
        upstreamModelId: 'fixture',
        protocol: 'openai.chat'
      },
      201
    );
    await call('POST', '/api/self/v1/models/default', { defaultModelId: model.data.id });
    await setLocalPluginAvailability(host, headers, boot.owner.ownerId, 'projects', [
      'projects.files.read',
      'projects.files.write'
    ]);
    const chosen = await call('POST', '/api/v1/projects/local-folder/choose', {});
    const { project } = await call('POST', '/api/v1/projects/local-folder/create', {
      name: '编程技能隔离项目',
      description: '',
      commandKey: 'coding-skills-project',
      selectionToken: chosen.selection.token
    });
    const instruction = codingSkillDefinitions.find(
      (skill) => skill.key === development.key
    )!.instruction;
    let plannedSession: string | undefined;
    let reviewedPlan: import('@keeco/contracts').SessionPlanReference | undefined;
    for (const next of ['ask', 'plan', 'execute'] as const) {
      mode = next;
      step = 0;
      skillRead = undefined;
      approvals.reset();
      seen.length = 0;
      const draft = await call('POST', '/api/v1/session-drafts', {}, 201);
      const request = {
        submissionToken: draft.submissionToken,
        ...(next === 'execute' ? { sessionId: plannedSession, reviewedPlan } : {}),
        kind: 'advance',
        text: '读取项目并核验答案，执行方式允许时将 41 改成 42。',
        projectId: project.id,
        executionOptions: { taskMode: mode }
      };
      if (next === 'ask') {
        const rejected = await call(
          'POST',
          '/api/v1/session-inputs',
          {
            ...request,
            skills: [{ skillId: development.id, revisionId: development.latestRevisionId }]
          },
          422
        );
        expect(rejected.error).toMatchObject({
          code: 'model_admission_refused',
          message: 'skill_selection_unauthorized'
        });
        expect(seen).toHaveLength(0);
      }
      const accepted = await call('POST', '/api/v1/session-inputs', request, 202);
      await expect
        .poll(
          async () => {
            if (wireError) throw wireError;
            const session = await call('GET', `/api/v1/sessions/${accepted.sessionId}`);
            await approvals.answer(call, session.session.mainRunId);
            return (await host!.runs!.store.getRun(session.session.mainRunId))?.status;
          },
          { timeout: 20000 }
        )
        .toBe('succeeded');
      const firstTools = callableToolNames(seen[0]!);
      expect(firstTools).toContain('tools_load');
      const loadedTools = callableToolNames(seen[next === 'execute' ? 1 : 2]!);
      expect(loadedTools).toContain('workspace_files_read');
      expect(loadedTools.includes('workspace_files_edit')).toBe(next === 'execute');
      expect(firstTools.includes('workspace_files_edit')).toBe(next === 'execute');
      if (next === 'plan') {
        plannedSession = accepted.sessionId;
        await expect
          .poll(
            async () => (await call('GET', `/api/v1/sessions/${plannedSession}/plan-review`)).plan,
            { timeout: 10000 }
          )
          .toBeTruthy();
        const review = (await call('GET', `/api/v1/sessions/${plannedSession}/plan-review`)).plan;
        reviewedPlan = review.reference;
        expect(review.reference.projectId).toBe(project.id);
        expect(review.markdown).toContain('已根据实际项目文件完成核验');
        const invalid = await call('POST', '/api/v1/session-drafts', {}, 201);
        const rejected = await call(
          'POST',
          '/api/v1/session-inputs',
          {
            submissionToken: invalid.submissionToken,
            sessionId: plannedSession,
            kind: 'advance',
            text: '按此方案执行',
            executionOptions: { taskMode: 'execute' },
            reviewedPlan: { ...reviewedPlan, digest: '0'.repeat(64) }
          },
          409
        );
        expect(rejected.error.code).toBe('plan_review_stale');
      }
      if (next === 'execute') {
        expect(accepted.sessionId).toBe(plannedSession);
        expect(JSON.stringify(seen)).toContain('用户已审阅的实施方案');
        expect(
          (await call('GET', `/api/v1/sessions/${plannedSession}/plan-review`)).plan
        ).toBeNull();
      }
      expect(wireError).toBeUndefined();
      expect(seen).toHaveLength(next === 'execute' ? 6 : 5);
      if (next === 'execute')
        expect(JSON.stringify(seen.at(-1)?.messages.at(-1))).toContain('missing-full');
      expect(
        seen[0]!.messages.some(
          (message) => message.role === 'system' && String(message.content).includes(instruction)
        )
      ).toBe(false);
      expect(skillRead).toMatchObject({
        name: 'coding-development',
        instructions: [{ revisionId: development.latestRevisionId, text: instruction }]
      });
      expect(JSON.stringify(seen)).not.toContain(
        codingSkillDefinitions
          .find((skill) => skill.key.endsWith('coding-review'))!
          .instruction.slice(0, 70)
      );
      expect(await readFile(join(repository, 'hello.ts'), 'utf8')).toBe(
        `export const answer = ${mode === 'execute' ? 42 : 41};\n`
      );
    }
    for (const contextCase of ['output', 'pressure', 'overflow']) {
      semantic = contextCase !== 'output';
      overflow = contextCase === 'overflow';
      overflowRejected = false;
      observedSummary = false;
      observingPressure = true;
      const summaryCallsBefore = summaries;
      // The text estimator counts roughly four UTF-8 bytes per token. Keep the
      // automatic-compaction fixture under pressure. Recoverable output may
      // reduce pressure enough without a model summary; the overflow case and
      // native-run-compaction tests separately verify required summarization.
      if (semantic)
        await call('POST', `/api/v1/models/update?scope=own&id=${model.data.id}`, {
          contextLength: overflow ? 1_000_000 : 32_768,
          maxOutputTokens: 4096
        });
      compact = true;
      mode = 'ask';
      step = 0;
      approvals.reset();
      seen.length = 0;
      const compactDraft = await call('POST', '/api/v1/session-drafts', {}, 201);
      const compactInput = await call(
        'POST',
        '/api/v1/session-inputs',
        {
          submissionToken: compactDraft.submissionToken,
          projectId: project.id,
          kind: 'advance',
          text: 'Inspect large.ts repeatedly and recover an old result without executing the original command again.',
          executionOptions: { taskMode: 'ask' }
        },
        202
      );
      await expect
        .poll(
          async () => {
            if (wireError) throw wireError;
            const session = await call('GET', `/api/v1/sessions/${compactInput.sessionId}`);
            return (await host!.runs!.store.getRun(session.session.mainRunId))?.status;
          },
          { timeout: 20000 }
        )
        .toBe('succeeded');
      expect(wireError).toBeUndefined();
      expect(seen).toHaveLength(overflow ? 8 : 7);
      if (overflow) expect(overflowRejected).toBe(true);
      expect(await readFile(join(repository, 'large.ts'), 'utf8')).toBe(largeSource);
      if (observedSummary) expectedSummarySessions++;
      if (overflow) expect(summaries).toBeGreaterThan(summaryCallsBefore);
    }
    observingPressure = false;
    overflow = false;
    // A bounded Goal uses the same native harness, real HTTP gateway and
    // durable SQLite reservations as ordinary project work.
    goalBudget = true;
    seen.length = 0;
    step = 0;
    await call('POST', `/api/v1/models/update?scope=own&id=${model.data.id}`, {
      contextLength: 100_000,
      maxOutputTokens: 1024
    });
    const sourceDraft = await call('POST', '/api/v1/session-drafts', {}, 201);
    const source = await call('POST', '/api/v1/session-inputs', {
      submissionToken: sourceDraft.submissionToken,
      projectId: project.id,
      kind: 'context',
      text: 'Continue inspecting the project within the authorized token budget.'
    });
    plannedSession = source.sessionId;
    expect(seen).toHaveLength(0);
    const wakeSpy = vi.spyOn(SessionGoalContinuation.prototype, 'wakeOne');
    const goalDraft = await call('POST', '/api/v1/session-drafts', {}, 201);
    const created = await call(
      'POST',
      `/api/v1/sessions/${plannedSession}/goals`,
      {
        creationToken: goalDraft.submissionToken,
        draftId: goalDraft.draftId,
        objective: 'Continue inspecting the project within the authorized token budget.',
        sourceInput: { inputId: source.inputId, inputSeq: source.inputSeq },
        execution: {
          modelId: model.data.id,
          plugins: [],
          connectors: [],
          attachmentVersionIds: [],
          skills: [],
          executionOptions: { taskMode: 'execute', approvalMode: 'on_demand' }
        },
        nextWake: new Date().toISOString(),
        quota: { maxWakes: 10, maxElapsedMs: 60_000, maxTokens: 161_025 },
        continuationPolicy: { intervalMs: 1000 }
      },
      201
    );
    expect(created.goal.quota.maxTokens).toBe(161_025);
    expect(created.goal.authorization).toEqual({ principalId: boot.owner.userId });
    const storedGoal = await host.runtime.context.personalLocalSessions.store.getGoal(
      { tenantId: created.goal.tenantId },
      plannedSession!,
      created.goal.id
    );
    expect(storedGoal?.authorization).toMatchObject({
      principalId: boot.owner.userId,
      sourceInputSeq: source.inputSeq,
      execution: {
        modelId: model.data.id,
        executionOptions: { taskMode: 'execute', approvalMode: 'on_demand' }
      }
    });
    await expect
      .poll(
        async () => {
          if (wireError) throw wireError;
          const current = await call('GET', `/api/v1/sessions/${plannedSession}/goals`);
          const wakeResult = wakeSpy.mock.results.at(-1);
          if (wakeResult?.type === 'return') {
            const outcome = await wakeResult.value;
            if (outcome.outcome === 'submit_refused' || outcome.outcome === 'error')
              throw new Error(JSON.stringify(outcome));
          }
          return {
            status: current.goals.find((goal: { id: string }) => goal.id === created.goal.id)
              ?.status,
            calls: seen.length,
            wake: wakeResult?.type === 'return' ? await wakeResult.value : null
          };
        },
        { timeout: 20_000 }
      )
      .toMatchObject({ status: 'budget_exhausted' });
    expect(seen).toHaveLength(2);
    const budgetView = await call('GET', `/api/v1/sessions/${plannedSession}/goals`);
    expect(
      budgetView.goals.find((goal: { id: string }) => goal.id === created.goal.id)?.tokenUsage
    ).toEqual({ status: 'available', charged: 120_002, reserved: 0, remaining: 41_023 });
    const goalEvents = await host.runtime.context.personalLocalSessions.store.listEvents(
      { tenantId: created.goal.tenantId },
      plannedSession!,
      { limit: 1000 }
    );
    expect(
      goalEvents.events.some(
        (event) =>
          event.type === 'goal.stopped' &&
          (event.payload as { reason?: string }).reason === 'quota_model_tokens'
      )
    ).toBe(true);
    expect(await readFile(join(repository, 'hello.ts'), 'utf8')).toBe(
      'export const answer = 42;\n'
    );
    // A real committed agent.finish report closes the whole goal through the
    // scheduler; a normal final answer above did not do so.
    goalBudget = false;
    compact = false;
    goalCompletion = true;
    step = 0;
    seen.length = 0;
    const completionDraft = await call('POST', '/api/v1/session-drafts', {}, 201);
    const completionSource = await call('POST', '/api/v1/session-inputs', {
      submissionToken: completionDraft.submissionToken,
      projectId: project.id,
      kind: 'context',
      text: completionObjective
    });
    const completionCredential = await call('POST', '/api/v1/session-drafts', {}, 201);
    const completionGoal = await call(
      'POST',
      `/api/v1/sessions/${completionSource.sessionId}/goals`,
      {
        creationToken: completionCredential.submissionToken,
        acceptance: { semanticReview: true },
        objective: completionObjective,
        sourceInput: { inputId: completionSource.inputId, inputSeq: completionSource.inputSeq },
        execution: {
          modelId: model.data.id,
          executionOptions: { taskMode: 'execute', approvalMode: 'on_demand' }
        },
        nextWake: new Date().toISOString(),
        quota: { maxWakes: 3, maxElapsedMs: 60000 },
        continuationPolicy: { intervalMs: 1000 }
      },
      201
    );
    await expect
      .poll(
        async () => {
          if (wireError) throw wireError;
          const { goals } = await call(
            'GET',
            `/api/v1/sessions/${completionSource.sessionId}/goals`
          );
          return goals.find((goal: { id: string }) => goal.id === completionGoal.goal.id);
        },
        { timeout: 20000 }
      )
      .toMatchObject({
        status: 'complete',
        nextWake: null,
        completion: {
          kind: 'agent_reported',
          reviewDecisionId: expect.any(String),
          report: { objective: completionObjective },
          evidence: [{ tool: 'workspace.files.read' }]
        }
      });
    expect(reviews).toBe(2);
    expect(seen).toHaveLength(6);

    // Close the owner before reopening its isolated database. Rebuild the native
    // surface from persisted events, including the original hidden tool receipts.
    const databaseFile = host.layout.databaseFile;
    await host.close();
    const reopened = await SqliteDatabase.open(databaseFile);
    try {
      const rows = (
        await reopened.query(
          'SELECT runtime_session_id AS session_id,event FROM agent_session_events ORDER BY runtime_session_id,seq'
        )
      ).rows;
      const grouped = new Map<string, SessionEvent[]>();
      for (const row of rows) {
        const id = String(row.session_id);
        const events = grouped.get(id) ?? [];
        events.push(JSON.parse(String(row.event)) as SessionEvent);
        grouped.set(id, events);
      }
      const summaries = [...grouped.values()].filter((events) =>
        events.some(
          (event) => event.type === 'user/message' && event.data.source.kind === 'run-summary'
        )
      );
      expect(summaries).toHaveLength(expectedSummarySessions);
      const ledger = localRunLedger(reopened);
      for (const events of summaries) {
        const summary = events.find(
          (event) =>
            event.type === 'user/message' &&
            event.data.source.kind === 'run-summary' &&
            event.data.source.recovery
        );
        if (
          summary?.type !== 'user/message' ||
          summary.data.source.kind !== 'run-summary' ||
          !summary.data.source.recovery
        )
          continue;
        const link = summary.data.source.recovery;
        const rows = (
          await reopened.query('SELECT run_id FROM agent_call_correlations WHERE call_id = ?', [
            link.callId
          ])
        ).rows;
        expect(rows).toHaveLength(1);
        const runId = String(rows[0]!.run_id);
        const calls = await ledger.loadCorrelations(runId);
        const failed = calls.find((call) => call.callId === link.callId)!;
        expect(confirmedContextOverflow(failed, link.requestDigest)).toBe(true);
        expect(failed.modelInput!.entry!.attempts).toBe(1);
        // Reconstruct the actual persisted crash window before the successor intent.
        const previousSeq = (failed.modelInput!.request.boundary as { seq: number }).seq;
        const earlierCalls = calls.filter(
          (call) =>
            call.intentRecordedAt &&
            Date.parse(call.intentRecordedAt) <= summary.time &&
            (call.kind !== 'model' ||
              (!!call.modelInput &&
                Number((call.modelInput.request.boundary as { seq: number }).seq) <= previousSeq))
        );
        expect(
          reducedContextRecoveryInput(
            events.filter((event) => event.seq <= summary.seq),
            earlierCalls,
            runId
          )
        ).toEqual(failed.modelInput);
      }

      expect(
        summaries
          .flat()
          .some(
            (event) =>
              event.type === 'user/message' &&
              event.data.source.kind === 'run-summary' &&
              event.data.source.recovery?.attempt === 1
          )
      ).toBe(true);
      for (const events of summaries) {
        expect(
          events.filter(
            (event) => event.type === 'tool/call' && event.data.name === 'workspace.files.read'
          )
        ).toHaveLength(4);
        expect(
          events.some(
            (event) =>
              event.type === 'tool/result' && JSON.stringify(event.data).includes('source evidence')
          )
        ).toBe(true);
        const restored = Session.create(SessionId('persisted-compaction'), events);
        expect(
          restored.deriveMessages().some((message) => message.source.kind === 'run-summary')
        ).toBe(true);
        expect(JSON.stringify(restored.deriveMessages())).toContain('Inspect large.ts repeatedly');
      }
    } finally {
      await reopened.close();
    }
  } finally {
    if (process.env.KEECO_CONTEXT_PRESSURE_DIAGNOSTICS === '1')
      process.stderr.write(`fixture-context-pressure ${JSON.stringify(pressureEvidence)}\n`);
    vi.restoreAllMocks();
    await host?.close();
    wire.closeAllConnections();
    await new Promise<void>((done) => wire.close(() => done()));
    await rm(root, { recursive: true, force: true });
  }
  // Eight bounded sessions plus startup, approvals, durable recovery and cleanup.
  // Keep each session polling deadline unchanged; budget their combined runtime.
}, 240000);
