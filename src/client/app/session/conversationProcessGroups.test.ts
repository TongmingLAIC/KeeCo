import { expect, it } from 'vitest';
import { ConversationProcessGroups } from './conversationProcessGroups';
import { closedGroupTitle, summarizeGroup } from './processStatistics';
import type { TimelineEntry } from './timelinePresentation';
const entry = (
  id: string,
  kind: 'call' | 'agent_message' = 'call',
  status = 'succeeded'
): TimelineEntry => ({
  kind: 'item',
  item: {
    itemId: id,
    sessionId: 'session',
    parentItemId: null,
    kind,
    revision: 1,
    throughCursor: '1',
    audience: 'members',
    payload: { runId: 'run', tool: 'files.read', status, text: id }
  }
});
it('uses DSH to preserve a group identity when older records arrive before its first member', () => {
  const groups = new ConversationProcessGroups();
  const a = entry('a');
  const b = entry('b');
  const initial = groups.replace([a, b], false);
  expect(initial).toHaveLength(1);
  const next = groups.replace([entry('older'), a, b], false);
  expect(next[0]?.key).toBe(initial[0]?.key);
  expect(next[0]?.kind === 'group' && next[0].entries).toEqual([entry('older'), a, b]);
});
it('uses DSH reply boundaries and real settlement independently of tool completion', () => {
  const groups = new ConversationProcessGroups();
  const a = entry('a');
  const reply = entry('reply', 'agent_message');
  const b = entry('b');
  const open = groups.replace([a, reply, b], false);
  expect(open.map((seat) => seat.kind)).toEqual(['group', 'node', 'group']);
  expect(open[0]?.kind === 'group' && open[0].closed).toBe(true);
  expect(open[2]?.kind === 'group' && open[2].closed).toBe(false);
  const done = groups.replace([a, reply, b], true);
  expect(done[2]?.key).toBe(open[2]?.key);
  expect(done[2]?.kind === 'group' && done[2].closed).toBe(true);
});
it('folds a receipt-confirmed discovery note with the actual tools and preserves its text', () => {
  const note = entry('note', 'agent_message') as Extract<TimelineEntry, { kind: 'item' }>;
  note.item.payload = {
    runId: 'run',
    status: 'succeeded',
    text: '先查目录',
    accompaniesToolDiscovery: true
  };
  const groups = new ConversationProcessGroups();
  const seats = groups.replace([note, entry('lookup'), entry('result', 'agent_message')], false);
  expect(seats.map((seat) => seat.kind)).toEqual(['group', 'node']);
  expect(seats[0]?.kind === 'group' && seats[0].entries[0]).toEqual(note);
});
it('keeps a streaming tool in its original group after the committed result arrives', () => {
  const groups = new ConversationProcessGroups();
  const draft: TimelineEntry = { kind: 'preview', itemId: 'tool' };
  const before = groups.replace([draft], false, new Set(['tool']));
  const after = groups.replace([entry('tool')], false);
  expect(after[0]?.key).toBe(before[0]?.key);
});
it('keeps the plan and file result outside tool disclosures at stable seats', () => {
  const groups = new ConversationProcessGroups();
  const plan: TimelineEntry = {
    ...entry('plan'),
    kind: 'item',
    item: {
      ...(entry('plan') as Extract<TimelineEntry, { kind: 'item' }>).item,
      kind: 'plan',
      process: {
        version: 1,
        kind: 'plan',
        title: '计划',
        role: 'progress',
        status: 'running',
        inputSeq: 1
      }
    }
  };
  const artifact: TimelineEntry = {
    ...entry('artifact'),
    kind: 'item',
    item: {
      ...(entry('artifact') as Extract<TimelineEntry, { kind: 'item' }>).item,
      kind: 'artifact_version',
      process: {
        version: 1,
        kind: 'artifact_version',
        title: '生成文件',
        role: 'result',
        status: 'succeeded',
        inputSeq: 1
      }
    }
  };
  const before = groups.replace([plan, entry('a'), artifact, entry('b')], false);
  expect(before.map((seat) => seat.kind)).toEqual(['node', 'group', 'node', 'group']);
  const after = groups.replace(
    [
      {
        ...plan,
        item: { ...plan.item, revision: 2, process: { ...plan.item.process!, status: 'succeeded' } }
      },
      entry('a'),
      artifact,
      entry('b')
    ],
    true
  );
  expect(after.map((seat) => seat.key)).toEqual(before.map((seat) => seat.key));
});

