import { createHash } from 'node:crypto';
import { expect, it } from 'vitest';
// @ts-expect-error The standalone acceptance scorer is plain Node ESM.
import { scoreHarnessTask } from '../scripts/acceptance/harness-efficiency-score.mjs';
// @ts-expect-error The standalone acceptance meter is plain Node ESM.
import * as meter from '../scripts/acceptance/harness-efficiency-meter.mjs';
const { observeLocalInference, summarizeInference } = meter;

it('matches wire previews to successful readback coverage by Run and original call without logging source data', () => {
  expect(meter.budgetedReadbacks(undefined)).toBeUndefined();
  const readbacks = meter.budgetedReadbacks(1);
  const value = { text: 'private receipt🙂'.repeat(600) };
  const text = JSON.stringify(value);
  const contentDigest = 'sha256:' + createHash('sha256').update(text).digest('hex');
  const callId = 'tool:source';
  const tool = 'office.use';
  const view = JSON.stringify({
    historicalEvidence: {
      version: 'tool-result-preview-v1',
      totalCharacters: text.length,
      read: { tool: 'agent.result', part: 'result', callId, expectedDigest: contentDigest }
    }
  });
  const calls = ['one', 'two', 'three'].map((runId, index) => ({
    runId,
    purpose: 'model',
    toolMessages: [
      {
        callId: 'source',
        budgeted: readbacks.preview(runId, 'source', index ? [{ type: 'text', text: view }] : view)
      }
    ]
  }));
  expect(readbacks.preview('one', 'other', view)).toBe(false);
  expect(readbacks.preview('one', 'small', text)).toBe(false);
  const sample = readbacks.sample([...calls, ...calls]);
  for (const { runId } of calls)
    sample.record(runId, callId, tool, runId === 'three' ? 'inspect' : 'listthemes', {
      outcome: 'succeeded',
      result: { value }
    });
  const page = (runId: string, offset: number, end: number, extra = {}, failed = false) =>
    sample.record(runId, 'tool:page-' + offset, 'agent.result', undefined, {
      outcome: 'succeeded',
      result: {
        isError: failed,
        value: {
          callId,
          tool,
          part: 'result',
          contentDigest,
          offset,
          content: text.slice(offset, end),
          nextOffset: end === text.length ? null : end,
          totalCharacters: text.length,
          ...extra
        }
      }
    });
  const split = Math.floor(text.length / 2);
  page('one', split, text.length);
  page('one', 0, split - 1);
  page('one', 0, split - 1);
  page('two', 0, split);
  page('two', split, text.length, {}, true);
  page('two', split, text.length, { contentDigest: 'changed' });
  page('other', split, text.length);
  page('three', 0, text.length, { part: 'arguments' });
  page('three', 0, text.length, { callId: 'tool:other' });
  expect(sample.summarize()).toMatchObject({ budgeted: 3, partial: 2, full: 0, pages: 4 });
  page('one', split - 1, split + 1);
  page('two', 0, text.length, { fieldPath: '/text' });
  const summary = sample.summarize();
  expect(summary).toEqual({
    budgeted: 3,
    partial: 1,
    full: 1,
    pages: 6,
    fullRate: 1 / 3,
    byOperation: [
      { tool, operation: 'listthemes', budgeted: 2, partial: 1, full: 1, pages: 6, fullRate: 0.5 },
      { tool, operation: 'inspect', budgeted: 1, partial: 0, full: 0, pages: 0, fullRate: 0 }
    ]
  });
  expect(JSON.stringify(summary)).not.toContain(contentDigest);
  expect(JSON.stringify(summary)).not.toContain('private receipt');
});

