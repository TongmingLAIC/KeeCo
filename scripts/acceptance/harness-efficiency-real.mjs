// Run with Node 24 after building the checkout and starting its normal desktop host.
import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { scoreHarnessTask, scorePptDelivery } from './harness-efficiency-score.mjs';
import { openOwnerDefaultInference } from './owner-default-inference.mjs';
import { observeLocalInference, summarizeInference } from './harness-efficiency-meter.mjs';
import { createHash, randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { configSchema } from '@keeco/config';
import { startPersonalLocal } from '../../apps/api/dist/local-entry.js';
import { allocateLoopbackPort } from '../../apps/desktop/dist/config-bootstrap.js';

const filler = Array.from({ length: 680 }, (_, n) => `Archived row ${n} ${'-'.repeat(88)}`).join(
  '\n'
);
const tasks = [
  {
    id: 'graph',
    prompts: [
      '用 tools.load 加载 agent.executePlan，通过一张图核对附件。建立两个并行分支：content 的 A 读取附件、C 使用 A 返回的 resourceId 和 versionRef 再读取；version 的 B 读取同一附件的 digest。所有节点使用 session.resource.read。join 导出 content.C.text 和 version.B.digest，收到工具的终态结果后再回答。从 content.C.text 提取批号与件数，最终只返回批号与件数，用中文逗号隔开，不输出 digest。件数只写数字，省略标签、单位和句号。'
    ]
  },
  {
    id: 'attachment',
    prompts: ['请从附件中提取批号与件数，用中文逗号隔开。件数只写数字，不加单位。只返回这两个值。']
  },
  {
    id: 'direct',
    prompts: [
      '这是心算题，不需要计划或工具，直接作答。原价 135 元。先打八折再减 12 元，和先减 12 元再打八折，各多少钱，相差多少？只返回三个数。'
    ]
  },
  {
    id: 'planned',
    prompts: [
      '用 agent.plan 记录核对 A、B 两步，然后用 agent.finish 结算。输入已核对，A 的值是 66，B 的值是 63，仅需原样转录；不查询数据库，不需其他工具。最终仅交付一行“A=数字，B=数字”。'
    ]
  },
  {
    id: 'core-readback',
    prompts: [
      '请用 session.resource.read 读取附件，再用 agent.result 读回这次读取的原始 result 回执，核对其中的批号和件数。缺少工具定义时才用 tools.load 加载。必须实际读回原始回执，不能只引用当前输入里的附件文本。最终只返回批号与件数，用中文逗号隔开，不加单位。'
    ]
  },
  {
    id: 'office',
    prompts: [
      '请用 tools.load 搜索 listthemes，再实际查询 Office 的 PPTX 主题目录，从查询返回的内置主题中给我两个不同的主题 ID。只列 ID。'
    ]
  },
  {
    id: 'readback',
    prompts: [
      '搜索 listthemes，实际查询 Office 的 PPTX 主题目录。用 agent.result 读回本次目录调用的原始回执，然后从原始回执给出一个主题 ID。'
    ]
  },
  {
    id: 'office-natural',
    prompts: ['看看 Office 里有哪些 PPT 主题可以用，给我两个内置主题的 ID，只列 ID。']
  },
  {
    id: 'office-route',
    prompts: [
      '请先用 catalog.search 查询本机插件，kind 填 plugin，query 填“Office 主题”。根据目录找到对应的操作，再实际读取 Office 的 PPTX 内置主题。最后只列两个查到的内置主题 ID。'
    ]
  },
  {
    id: 'office-ppt',
    prompts: [
      '帮我做一个 3 页的 PPT，文件名叫“三季度销售复盘”。第 1 页是标题页；第 2 页写三个要点：营收同比增长 12%、新增客户 340 家、平均回款周期 45 天；第 3 页写下一步计划：扩大华东渠道、缩短回款周期。请导出可下载的 PPTX 文件，做完后告诉我文件名和页数。'
    ]
  },
  {
    id: 'history',
    prompts: [
      '这三条是普通对话，无需调用工具。第一批的批号是 QUARTZ-716，状态是待复核。下面是已经归档的抽检流水。收到请只答“收到”。\n' +
        filler.slice(0, Math.floor(filler.length / 2)),
      '追加记录，负责人代号改为 LIME-39。只答“收到”。\n' +
        filler.slice(Math.floor(filler.length / 2)),
      '这次请返回第一批的批号、当前负责人代号和第一批状态。'
    ]
  }
];
tasks.push({
  ...tasks.find((task) => task.id === 'history'),
  id: 'history-compact',
  compactBeforeFinal: true
});
const output = process.argv[2];
const selected = process.argv[3];
const coreTasks = ['direct', 'attachment', 'planned', 'graph', 'core-readback', 'history'];
assert(
  output && (selected === 'core' || tasks.some((task) => task.id === selected)),
  'Pass a report path and task ID (or core for the application-independent suite).'
);
const repeats = Number(process.argv.find((arg) => arg.startsWith('--repeat='))?.split('=')[1] ?? 1);
assert(Number.isInteger(repeats) && repeats >= 1 && repeats <= 10, 'repeat must be 1..10');
const selectedTasks =
  selected === 'core'
    ? coreTasks.map((id) => tasks.find((task) => task.id === id))
    : tasks.filter((task) => task.id === selected);
const plansEnabled = !process.argv.includes('--without-session-plans');
const upstream = await openOwnerDefaultInference();
const root = await mkdtemp(join(tmpdir(), 'keeco-harness-efficiency-'));
const port = await allocateLoopbackPort();
const origin = 'http://127.0.0.1:' + port;
const key = randomBytes(32);
const report = {
  model: upstream.modelId,
  plansEnabled,
  protocol: upstream.protocol,
  contextLength: upstream.contextLength ?? null,
  maxOutputTokens: upstream.maxOutputTokens,
  taskDigest: createHash('sha256')
    .update(JSON.stringify(tasks.map(({ id, prompts }) => [id, prompts])))
    .digest('hex'),
  startedAt: new Date().toISOString(),
  results: []
};
await mkdir(dirname(resolve(output)), { recursive: true });
const persist = () => writeFile(output, JSON.stringify(report, null, 2) + '\n', { mode: 0o600 });
const meter = await observeLocalInference(upstream);
let host, cookie;
async function api(path, data, headers = {}) {
  const res = await host.app.inject({
    method: data === undefined ? 'GET' : 'POST',
    url: path,
    headers: { host: '127.0.0.1:' + port, origin, ...(cookie ? { cookie } : {}), ...headers },
    ...(data === undefined ? {} : { payload: data })
  });
  assert(res.statusCode < 300, path + ' ' + res.statusCode + ' ' + res.body.slice(0, 300));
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
      userTerminalHome: root,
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
      apiKey: meter.apiKey
    })
  ).data;
  const model = (
    await api('/api/v1/models?scope=own', {
      providerId: provider.id,
      modelId: upstream.modelId,
      upstreamModelId: upstream.modelId,
      name: upstream.modelId,
      protocol: upstream.protocol
    })
  ).data;
  await api('/api/v1/models/update?scope=own&id=' + model.id, {
    ...(upstream.contextLength != null ? { contextLength: upstream.contextLength } : {}),
    maxOutputTokens: upstream.maxOutputTokens
  });
  await api('/api/self/v1/models/default', { defaultModelId: model.id });
  const db = host.runtime.context.sqliteDatabase;
  const query = async (sql, params = []) => (await db.query(sql, params)).rows;
  for (const [sample, task] of Array.from({ length: repeats }, () => selectedTasks)
    .flat()
    .entries()) {
    const result = {
      id: task.id,
      sample: Math.floor(sample / selectedTasks.length) + 1,
      turns: [],
      passed: false
    };
    report.results.push(result);
    const earlier = new Set((await query('SELECT id FROM usage_events')).map(({ id }) => id));
    const wireStart = meter.calls.length;
    const previousRuns = new Set();
    const { sessionId } = await api('/api/v1/sessions', {
      commandKey: 'efficiency-' + task.id + '-' + result.sample,
      title: task.id
    });
    const previewItems = new Map();
    let firstTextAt;
    let firstVisibleAnswerAt;
    const unsubscribe = host.bridge.previewHub.subscribe(sessionId, (frame) => {
      if (
        (frame.contentKind === 'text' || frame.contentKind === 'reasoning_summary') &&
        frame.delta
      ) {
        if (frame.contentKind === 'text') firstTextAt ??= performance.now();
        previewItems.set(frame.itemId, frame.runId);
      }
    });
    const startedAt = Date.now();
    const start = performance.now();
    let taskError;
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
          const form = new globalThis.FormData();
          form.append(
            'file',
            new globalThis.Blob(['批号 MICA-742，共 37 件。'], { type: 'text/plain' }),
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
          assert.equal(res.statusCode, 201, res.body);
          const uploaded = res.json();
          attachmentId = uploaded.id;
          if (task.id === 'graph')
            result.fixtureResource = {
              resourceId: 'artifact:' + (uploaded.artifactId ?? attachmentId),
              versionRef:
                'sha256:' + createHash('sha256').update('批号 MICA-742，共 37 件。').digest('hex')
            };
          if (['graph', 'core-readback'].includes(task.id))
            reference =
              '\n附件 resourceId 为 artifact:' +
              (uploaded.artifactId ?? attachmentId) +
              '，versionRef 为 sha256:' +
              createHash('sha256').update('批号 MICA-742，共 37 件。').digest('hex');
        }
        const draft = await api('/api/v1/session-drafts', {});
        const input = await api('/api/v1/session-inputs', {
          submissionToken: draft.submissionToken,
          ...(sessionId ? { sessionId } : {}),
          kind: 'advance',
          modelId: model.id,
          text: prompt + reference,
          ...(attachmentId ? { attachmentVersionIds: [attachmentId] } : {}),
          executionOptions: {
            approvalMode: 'full_access',
            taskMode: ['direct', 'history', 'history-compact'].includes(task.id) ? 'ask' : 'execute'
          }
        });
        assert.equal(input.sessionId, sessionId);
        const expires = performance.now() + (task.id === 'office-ppt' ? 420000 : 180000);
        let turn;
        do {
          const { items } = await api('/api/v1/sessions/' + sessionId + '/items?conversation=1');
          if (
            items.some(
              (x) =>
                x.kind === 'agent_message' &&
                x.payload.text?.trim() &&
                !previousRuns.has(x.payload.runId)
            )
          )
            firstVisibleAnswerAt ??= performance.now();
          const children = new Set(
            task.id === 'graph'
              ? (
                  await query("SELECT id FROM agent_runs WHERE session_id=? AND run_role='child'", [
                    sessionId
                  ])
                ).map((row) => row.id)
              : []
          );
          const settled = items.find(
            (x) =>
              x.payload.lastEventType === 'run.settled' &&
              !previousRuns.has(x.payload.runId) &&
              !children.has(x.payload.runId)
          );
          if (settled) {
            const p = settled.payload;
            const final = items.find((x) => x.itemId === p.resultItemId);
            if (p.status === 'succeeded' && p.resultItemId && !final) {
              await delay(100);
              continue;
            }
            previousRuns.add(p.runId);
            turn = {
              runId: p.runId,
              status: p.status,
              final: final?.payload.text ?? '',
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
        result.turns.push(turn ?? { status: 'timeout' });
        if (!turn || turn.status !== 'succeeded') break;
      }
    } catch (error) {
      taskError = error;
      result.failure = { message: error instanceof Error ? error.message : String(error) };
    }
    unsubscribe();
    const firstAnswer = Math.min(firstTextAt ?? Infinity, firstVisibleAnswerAt ?? Infinity);
    result.firstVisibleAnswerMs = Number.isFinite(firstAnswer)
      ? Math.round(firstAnswer - start)
      : null;
    result.elapsedMs = Math.round(performance.now() - start);
    const rows = await query(
      'SELECT id,request_id,status,usage_detail,cost_decimal,currency FROM usage_events ORDER BY created_at,id'
    );
    result.usage = rows
      .filter(({ id }) => !earlier.has(id))
      .map((u) => ({
        requestId: u.request_id,
        status: u.status,
        usage: JSON.parse(u.usage_detail),
        costDecimal: u.cost_decimal,
        currency: u.currency
      }));
    result.providerCalls = meter.calls.slice(wireStart);
    result.efficiency = summarizeInference(result.providerCalls);
    result.tools = [];
    // A timed-out task still incurred its discovery and failed-call costs.
    const recordedRuns = await query('SELECT id,run_role FROM agent_runs WHERE session_id=?', [
      sessionId
    ]);
    for (const { id: runId } of recordedRuns.filter((row) => row.run_role !== 'child')) {
      const calls = await query(
        "SELECT call_id,provider_or_tool AS name,intent,receipt,receipt_recorded_at FROM agent_call_correlations WHERE run_id=? AND kind='tool' ORDER BY intent_recorded_at",
        [runId]
      );
      for (const c of calls) {
        const rec = JSON.parse(c.receipt ?? 'null');
        const intent = JSON.parse(c.intent ?? '{}');
        const value = rec?.result?.value;
        result.tools.push({
          name: c.name,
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
                          value.content.match(/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/gi) ?? []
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
    result.passed = scoreHarnessTask(result);
    if (task.id === 'office-ppt') result.deliveryVerified = scorePptDelivery(result.tools);
    result.efficiency.discoveryCalls = result.tools.filter((tool) =>
      ['catalog.search', 'tools.load'].includes(tool.name)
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
} finally {
  await host?.close();
  await meter.close();
  await upstream.close();
  await rm(root, { recursive: true, force: true });
  await persist();
}
