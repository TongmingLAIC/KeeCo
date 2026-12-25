import { expect, it } from 'vitest';
import type { ConversationProcessGroup } from './conversationProcessGroups';
import {
  changeOnly,
  closedGroupTitle,
  normalizeChangedPath,
  statisticsActivity,
  summarizeGroup
} from './processStatistics';
import type { TimelineEntry } from './timelinePresentation';

type Item = Extract<TimelineEntry, { kind: 'item' }>;
const call = (id: string, tool: string, parameters?: Record<string, unknown>): Item => ({
  kind: 'item',
  item: {
    itemId: id,
    sessionId: 'session',
    parentItemId: null,
    kind: 'call',
    revision: 1,
    throughCursor: '1',
    audience: 'members',
    payload: {
      runId: 'run',
      tool,
      status: 'succeeded',
      ...(parameters ? { receipt: { parameters } } : {})
    }
  }
});
const group = (entries: TimelineEntry[], counts: [string, number][]): ConversationProcessGroup => ({
  kind: 'group',
  key: 'group',
  entries,
  closed: true,
  turnClosed: true,
  summary: {
    counts: counts.map(([kind, count]) => ({ kind, count })),
    running: undefined,
    runningDetail: ''
  }
});
const edit = (id: string, path?: string) =>
  call(id, 'workspace.files.edit', path ? { path, oldString: 'a', newString: 'b' } : {});
const title = (entries: TimelineEntry[], counts: [string, number][]) =>
  closedGroupTitle(summarizeGroup(group(entries, counts)));

it('does not count a blocked resubmission as a failed external call', () => {
  const entry = call('retry', 'counter.post');
  entry.item.payload = {
    tool: 'counter.post',
    status: 'failed',
    attemptCount: 0,
    receipt: { output: { isError: true, error: { info: { code: 'PRIOR_EFFECT_UNCONFIRMED' } } } }
  };
  expect(title([entry], [])).toBe('1 项未发送');
});

it('counts document revisions by resource identity even when documents share a name', () => {
  const first = '01a151f6-5bb2-71f7-b355-2b64da0f55ed';
  const second = '01a151f6-5bb2-71f7-b355-2b64da0f55ee';
  const edits = [first, first, second].map((targetId, index) => {
    const entry = call(String(index), 'office.transact');
    entry.item.payload = {
      tool: 'office.transact',
      status: 'succeeded',
      activity: {
        version: 1,
        source: 'call',
        identity: 'office.transact',
        action: 'fileWrite',
        target: '汇报.pptx',
        targetId
      }
    };
    return entry;
  });
  const statistics = summarizeGroup(group(edits, [['edit', 3]]));
  expect(statistics.files.map((file) => file.targetId)).toEqual([first, second]);
  expect(closedGroupTitle(statistics)).toBe('已修改 2 文件');
});

it('counts reads, searches and fetches once per call under 查阅', () => {
  const statistics = summarizeGroup(
    group(
      [call('a', 'files.read'), call('b', 'workspace.files.search'), call('c', 'web.fetch')],
      [
        ['read', 1],
        ['search', 1],
        ['webFetch', 1]
      ]
    )
  );
  expect(statistics.explore).toBe(3);
  expect(closedGroupTitle(statistics)).toBe('已查阅 3 项');
  expect(title([call('a', 'files.read')], [['read', 1]])).toBe('已查阅 1 项');
});

it('uses producer declarations across tool identities and keeps unverified operations out of reads', () => {
  const rows = [
    { tool: 'app.example.lookup', toolActivity: 'webRead', status: 'succeeded' },
    { tool: 'app.example.read', status: 'succeeded' },
    {
      tool: 'research.fetch',
      toolActivity: 'webRead',
      status: 'succeeded',
      receipt: { output: { ok: false, coverage: 'http_error' } }
    },
    {
      tool: 'browser.open',
      toolActivity: 'webOpen',
      status: 'succeeded',
      receipt: { parameters: { url: 'https://example.test' }, output: { opened: true } }
    },
    {
      tool: 'browser.open',
      status: 'succeeded',
      receipt: { output: { opened: false, error: { message: '访问被拒绝' } } }
    },
    {
      tool: 'app.example.lookup',
      toolActivity: 'fileRead',
      status: 'succeeded',
      receipt: { output: { isError: true, error: { message: '读取失败' } } }
    },
    { tool: 'app.example.lookup', toolActivity: 'fileRead', status: 'cancelled' },
    { tool: 'app.example.lookup', toolActivity: 'fileRead', status: 'external-unknown' }
  ].map((payload, i) => {
    const entry = call(String(i), payload.tool);
    entry.item.payload = payload;
    return entry;
  });
  expect(title(rows, [])).toBe('已查阅 1 项，2 项失败，1 项已停止，1 项结果待核对，调用 3 次工具');
});

it('counts commands once per call under 执行', () => {
  expect(title([call('a', 'exec_command')], [['commands', 1]])).toBe('已执行 1 命令');
  expect(
    title([call('a', 'exec_command'), call('b', 'project.process.run')], [['commands', 1]])
  ).toBe('已执行 2 命令');
});