it('requires an exported PPT matching the inspected revision and all three requested pages', () => {
  const turn = { status: 'succeeded', final: '三季度销售复盘.pptx，3 页' };
  const documentView = {
    documentId: 'document',
    version: 2,
    digest: 'digest',
    slides: [
      '三季度销售复盘',
      '营收同比增长 12%，新增客户 340 家，平均回款周期 45 天',
      '扩大华东渠道，缩短回款周期'
    ]
  };
  const inspect = { ok: true, documentView };
  const exportedFile = {
    documentId: 'document',
    version: 2,
    digest: 'digest',
    name: '三季度销售复盘.pptx',
    attachmentId: 'file',
    sizeBytes: 100
  };
  const grade = (tools: unknown[]) => scoreHarnessTask({ id: 'office-ppt', turns: [turn], tools });
  expect(grade([inspect])).toBe(false);
  expect(grade([inspect, { ok: true, exportedFile }])).toBe(true);
  expect(grade([inspect, { ok: true, exportedFile: { ...exportedFile, version: 1 } }])).toBe(false);
  expect(
    grade([
      { ok: true, documentView: { ...documentView, slides: documentView.slides.slice(0, 2) } },
      { ok: true, exportedFile }
    ])
  ).toBe(false);
});

it('counts cached input once across protocols and isolates the session tool table', () => {
  const base = { name: 'tools.load', bytes: 100, digest: 'base' };
  const work = { name: 'docs.read', bytes: 200, digest: 'work' };
  expect(
    summarizeInference([
      {
        schemas: [base],
        schemaBytes: 100,
        elapsedMs: 10,
        usage: { input: 50, cacheRead: 100, cacheWrite: 20, output: 3 }
      },
      { schemas: [], schemaBytes: 0, elapsedMs: 20, usage: { input: 200, cached: 100, output: 2 } },
      {
        schemas: [base, work],
        schemaBytes: 300,
        elapsedMs: 30,
        usage: { input: 10, cacheRead: 200, cacheWrite: 0, output: 4 }
      }
    ])
  ).toEqual({
    modelCalls: 3,
    usageReports: 3,
    inputTokens: 580,
    outputTokens: 9,
    cacheReadTokens: 400,
    uncachedInputTokens: 180,
    toolTableChanges: 1,
    newSchemaBytes: 200,
    schemaBytesSent: 400,
    modelElapsedMs: 60,
    modelWallMs: null,
    firstRequest: null
  });
  expect(
    summarizeInference([{ schemas: [], schemaBytes: 0, usage: { input: 5, output: 2 } }])
  ).toMatchObject({ cacheReadTokens: null, uncachedInputTokens: null });
  expect(
    summarizeInference([
      { schemas: [{ ...base, name: 'tools_load' }], schemaBytes: 100 },
      { schemas: [{ ...base, name: 'tools_load' }, work], schemaBytes: 300 }
    ])
  ).toMatchObject({ newSchemaBytes: 200, toolTableChanges: 1 });
});

it('measures overlapping provider time once, not as serial host latency', () => {
  expect(
    summarizeInference([
      { schemas: [], schemaBytes: 0, startedAt: 10, endedAt: 30, elapsedMs: 20 },
      { schemas: [], schemaBytes: 0, startedAt: 20, endedAt: 40, elapsedMs: 20 },
      { schemas: [], schemaBytes: 0, startedAt: 50, endedAt: 55, elapsedMs: 5 }
    ])
  ).toMatchObject({ modelElapsedMs: 45, modelWallMs: 35 });
});

it('requires a core readback to contain the original source receipt, allowing one index lookup', () => {
  const read = {
    ok: true,
    name: 'session.resource.read',
    callId: 'source',
    sourceText: '批号 MICA-742，共 37 件。'
  };
  const page = {
    ok: true,
    name: 'agent.result',
    part: 'result',
    sourceCallId: 'source',
    sourceTool: read.name,
    readbackContainsFixture: true
  };
  const index = { ok: true, name: 'agent.result', part: 'index' };
  const grade = (tools: unknown[]) =>
    scoreHarnessTask({
      id: 'core-readback',
      turns: [{ status: 'succeeded', final: 'MICA-742，37' }],
      tools
    });
  expect(grade([read, page])).toBe(true);
  expect(grade([read, index, page])).toBe(true);
  expect(grade([read])).toBe(false);
  expect(grade([page, read])).toBe(false);
  expect(grade([read, { ...page, sourceCallId: 'invented' }])).toBe(false);
  expect(grade([read, { ...page, readbackContainsFixture: false }])).toBe(false);
});