it('keeps completed and resumed runs in separate DSH groups and retains their keys across paging', () => {
  const groups = new ConversationProcessGroups();
  const inRun = (id: string, runId: string, status: 'running' | 'failed' | 'succeeded') => {
    const e = entry(id, 'call', status) as Extract<TimelineEntry, { kind: 'item' }>;
    e.item.process = { version: 1, kind: 'tool', role: 'progress', status, title: id, runId };
    return e;
  };
  const failed = inRun('failed', 'first', 'failed'),
    current = inRun('current', 'second', 'running');
  const states = new Map([
    ['first', true],
    ['second', false]
  ]);
  const before = groups.replace([failed], true, undefined, false, states);
  const after = groups.replace([failed, current], false, undefined, false, states);
  expect(after).toHaveLength(2);
  expect(after[0]?.key).toBe(before[0]?.key);
  expect(after[0]?.kind === 'group' && after[0].closed).toBe(true);
  expect(after[1]?.kind === 'group' && after[1].closed).toBe(false);
  const paged = groups.replace(
    [inRun('older', 'first', 'succeeded'), failed, current],
    false,
    undefined,
    false,
    states
  );
  expect(paged.map((seat) => seat.key)).toEqual(after.map((seat) => seat.key));
});
it('does not show a superseded call as still executing or a model failure as a used tool', () => {
  const groups = new ConversationProcessGroups();
  const superseded = groups.replace([entry('old', 'call', 'superseded')], false);
  expect(superseded[0]?.kind === 'group' && superseded[0].summary.running).toBeUndefined();
  const model = entry('model', 'call', 'failed') as Extract<TimelineEntry, { kind: 'item' }>;
  model.item.process = {
    version: 1,
    kind: 'model',
    role: 'progress',
    status: 'failed',
    title: 'Model'
  };
  expect(groups.replace([model], true)[0]?.kind).toBe('node');
});
it('keeps a preview with its producing run when another run is visible and when it commits', () => {
  const groups = new ConversationProcessGroups();
  const inRun = (id: string, runId: string) => {
    const value = entry(id) as Extract<TimelineEntry, { kind: 'item' }>;
    value.item.process = {
      version: 1,
      kind: 'tool',
      role: 'progress',
      status: 'succeeded',
      title: id,
      runId
    };
    return value;
  };
  const other = inRun('other', 'second');
  const preview: TimelineEntry = { kind: 'preview', itemId: 'stream', runId: 'first' };
  const before = groups.replace([preview, other], false, new Set(['stream']));
  expect(before).toHaveLength(2);
  const after = groups.replace([inRun('stream', 'first'), other], false);
  expect(after.map((seat) => seat.key)).toEqual(before.map((seat) => seat.key));
});

it('groups adjacent named native lookups and line reads while keeping the following reply separate', () => {
  const calls = ['glob', 'search', 'read', 'read'].map((name, i) => {
    const call = entry(String(i)) as Extract<TimelineEntry, { kind: 'item' }>;
    call.item.payload = {
      tool: 'workspace.files.' + name,
      status: 'succeeded',
      toolDisplay: { provider: '项目', operation: name }
    };
    return call;
  });
  const seats = new ConversationProcessGroups().replace(
    [...calls, entry('reply', 'agent_message')],
    true
  );
  expect(seats.map((seat) => seat.kind)).toEqual(['group', 'node']);
  expect(seats[0]?.kind === 'group' && seats[0].summary.counts).toEqual(
    expect.arrayContaining([
      { kind: 'read', count: 2 },
      { kind: 'search', count: 2 }
    ])
  );
});
it('groups named business operations in both foreground and background work', () => {
  const groups = new ConversationProcessGroups();
  const call = entry('export') as Extract<TimelineEntry, { kind: 'item' }>;
  for (const tool of [
    { tool: 'office.export' },
    { tool: 'office.use', receipt: { parameters: { operation: 'export' } } },
    { tool: 'app.custom', toolDisplay: { provider: '文档库', operation: '归档简报' } }
  ]) {
    call.item.payload = { ...tool, status: 'failed' };
    for (const background of [false, true]) {
      const group = groups.replace([call], true, undefined, background)[0];
      expect(group?.kind === 'group' && group.entries).toEqual([call]);
      if (group?.kind === 'group') expect(closedGroupTitle(summarizeGroup(group))).toBe('1 项失败');
    }
  }
});

it('uses the same summary across browser, project, and named plugin calls with historic receipts', () => {
  const records = [
    ...[false, true].map((declared) => ({
      tool: 'browser.open',
      toolDisplay: { provider: '浏览器', operation: '打开网页' },
      ...(declared ? { toolActivity: 'webOpen' } : {}),
      receipt: {
        parameters: { url: 'https://example.test' },
        output: {
          opened: true,
          navigation: { url: 'https://example.test', revision: 1 },
          observation: { parts: [{ mode: 'dom', nodes: [{ role: 'heading', text: 'Example' }] }] }
        }
      }
    })),
    { tool: 'workspace.files.read' },
    ...[1, 2].map(() => ({
      tool: 'klein.compile',
      toolDisplay: { provider: 'Klein', operation: '编译项目' }
    }))
  ].map((payload, index) => {
    const call = entry(String(index)) as Extract<TimelineEntry, { kind: 'item' }>;
    call.item.payload = { ...payload, status: 'succeeded' };
    return call;
  });
  const seats = new ConversationProcessGroups().replace(records, true);
  expect(seats).toHaveLength(1);
  const [group] = seats;
  if (group?.kind !== 'group') throw new Error('Expected shared process group');
  expect(group.entries).toEqual(records);
  expect(closedGroupTitle(summarizeGroup(group))).toBe('已查阅 3 项，调用 2 次工具');
});

it('groups Office and project calls by shared activity without counting a failure as a read', () => {
  const fileOperation = (tool: string, action: 'fileRead' | 'fileWrite', status = 'succeeded') => {
    const call = entry(tool) as Extract<TimelineEntry, { kind: 'item' }>;
    call.item.payload = {
      tool,
      status,
      activity: { version: 1, action, source: 'call', identity: tool }
    };
    return call;
  };
  const read = fileOperation('workspace.files.read', 'fileRead');
  const edit = fileOperation('office.transact', 'fileWrite');
  const render = fileOperation('office.render', 'fileRead');
  const failed = fileOperation('office.inspect', 'fileRead', 'failed');
  const seats = new ConversationProcessGroups().replace([read, edit, render, failed], true);
  expect(seats).toHaveLength(1);
  const group = seats[0];
  if (group?.kind !== 'group') throw new Error('Expected shared process group');
  expect(group.entries).toEqual([read, edit, render, failed]);
  const statistics = summarizeGroup(group);
  expect(statistics.explore).toBe(2);
  expect(statistics.failed).toBe(1);
  expect(closedGroupTitle(statistics)).toContain('1 项失败');
});
