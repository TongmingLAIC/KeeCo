import assert from 'node:assert/strict';
import { channel } from 'node:diagnostics_channel';
import { performance } from 'node:perf_hooks';
import { scoreHarnessTask, scorePptDelivery } from './harness-efficiency-score.mjs';
import {
  budgetedReadbacks,
  observeLocalInference,
  summarizeInference
} from './harness-efficiency-meter.mjs';
import {
  catalogScope,
  classifyRunTools,
  isDiscoveryTool,
  summarizeHarnessReport
} from './harness-efficiency-summary.mjs';
import { createHash, randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { configSchema } from '@keeco/config';
import { startPersonalLocal } from '../../apps/api/dist/local-entry.js';
import { allocateLoopbackPort } from '../../apps/desktop/dist/config-bootstrap.js';
import { observeProcess, profileWindow } from './harness-efficiency-timing.mjs';
import { reconcileAttempts } from './harness-efficiency-usage.mjs';
import { pluginTool } from '../lib/plugin-tools.mjs';

// Answers, file contents, tool arguments and error messages stay in the scorer.
function publicResult(result) {
  const {
    id,
    sample,
    elapsedMs,
    firstVisibleAnswerMs,
    pollMs,
    passed,
    efficiency,
    providerCalls,
    usage,
    reconciliation,
    fixture,
    denied,
    firstCatalogResult,
    deliveryVerified
  } = result;
  return {
    id,
    sample,
    pollMs,
    passed,
    elapsedMs,
    firstVisibleAnswerMs,
    efficiency,
    usage,
    reconciliation,
    fixture,
    denied,
    firstCatalogResult,
    deliveryVerified,
    limitReached: result.limitReached,
    compaction: result.compaction
      ? { status: result.compaction.status, throughSeq: result.compaction.throughSeq }
      : undefined,
    ...(result.failure ? { failure: true } : {}),
    providerCalls: providerCalls?.map(({ schemas, toolMessages, ...call }) => ({
      ...call,
      toolCount: schemas?.length,
      receiptCount: toolMessages?.length
    })),
    turns: result.turns.map(({ final, failure, ...turn }) => ({
      ...turn,
      ...(failure ? { failureCode: failure.code } : {})
    })),
    tools: result.tools?.map(
      ({
        name,
        callId,
        searchRound,
        catalogScope,
        ok,
        dispatched,
        read,
        repeatedRead,
        resultElapsedMs,
        receiptCharacters,
        modelResultCharacters,
        failure
      }) => ({
        name,
        callId,
        searchRound,
        catalogScope,
        ok,
        dispatched,
        read,
        repeatedRead,
        resultElapsedMs,
        receiptCharacters,
        modelResultCharacters,
        ...(failure ? { failure: true } : {})
      })
    )
  };
}

export async function runEfficiency({
  upstream,
  output,
  selectedTasks,
  repeats,
  isolatedInference = false,
  plansEnabled = true,
  reuseModelTransport = process.argv.includes('--reuse-model-transport'),
  sessionGuidanceVersion = process.argv.includes('--compact-session-guidance') ? 2 : 1,
  reasoningEffort,
  sessionContinuityVersion = process.argv.includes('--session-continuity') ? 1 : undefined,
  prepareFixture,
  verify
}) {
  const { DesktopExternalAgentLibrary } = await pluginTool('agents.desktop');
  assert(!prepareFixture || (verify && !isolatedInference));
  assert([1, 2, 5].includes(sessionGuidanceVersion));
  assert(reasoningEffort === undefined || ['low', 'high'].includes(reasoningEffort));
  if (reasoningEffort)
    assert(
      upstream.parameterProfile?.controls.some(
        (control) =>
          control.id === 'reasoning.effort' &&
          control.options?.some((option) => option.value === reasoningEffort)
      ),
      'This model profile does not offer the requested reasoning effort.'
    );
  assert(sessionContinuityVersion === undefined || sessionContinuityVersion === 1);
  const root = await mkdtemp(join(tmpdir(), 'keeco-harness-efficiency-'));
  const port = await allocateLoopbackPort();
  const origin = 'http://127.0.0.1:' + port;
  const key = randomBytes(32);
  const report = {
    inference: isolatedInference && !verify ? 'isolated' : 'fixture',
    repeats,
    model: upstream.modelId,
    nodeVersion: process.version,
    requestLimit: upstream.requestLimit,
    spendLimitMicros: upstream.spendLimitMicros,
    pricingDigest: upstream.pricing
      ? createHash('sha256').update(JSON.stringify(upstream.pricing)).digest('hex')
      : undefined,
    plansEnabled,
    reuseModelTransport,
    sessionGuidanceVersion,
    reasoningEffort,
    parameterProfileDigest: upstream.parameterProfile
      ? createHash('sha256').update(JSON.stringify(upstream.parameterProfile)).digest('hex')
      : undefined,
    protocol: upstream.protocol,
    sessionContinuityVersion,
    contextLength: upstream.contextLength ?? null,
    maxOutputTokens: upstream.maxOutputTokens,
    taskDigest: createHash('sha256')
      .update(
        JSON.stringify(
          selectedTasks.map(({ id, prompts, attachmentText, project }) =>
            project
              ? [id, prompts, attachmentText, project]
              : attachmentText === undefined
                ? [id, prompts]
                : [id, prompts, attachmentText]
          )
        )
      )
      .digest('hex'),
    startedAt: new Date().toISOString(),
    results: []
  };
  await mkdir(dirname(resolve(output)), { recursive: true });
  const persist = () =>
    writeFile(
      output,
      JSON.stringify({ ...report, results: report.results.map(publicResult) }, null, 2) + '\n',
      { mode: 0o600 }
    );
  const trace = observeProcess();
  const readbacks = budgetedReadbacks(sessionContinuityVersion);
  const meter = await observeLocalInference(upstream, { ...trace, readbacks });
  // The isolated host runs one task at a time, including any parallel searches within it.
  const catalog = channel('keeco.session.catalog.stage');
  const stages = [];
  const recordStage = (stage) => stages.push(stage);
  catalog.subscribe(recordStage);
  let host, cookie;
  async function api(path, data, headers = {}) {
    const res = await host.app.inject({
      method: data === undefined ? 'GET' : 'POST',
      url: path,
      headers: { host: '127.0.0.1:' + port, origin, ...(cookie ? { cookie } : {}), ...headers },
      ...(data === undefined ? {} : { payload: data })
    });
    assert(res.statusCode < 300, path + ' ' + res.statusCode);
    if (res.headers['set-cookie']) cookie = [].concat(res.headers['set-cookie'])[0].split(';')[0];
    return res.json();
  }
  try {
    host = await startPersonalLocal(
      configSchema.parse({
        server: { port },
        identity: {
          mode: 'local-default',
          localOrigin: origin,
          cookieName: 'efficiency_' + port
        },
        personal: { dataRoot: join(root, 'data') },
        artifacts: { directory: join(root, 'attachments') },
        logging: { level: process.argv.includes('--diagnostics') ? 'warn' : 'silent' }
      }),
      {
        admissionRuns: true,
        sessionPlans: plansEnabled,
        reuseModelTransport,
        sessionGuidanceVersion,
        sessionContinuityVersion,
        nativeAgentLibrary: new DesktopExternalAgentLibrary(root),
        userTerminalHome: root,
        localPathSearchHome: root,
        hostKey: {
          id: 'efficiency',
          state: async () => 'available',
          current: async () => ({ keyId: 'efficiency', key }),
          historical: async () => null,
          close: async () => {}
        }
      }
    );
    const bootstrap = await host.owners.bootstrap({
      ip: '127.0.0.1',
      userAgent: 'efficiency-acceptance'
    });
    cookie = 'efficiency_' + port + '=' + bootstrap.token;
    const directory = '/api/v1/standard-plugins/installations';
    for (const item of await api(directory)) {
      if (
        item.revision.packageKey === '@keeco/plugins/sessions' &&
        item.installation.desiredState !== 'enabled'
      )
        await api(directory + '/' + item.installation.id + '/enable', {
          expectedControlVersion: item.installation.controlVersion
        });
    }
    const provider = (
      await api('/api/v1/model-providers?scope=own', {
        providerKey: 'benchmark',
        name: 'Benchmark',
        baseUrl: meter.baseUrl,
        apiKey: meter.apiKey,
        ...(upstream.spendLimitMicros ? { spendLimitMicros: upstream.spendLimitMicros } : {})
      })
    ).data;
    if (upstream.spendLimitMicros)
      assert.equal(provider.spendLimitMicros, upstream.spendLimitMicros);
    const model = (
      await api('/api/v1/models?scope=own', {
        providerId: provider.id,
        modelId: upstream.modelId,
        upstreamModelId: upstream.modelId,
        name: upstream.modelId,
        protocol: upstream.protocol,
        ...(upstream.parameterProfile
          ? {
              protocolCapabilities: {
                [upstream.protocol]: { parameterProfile: upstream.parameterProfile }
              }
            }
          : {})
      })
    ).data;
    await api('/api/v1/models/update?scope=own&id=' + model.id, {
      ...(upstream.contextLength != null ? { contextLength: upstream.contextLength } : {}),
      maxOutputTokens: upstream.maxOutputTokens,
      ...(upstream.pricing ? { pricing: upstream.pricing } : {})
    });
    await api('/api/self/v1/models/default', { defaultModelId: model.id });
    if (prepareFixture) await prepareFixture(api);
    const db = host.runtime.context.sqliteDatabase;
    const query = async (sql, params = []) => (await db.query(sql, params)).rows;
    const projects = new Map();
    for (const { id, project } of selectedTasks) {
      if (!project) continue;
      const created = await api('/api/v1/projects', { ...project, commandKey: 'efficiency-' + id });
      projects.set(id, created.project.id);
    }
    for (const [sample, task] of Array.from({ length: repeats }, (_, i) =>
      i % 2 ? selectedTasks.toReversed() : selectedTasks
    )
      .flat()
      .entries()) {
      const result = {
        id: task.id,
        sample: Math.floor(sample / selectedTasks.length) + 1,
        turns: [],
        pollMs: task.pollMs ?? 0,
        passed: false
      };
      stages.length = 0;
      report.results.push(result);
      const { sessionId } = await api('/api/v1/sessions', {
        commandKey: 'efficiency-' + task.id + '-' + result.sample,
        title: task.id
      });
      const previewItems = new Map();
      const previewAt = new Map();
      const unsubscribe = host.bridge.previewHub.subscribe(sessionId, (frame) => {
        if (typeof frame.delta !== 'string' || !frame.delta.trim()) return;
        if (frame.contentKind === 'text' && !previewAt.has(frame.itemId))
          previewAt.set(frame.itemId, performance.now());
        previewItems.set(frame.itemId, frame.runId);
      });
      const capture = trace.capture(db, sessionId, host.runtime.context.personalLocalRuns.store);
      const itemsPath = '/api/v1/sessions/' + sessionId + '/items?conversation=1';
      const readItems = () => db.withOperationLabel('items', () => api(itemsPath));
      let start, startedAt, settledAt, firstAnswer, taskError;
      const windows = [];
      try {
        for (const prompt of task.prompts) {
          if (task.compactBeforeFinal && result.turns.length === task.prompts.length - 1)
            result.compaction = await api(
              '/api/v1/sessions/' + sessionId + '/context/compact/automatic',
              {
                modelId: model.id
              }
            );
          let attachmentId;
          let reference = '';
          if (['attachment', 'graph', 'core-readback'].includes(task.id)) {
            const attachmentText = task.attachmentText ?? '批号 MICA-742，共 37 件。';
            const form = new globalThis.FormData();
            form.append(
              'file',
              new globalThis.Blob([attachmentText], { type: 'text/plain' }),
              '入库记录.txt'
            );
            const upload = new globalThis.Request(origin, { method: 'POST', body: form });
            const res = await host.app.inject({
              method: 'POST',
              url: '/api/v1/agent-attachments',
              headers: {
                host: '127.0.0.1:' + port,
                origin,
                cookie,
                'content-type': upload.headers.get('content-type')
              },
              payload: Buffer.from(await upload.arrayBuffer())
            });
            assert.equal(res.statusCode, 201);
            const uploaded = res.json();
            attachmentId = uploaded.id;
            if (task.id === 'graph')
              result.fixtureResource = {
                resourceId: 'artifact:' + (uploaded.artifactId ?? attachmentId),
                versionRef: 'sha256:' + createHash('sha256').update(attachmentText).digest('hex')
              };
            if (['graph', 'core-readback'].includes(task.id))
              reference =
                '\n附件 resourceId 为 artifact:' +
                (uploaded.artifactId ?? attachmentId) +
                '，versionRef 为 sha256:' +
                createHash('sha256').update(attachmentText).digest('hex');
          }
          const draft = await api('/api/v1/session-drafts', {});
          const submitted = performance.now();
          startedAt ??= Date.now();
          const input = await api('/api/v1/session-inputs', {
            submissionToken: draft.submissionToken,
            ...(sessionId ? { sessionId } : {}),
            kind: 'advance',
            modelId: model.id,
            text: prompt + reference,
            ...(attachmentId ? { attachmentVersionIds: [attachmentId] } : {}),
            executionOptions: {
              approvalMode: 'full_access',
              ...(reasoningEffort
                ? { modelParameters: { 'reasoning.effort': reasoningEffort } }
                : {}),
              taskMode: ['brief', 'direct', 'history', 'history-compact'].includes(task.id)
                ? 'ask'
                : 'execute'
            }
          });
          assert.equal(input.sessionId, sessionId);
          const accepted = performance.now();
          start ??= accepted;
          assert(Number.isSafeInteger(input.inputSeq));
          const event = await capture.wait(
            input.inputSeq,
            task.timeoutMs ?? (task.id === 'office-ppt' ? 420000 : 180000),
            result.pollMs,
            readItems
          );
          settledAt = event?.endedAt ?? performance.now();
          if (!event) {
            result.turns.push({ status: 'timeout' });
            windows.push([accepted, settledAt]);
            break;
          }
          const from = Math.min(accepted, settledAt);
          windows.push([from, settledAt]);
          // Only committed main-run evidence stops the clock. A last-page refresh
          // may still be required before the projected answer can be inspected.
          const expires = performance.now() + 5000;
          let turn;
          do {
            const { items } = await readItems();
            const settled = items.find(
              (item) =>
                item.payload.lastEventType === 'run.settled' && item.payload.runId === event.runId
            );
            if (settled) {
              const p = settled.payload;
              const final = items.find((x) => x.itemId === p.resultItemId);
              if (p.status === 'succeeded' && p.resultItemId && !final) {
                await delay(100);
                continue;
              }
              const visible = previewAt.get(p.resultItemId);
              const displayedAt = performance.now();
              const answerAt = visible ?? (final?.payload.text?.trim() ? displayedAt : undefined);
              firstAnswer ??= answerAt;
              turn = {
                inputSeq: input.inputSeq,
                admissionMs: Math.round(accepted - submitted),
                displayMs: Math.round(displayedAt - settledAt),
                firstAnswerMs: answerAt == null ? null : Math.round(Math.max(0, answerAt - from)),
                answerSource: visible != null ? 'preview' : answerAt != null ? 'items' : null,
                runId: p.runId,
                status: p.status,
                final: final?.payload.text ?? '',
                finalCharacters: final?.payload.text?.trim().length ?? 0,
                resultItemId: p.resultItemId,
                intermediatePreviews: [...previewItems].filter(
                  ([itemId, runId]) => runId === p.runId && itemId !== p.resultItemId
                ).length,
                intermediateReplies: items.filter(
                  (x) =>
                    x.kind === 'agent_message' &&
                    x.itemId !== p.resultItemId &&
                    x.payload.runId === p.runId &&
                    x.payload.text?.trim()
                ).length,
                publicAnswerCopies: final?.payload.text
                  ? items.filter(
                      (x) => x.payload.runId === p.runId && x.payload.text === final.payload.text
                    ).length
                  : 0,
                visibleSummaryChars: items
                  .filter((x) => x.payload.runId === p.runId)
                  .reduce((sum, x) => sum + (x.payload.reasoningSummary?.length ?? 0), 0),
                ...(p.failure ? { failure: p.failure } : {})
              };
              break;
            }
            await delay(100);
          } while (performance.now() < expires);
          assert(turn, 'Settlement did not converge to a visible item');
          result.turns.push(turn);
          if (turn.status !== 'succeeded') break;
        }
      } catch (error) {
        taskError = error;
        result.failure = true;
      } finally {
        unsubscribe();
        capture.stop();
      }
      result.firstVisibleAnswerMs =
        firstAnswer == null ? null : Math.round(Math.max(0, firstAnswer - start));
      result.elapsedMs =
        start == null ? null : Math.max(0, Math.round((settledAt ?? performance.now()) - start));
      await host.waitForSessionTitles?.();
      const recordedRuns = await query(
        'SELECT id,run_role,parent_run_id FROM agent_runs WHERE session_id=?',
        [sessionId]
      );
      const belongs = (item) =>
        item.sessionId === sessionId || recordedRuns.some((row) => row.id === item.runId);
      result.providerCalls = meter.calls.filter(belongs);
      for (const call of result.providerCalls) {
        const child = recordedRuns.find((row) => row.run_role === 'child' && row.id === call.runId);
        if (child) {
          call.parentRunId = child.parent_run_id;
          if (call.purpose === 'model') call.purpose = 'child';
        }
      }
      const denials = meter.refusals.filter(belongs);
      result.denied = denials.length;
      result.limitReached = denials.some((row) => row.status === 'request_limit');
      const rows = await query(
        'SELECT request_id,protocol,status,error_code,usage_detail,cost_decimal,currency FROM usage_events ORDER BY created_at,id'
      );
      result.usage = rows
        .filter((row) => {
          const attempt = trace.attempts.get(row.request_id);
          return attempt && belongs(attempt);
        })
        .map((u) => ({
          requestId: u.request_id,
          status: u.status,
          protocol: u.protocol,
          errorCode: u.error_code,
          usage: JSON.parse(u.usage_detail),
          costDecimal: u.cost_decimal,
          currency: u.currency
        }));
      if (result.usage.some((u) => u.errorCode?.includes('spend_limit')))
        result.limitReached = true;
      result.reconciliation = reconcileAttempts(
        result.providerCalls,
        result.usage,
        upstream.protocol
      );
      result.efficiency = summarizeInference(result.providerCalls);
      for (const [index, [from, to]] of windows.entries()) {
        const turn = result.turns[index];
        if (!turn) continue;
        turn.profile = profileWindow(
          from,
          to,
          result.providerCalls,
          capture.timings,
          capture.operations
        );
        const byteAt = result.providerCalls.find(
          (call) => call.runId === turn.runId && call.purpose === 'model'
        )?.firstByteAt;
        turn.firstByteMs = byteAt == null ? null : Math.max(0, Math.round(byteAt - from));
      }
      result.tools = [];
      const budget = readbacks?.sample(result.providerCalls);
      let round = 0;
      for (const { id: runId } of recordedRuns.filter((row) => row.run_role !== 'child')) {
        const classify = classifyRunTools();
        const calls = await query(
          "SELECT call_id,provider_or_tool AS name,intent,receipt,receipt_recorded_at FROM agent_call_correlations WHERE run_id=? AND kind='tool' ORDER BY intent_recorded_at",
          [runId]
        );
        // A single model response may issue several searches in parallel.
        const searchRounds = new Map();
        if (calls.some((c) => isDiscoveryTool(c.name))) {
          const models = await query(
            "SELECT json_extract(receipt,'$.result.toolCalls') AS calls FROM agent_call_correlations WHERE run_id=? AND kind='model' ORDER BY intent_recorded_at",
            [runId]
          );
          for (const model of models) {
            round++;
            for (const call of JSON.parse(model.calls) ?? [])
              searchRounds.set('tool:' + call.id, round);
          }
        }
        for (const c of calls) {
          const rec = JSON.parse(c.receipt ?? 'null');
          const intent = JSON.parse(c.intent ?? '{}');
          const value = rec?.result?.value;
          if (!intent.notDispatched)
            budget?.record(
              runId,
              c.call_id,
              c.name,
              intent.executionPin?.operation ??
                (c.name === 'office.use' ? intent.arguments?.operation : undefined),
              rec
            );
          result.tools.push({
            name: c.name,
            sideEffect: intent.sideEffect,
            ...classify(intent),
            catalogScope: catalogScope(c.name),
            ...(isDiscoveryTool(c.name) ? { searchRound: searchRounds.get(c.call_id) } : {}),
            ...(isDiscoveryTool(c.name) &&
            c.name !== 'tools.load' &&
            intent.arguments?.source !== 'market' &&
            Array.isArray(value?.items)
              ? { catalogItems: value.items }
              : {}),
            ...(task.project && ['project.search', 'project.read'].includes(c.name)
              ? {
                  observedProject: (value?.projects ?? [value?.project]).some(
                    (project) =>
                      project?.id === projects.get(task.id) &&
                      project.description === task.project.description
                  )
                }
              : {}),
            ...(c.name === 'automation.list' && Array.isArray(value?.tasks)
              ? { taskCount: value.tasks.length }
              : {}),
            ...(c.name === 'tools.load' ? { searchArguments: intent.arguments } : {}),
            resultElapsedMs: c.receipt_recorded_at
              ? Date.parse(c.receipt_recorded_at) - startedAt
              : null,
            callId: c.call_id,
            ...(c.name === 'agent.result'
              ? {
                  sourceTool: value?.tool,
                  sourceCallId: value?.callId,
                  part: value?.part,
                  offset: value?.offset,
                  readbackContainsFixture:
                    value?.content?.includes('批号 MICA-742，共 37 件。') === true,
                  idsInReadPage:
                    typeof value?.content === 'string'
                      ? [
                          ...new Set(
                            value.content.match(/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/gi) ??
                              []
                          )
                        ]
                      : []
                }
              : {}),
            ...(c.name === 'session.resource.read' ? { sourceText: value?.text } : {}),
            ...(c.name === 'agent.executePlan'
              ? {
                  graphStatus: value?.status,
                  childRunId: value?.childRunId,
                  graphNodes: value?.nodes?.map(({ node, status, operation }) => ({
                    node,
                    status,
                    operation
                  })),
                  observedText:
                    value?.result &&
                    Object.values(value.result).includes('批号 MICA-742，共 37 件。'),
                  observedDigest:
                    value?.result &&
                    Object.values(value.result).includes(result.fixtureResource?.versionRef),
                  graphProposal: intent.arguments
                }
              : {}),
            ...(c.name === 'agent.plan'
              ? { plannedSteps: value?.steps?.map((step) => step.text) }
              : {}),
            ...(c.name === 'agent.finish' ? { finishStatus: value?.status } : {}),
            ...(Array.isArray(value?.loadedTools) ? { loadedTools: value.loadedTools } : {}),
            modelResultCharacters: Math.max(
              0,
              ...result.providerCalls.flatMap((call) =>
                call.toolMessages
                  .filter((message) => 'tool:' + message.callId === c.call_id)
                  .map((message) => message.characters)
              )
            ),
            receiptCharacters: typeof value === 'undefined' ? 0 : JSON.stringify(value).length,
            operation: intent.executionPin?.operation ?? intent.arguments?.operation,
            ok: rec?.outcome === 'succeeded' && rec?.result?.isError !== true,
            ...(rec?.outcome === 'failed' || rec?.result?.isError === true
              ? {
                  failure: {
                    message: rec?.result?.error?.message ?? rec?.reason,
                    arguments: intent.arguments
                  }
                }
              : {}),
            ...(task.id === 'office-ppt' &&
            value?.format === 'pptx' &&
            Array.isArray(value.metadata?.slides)
              ? {
                  documentView: {
                    documentId: value.documentId,
                    version: value.version,
                    digest: value.digest,
                    slides: value.metadata.slides.map((slide) =>
                      (slide.elements ?? []).map((element) => element.text ?? '').join('\n')
                    )
                  }
                }
              : {}),
            ...(task.id === 'office-ppt' && value?.attachmentId && value?.format === 'pptx'
              ? {
                  exportedFile: {
                    documentId: value.documentId,
                    version: value.version,
                    digest: value.digest,
                    attachmentId: value.attachmentId,
                    name: value.name,
                    sizeBytes: value.sizeBytes
                  }
                }
              : {}),
            ...((intent.executionPin?.operation ?? intent.arguments?.operation) === 'listthemes' ||
            c.name.endsWith('listthemes')
              ? {
                  themeIds: (value?.templates ?? [])
                    .filter(
                      (t) => t.kind === 'theme' && t.origin === 'builtin' && t.format === 'pptx'
                    )
                    .map((t) => t.templateId)
                }
              : {})
          });
        }
      }
      if (stages.length) result.efficiency.catalogStages = stages.splice(0);
      if (budget) result.efficiency.budgetedReadbacks = budget.summarize();
      for (const call of result.providerCalls) {
        if (call.parentRunId && !call.parentCallId)
          call.parentCallId = result.tools.find((tool) => tool.childRunId === call.runId)?.callId;
      }
      const work = result.tools.findIndex(
        (tool) =>
          tool.ok &&
          (tool.name === 'office.listthemes' ||
            (tool.name === 'office.use' && tool.operation === 'listthemes'))
      );
      if (work >= 0)
        result.firstCatalogResult = {
          precedingCalls: work,
          elapsedMs: result.tools[work].resultElapsedMs
        };
      if (verify && !taskError) {
        await persist();
        result.fixture = verify(result);
        assert(result.reconciliation.ok, JSON.stringify(result.reconciliation));
        result.passed = result.fixture?.passed !== false;
      } else result.passed = !taskError && scoreHarnessTask(result);
      if (task.id === 'office-ppt') result.deliveryVerified = scorePptDelivery(result.tools);
      result.efficiency.discoveryCalls = result.tools.filter((tool) =>
        isDiscoveryTool(tool.name)
      ).length;
      await persist();
      console.log(
        JSON.stringify({
          id: task.id,
          pass: result.passed,
          elapsedMs: result.elapsedMs,
          requests: result.usage.length
        })
      );
      if (!result.passed) process.exitCode = 1;
      if (taskError) throw taskError;
      if (result.turns.at(-1)?.status === 'timeout')
        throw Error('Timed-out run still active; do not attribute later calls to the next task');
    }
    // Catch orphan attempts as well as receipts: dropping both sides from the
    // same sample must never produce a successful reconciliation.
    const credited = new Set(report.results.flatMap((sample) => sample.providerCalls));
    const assigned = new Set(
      report.results.flatMap((sample) => sample.usage.map((row) => row.requestId))
    );
    const receipts = await query(
      "SELECT request_id FROM usage_events WHERE COALESCE(error_code,'') <> 'admission_refused'"
    );
    report.unassigned = {
      attempts: meter.calls.filter((call) => !credited.has(call)).length,
      receipts: receipts.filter((row) => !assigned.has(row.request_id)).length
    };
    if (report.unassigned.attempts || report.unassigned.receipts) process.exitCode = 1;
  } finally {
    catalog.unsubscribe(recordStage);
    trace.close();
    try {
      await host?.close();
    } finally {
      await meter.close();
      await upstream.close();
      await rm(root, { recursive: true, force: true });
      report.summary = summarizeHarnessReport(report).overall;
      await persist();
    }
  }
  return report;
}