it('preserves Anthropic cache usage across streamed usage deltas without changing the response', async () => {
  const frames = [
    {
      type: 'message_start',
      message: {
        usage: {
          input_tokens: 50,
          output_tokens: 0,
          cache_read_input_tokens: 100,
          cache_creation_input_tokens: 20
        }
      }
    },
    { type: 'message_delta', usage: { output_tokens: 8 } }
  ]
    .map((frame) => `data: ${JSON.stringify(frame)}\n\n`)
    .join('');
  const meter = await observeLocalInference(
    {
      protocol: 'anthropic.messages',
      request: async () =>
        new Response(frames, { headers: { 'content-type': 'text/event-stream' } })
    },
    { identify: () => ({ purpose: 'session-summary' }) }
  );
  try {
    const response = await fetch(meter.baseUrl + '/messages', {
      method: 'POST',
      headers: { 'x-api-key': meter.apiKey, 'content-type': 'application/json' },
      body: JSON.stringify({
        system: [{ type: 'text', text: 'Summarize' }],
        tools: [{ name: 'tools.load', input_schema: { type: 'object' } }],
        messages: []
      })
    });
    expect(await response.text()).toBe(frames);
    expect(meter.calls[0].usage).toEqual({
      input: 50,
      output: 8,
      cacheRead: 100,
      cacheWrite: 20,
      total: 178
    });
    expect(meter.calls[0].purpose).toBe('session-summary');
    expect(meter.calls[0].anatomy.systemBytes).toBeGreaterThan(0);
    expect(meter.calls[0].anatomy.messagesBytes).toBe(2);
    expect(summarizeInference(meter.calls)).toMatchObject({
      inputTokens: 170,
      cacheReadTokens: 100,
      uncachedInputTokens: 70
    });
  } finally {
    await meter.close();
  }
});

it('rejects a correct answer reached through redundant discovery, unrelated work or failure', () => {
  const turns = [
    { status: 'succeeded', final: 'a,b', intermediateReplies: 0, intermediatePreviews: 0 }
  ];
  const search = { ok: true, name: 'tools.load' };
  const catalog = {
    ok: true,
    name: 'office.listthemes',
    themeIds: ['a', 'b'],
    modelResultCharacters: 500
  };
  const score = (tools: unknown[]) => scoreHarnessTask({ id: 'office', turns, tools });
  expect(score([search, catalog])).toBe(true);
  expect(
    scoreHarnessTask({
      id: 'office-route',
      turns: [{ ...turns[0], final: '`a`\n`b`' }],
      tools: [search, catalog]
    })
  ).toBe(true);
  expect(score([search, search, catalog])).toBe(false);
  expect(score([search, { ok: true, name: 'session.search' }, catalog])).toBe(false);
  expect(score([...Array(12).fill({ ok: false, name: 'other' }), search, catalog])).toBe(false);
  expect(score([catalog, search])).toBe(false);
  expect(score([search, { ...catalog, modelResultCharacters: 36000 }])).toBe(false);
  expect(
    scoreHarnessTask({
      id: 'office',
      turns: [{ ...turns[0], intermediateReplies: 1 }],
      tools: [search, catalog]
    })
  ).toBe(false);
});

it('grades a supplied text attachment by its contents, zero calls and one public answer', () => {
  const grade = (intermediateReplies: number, tools: unknown[] = []) =>
    scoreHarnessTask({
      id: 'attachment',
      turns: [{ status: 'succeeded', final: 'MICA-742，37', intermediateReplies }],
      tools
    });
  expect(grade(0)).toBe(true);
  expect(grade(1)).toBe(false);
  expect(grade(0, [{ name: 'session.attachment.read', ok: true }])).toBe(false);
});