it('counts visible changes with missing paths separately from reads', () => {
  expect(
    title(
      [call('a', 'files.read'), ...Array.from({ length: 5 }, (_, index) => edit(String(index)))],
      [
        ['edit', 5],
        ['read', 1]
      ]
    )
  ).toBe('已查阅 1 项，修改 5 次（路径未知）');
});

it('counts a file changed twice as one and folds equivalent spellings of its path', () => {
  const statistics = summarizeGroup(
    group(
      [
        edit('a', 'src/app/a.tsx'),
        edit('b', './src/../src/app/a.tsx'),
        edit('c', 'src\\app\\b.tsx'),
        edit('d')
      ],
      [['edit', 4]]
    )
  );
  expect(statistics.files.map((file) => file.path)).toEqual(['src/app/a.tsx', 'src/app/b.tsx']);
  expect(statistics.files.map((file) => file.name)).toEqual(['a.tsx', 'b.tsx']);
  expect(statistics.unresolved).toBe(1);
  // An unknown path never invents a file name; the group still only changed files.
  expect(changeOnly(statistics)).toBe(true);
  expect(closedGroupTitle(statistics)).toBe('已修改 2 文件，修改 1 次（路径未知）');
});

it('reads like the reference for a mixed group whatever DSH ranked first', () => {
  const statistics = summarizeGroup(
    group(
      [
        call('r1', 'files.read'),
        call('r2', 'files.read'),
        call('c1', 'exec_command'),
        edit('e1', 'a.ts'),
        edit('e2', 'b.ts'),
        edit('e3', 'c.ts'),
        edit('e4', 'd.ts')
      ],
      [
        ['edit', 4],
        ['read', 2],
        ['commands', 1]
      ]
    )
  );
  expect(statisticsActivity(statistics)).toBe('edit');
  expect(changeOnly(statistics)).toBe(false);
  expect(closedGroupTitle(statistics)).toBe('已查阅 2 项，已执行 1 命令，已修改 4 文件');
});

it('gives a project file operation the same clause before and after its session activity arrives', () => {
  const live = edit('a', 'a.ts');
  const reread: Item = {
    ...live,
    item: {
      ...live.item,
      payload: {
        ...(live.item.payload as object),
        activity: {
          version: 1,
          action: 'fileWrite',
          identity: 'workspace.files.edit',
          target: 'a.ts',
          source: 'call'
        }
      }
    }
  };
  const before = summarizeGroup(group([live], [['tools', 1]]));
  const after = summarizeGroup(group([reread], [['edit', 1]]));
  expect(closedGroupTitle(before)).toBe('已修改 1 文件');
  expect(closedGroupTitle(after)).toBe('已修改 1 文件');
  expect(changeOnly(before)).toBe(true);
  // Reading memory also contributes to the shared read count.
  expect(title([call('m', 'memory.read'), live], [['tools', 2]])).toBe(
    '已查阅 1 项，已修改 1 文件'
  );
});

it('appends the other categories with their count after the three clauses', () => {
  const statistics = summarizeGroup(
    group(
      [call('d1', 'session.delegate'), call('d2', 'session.delegate')],
      [
        ['subagents', 2],
        ['read', 3]
      ]
    )
  );
  expect(statistics.others).toEqual([{ kind: 'subagents', label: '委派任务', count: 2 }]);
  expect(closedGroupTitle(statistics)).toBe('委派任务 2 次');
  expect(statisticsActivity(statistics)).toBe('subagents');
  expect(title([call('a', 'agent.plan')], [['plan', 1]])).toBe('更新计划 1 次');
});

it('keeps capability discovery readable when it is the only kind of tool use', () => {
  expect(
    title(
      [call('a', 'tools.load'), call('b', 'capabilities.search'), call('c', 'plugins.search')],
      [['tools', 3]]
    )
  ).toBe('查看可用能力 3 次');
});

it('reads a group without calls as thought and picks the leading icon by priority', () => {
  const thought = summarizeGroup(group([], []));
  expect(closedGroupTitle(thought)).toBe('思考');
  expect(statisticsActivity(thought)).toBe('thinking');
  expect(statisticsActivity(summarizeGroup(group([call('a', 'agent.plan')], [['plan', 1]])))).toBe(
    'plan'
  );
  expect(
    statisticsActivity(summarizeGroup(group([call('a', 'exec_command')], [['commands', 1]])))
  ).toBe('commands');
  expect(statisticsActivity(summarizeGroup(group([call('a', 'files.read')], [['read', 1]])))).toBe(
    'read'
  );
});

it('names files in a collapsed header only when the group changed and did nothing else', () => {
  expect(changeOnly(summarizeGroup(group([edit('a', 'a.ts')], [['edit', 1]])))).toBe(true);
  expect(changeOnly(summarizeGroup(group([], [])))).toBe(false);
  expect(
    changeOnly(
      summarizeGroup(
        group(
          [edit('a', 'a.ts'), call('r', 'files.read')],
          [
            ['edit', 1],
            ['read', 1]
          ]
        )
      )
    )
  ).toBe(false);
});

it('normalizes changed paths lexically without touching case or resolving links', () => {
  expect(normalizeChangedPath('a/./b/../c.ts')).toBe('a/c.ts');
  expect(normalizeChangedPath('/repo/../outside/x.ts')).toBe('/outside/x.ts');
  expect(normalizeChangedPath('../../relative/File.TS')).toBe('../../relative/File.TS');
});