it('requires a real summary request and committed compaction before grading history recovery', () => {
  const result = {
    id: 'history-compact',
    turns: ['收到', '收到', 'QUARTZ-716，LIME-39，待复核'].map((final) => ({
      status: 'succeeded',
      final
    })),
    tools: [],
    compaction: { status: 'compacted', throughSeq: 8 },
    providerCalls: [{ purpose: 'session-summary' }]
  };
  expect(scoreHarnessTask(result)).toBe(true);
  expect(scoreHarnessTask({ ...result, providerCalls: [] })).toBe(false);
  expect(scoreHarnessTask({ ...result, compaction: { status: 'unchanged' } })).toBe(false);
  expect(scoreHarnessTask({ ...result, turns: result.turns.slice(0, 2) })).toBe(false);
});

it('requires the graph to read the same resource, preserve the dependency and export both verified values', () => {
  const fixtureResource = { resourceId: 'artifact:fixture', versionRef: 'sha256:fixture' };
  const read = (id: string) => ({
    id,
    op: 'session.resource.read',
    args: { resourceId: { input: 'doc' }, versionRef: { input: 'rev' } }
  });
  const graphProposal = {
    inputs: { doc: fixtureResource.resourceId, rev: fixtureResource.versionRef },
    steps: [
      {
        parallel: {
          content: [
            read('A'),
            {
              ...read('C'),
              args: { resourceId: { from: 'A.resourceId' }, versionRef: { from: 'A.versionRef' } }
            }
          ],
          version: [read('B')]
        },
        join: { mode: 'all', export: { text: 'content.C.text', digest: 'version.B.digest' } }
      }
    ],
    return: ['text', 'digest']
  };
  const graph = {
    ok: true,
    name: 'agent.executePlan',
    graphStatus: 'succeeded',
    childRunId: 'child',
    observedText: true,
    observedDigest: true,
    graphProposal,
    graphNodes: ['A', 'B', 'C'].map((node) => ({
      node,
      status: 'succeeded',
      operation: 'session.resource.read'
    }))
  };
  const grade = (tool: unknown) =>
    scoreHarnessTask({
      id: 'graph',
      fixtureResource,
      turns: [{ status: 'succeeded', final: 'MICA-742，37' }],
      tools: [tool]
    });
  expect(grade(graph)).toBe(true);
  expect(grade({ ...graph, observedDigest: false })).toBe(false);
  expect(grade({ ...graph, graphProposal: { ...graphProposal, return: ['text'] } })).toBe(false);
  const independent = structuredClone(graphProposal);
  independent.steps[0]!.parallel.content[1] = read('C');
  expect(grade({ ...graph, graphProposal: independent })).toBe(false);
  expect(
    grade({
      ...graph,
      graphProposal: {
        ...graphProposal,
        inputs: { doc: 'another-resource', rev: fixtureResource.versionRef }
      }
    })
  ).toBe(false);
});

it('requires the single bounded readback to follow its source receipt', () => {
  const search = { ok: true, name: 'tools.load' };
  const lookup = {
    ok: true,
    name: 'office.listthemes',
    callId: 'receipt',
    themeIds: ['a'],
    modelResultCharacters: 500
  };
  const page = {
    ok: true,
    name: 'agent.result',
    part: 'result',
    sourceTool: lookup.name,
    sourceCallId: lookup.callId,
    idsInReadPage: ['a'],
    modelResultCharacters: 200
  };
  const turns = [
    { status: 'succeeded', final: 'a', intermediateReplies: 0, intermediatePreviews: 0 }
  ];
  const grade = (tools: unknown[]) => scoreHarnessTask({ id: 'readback', turns, tools });
  expect(grade([search, lookup, page])).toBe(true);
  expect(grade([search, page, lookup])).toBe(false);
  expect(grade([search, lookup, page, page])).toBe(false);
  expect(grade([search, lookup, { ...page, sourceCallId: 'foreign' }])).toBe(false);
});
