import { fork } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { SessionPlan } from '@keeco/contracts';
import { newEntityId } from '@keeco/ids';
import { answers, openPlanHost, type Reader } from './fixtures/session-plan-host.js';

const plan = (steps: SessionPlan['steps'], result: string[]): SessionPlan => ({
  version: 'session-plan/v1',
  title: '核对安排',
  inputs: { calendar: '项目组', revision: 7 },
  steps,
  return: result
});
const calendars: SessionPlan['steps'][number] = { id: 'A', op: 'calendar.list', args: {} };
const eventsOf = (where?: Record<string, { input: string }>): SessionPlan['steps'][number] => ({
  id: 'B',
  op: 'calendar.read',
  each: { from: 'A.calendars', ...(where ? { where } : {}) },
  args: { calendarId: { item: 'id' } }
});

let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'keeco-plan-steps-'));
});
afterEach(() => rm(root, { recursive: true, force: true }));

async function run(proposal: SessionPlan, reader: Reader = answers) {
  const reads: string[] = [];
  const host = await openPlanHost(join(root, 'ledger.sqlite'), (capability, input) => {
    reads.push(capability);
    return reader(capability, input);
  });
  try {
    const runId = newEntityId();
    await host.submit(proposal, runId);
    const { run } = await host.settle(runId);
    return { reads, status: run.status, failure: run.failure?.message, output: run.output };
  } finally {
    await host.close();
  }
}

describe('a session plan', () => {
  const files = plan(
    [
      { id: 'G', op: 'workspace.files.glob', args: { pattern: { literal: '*.ts' } } },
      {
        id: 'R',
        op: 'workspace.files.read',
        each: { from: 'G.paths', max: 2 },
        args: { path: { item: '$' } }
      }
    ],
    ['R.items']
  );
  const index = { projectId: 'p', paths: ['main.ts', 'test.ts'], truncated: false };
  const textPage = (path: unknown, offset = 0) => ({
    file: { path, version: 3, digest: 'v3', sizeBytes: 6, updatedAt: 'today', lifecycle: 'alive' },
    formatClass: 'text',
    text: offset ? '乙' : '甲',
    offset,
    totalCharacters: 2,
    nextOffset: offset ? null : 1
  });

  it('expands glob paths and pins every continuation to the first observed file version', async () => {
    const reads: unknown[] = [];
    const result = await run(files, (tool, input) => {
      if (tool === 'workspace.files.glob') return index;
      reads.push(input);
      return textPage(input.path, Number(input.offset ?? 0));
    });
    expect(result, JSON.stringify(result)).toMatchObject({ status: 'succeeded' });
    expect(reads).toEqual(
      index.paths.flatMap((path) => [{ path }, { path, offset: 1, expectedVersion: 3 }])
    );
    expect(JSON.parse(result.output!).R_items).toMatchObject(
      index.paths.map((path) => ({
        input: { path },
        output: { text: '甲乙', nextOffset: null }
      }))
    );
  });

  it('stops an incomplete, over-limit or mixed-version workspace read before the next file', async () => {
    for (const [change, code] of [
      ['truncated', 'incomplete'],
      ['overflow', 'too_many_items'],
      ['version', 'version_changed'],
      ['gap', 'incomplete'],
      ['binary', 'text_required']
    ] as const) {
      const result = await run(files, (op, input) => {
        if (op === 'workspace.files.glob')
          return {
            ...index,
            truncated: change === 'truncated',
            paths: change === 'overflow' ? [...index.paths, 'extra.ts'] : index.paths
          };
        const page = textPage(input.path, Number(input.offset ?? 0));
        if (change === 'binary') return { ...page, formatClass: 'binary' };
        if (input.offset && change === 'version') page.file.digest = 'other';
        if (input.offset && change === 'gap') page.offset = 0;
        return page;
      });
      expect(result.failure).toContain('session_plan_' + code);
      expect(result.reads).toHaveLength(
        ['overflow', 'truncated'].includes(change) ? 1 : change === 'binary' ? 2 : 3
      );
    }
  });

  it('selects one entry, follows its pages and hands back the merged list', async () => {
    const result = await run(
      plan([calendars, eventsOf({ title: { input: 'calendar' } })], ['B.items'])
    );
    expect(result, JSON.stringify(result)).toMatchObject({ status: 'succeeded' });
    expect(result.reads).toEqual(['calendar.list', 'calendar.read', 'calendar.read']);
    expect(JSON.parse(result.output!)).toEqual({
      B_items: [
        {
          input: { calendarId: 'team' },
          output: {
            events: [
              { id: '1', title: '例会' },
              { id: '2', title: '复盘' }
            ],
            coverage: { total: 2, returned: 2 }
          }
        }
      ]
    });
  });

  const events = {
    id: 'A',
    op: 'calendar.read',
    args: { calendarId: { literal: 'team' } }
  };
  const page = (total: number | null, nextCursor?: string) => ({
    events: [{ id: '1', title: '例会' }],
    coverage: { total, returned: 1 },
    ...(nextCursor ? { nextCursor } : {})
  });

  it('stops before consuming missing, contradictory or looping pages', async () => {
    const proposal = plan(
      [
        events,
        { id: 'B', op: 'record.read', each: { from: 'A.events' }, args: { id: { item: 'id' } } }
      ],
      ['B.items']
    );
    for (const pages of [
      [page(2)],
      [page(3, 'next'), page(null)],
      [page(3, 'next'), page(2)],
      [page(null, 'next'), page(1)],
      [{ ...page(1), coverage: { total: 1, returned: 2 } }],
      [{ events: [], coverage: { total: null, returned: 0 }, nextCursor: 'next' }],
      [page(null, 'a'), page(null, 'b'), page(null, 'a')]
    ]) {
      let index = 0;
      const result = await run(proposal, (op, input) =>
        op === 'calendar.read' ? pages[index++]! : answers(op, input)
      );
      expect(result.failure, JSON.stringify(pages)).toContain('session_plan_incomplete');
      expect(result.reads).toEqual(pages.map(() => 'calendar.read'));
    }
  });

  it('retains a known total when the final page cannot count', async () => {
    const result = await run(plan([events], ['A.coverage']), (op, input) =>
      input.cursor
        ? { ...answers(op, input), coverage: { total: null, returned: 1 } }
        : answers(op, input)
    );
    expect(JSON.parse(result.output!)).toEqual({ A_coverage: { total: 2, returned: 2 } });
  });

  it('keeps an explicit cursor scoped to just the requested page', async () => {
    const request = { ...events, args: { ...events.args, cursor: { literal: 'middle' } } };
    const result = await run(plan([request], ['A.events', 'A.coverage', 'A.nextCursor']), () =>
      page(3, 'last')
    );
    expect(result.reads).toEqual(['calendar.read']);
    expect(JSON.parse(result.output!)).toMatchObject({
      A_coverage: { total: 3, returned: 1 },
      A_nextCursor: 'last'
    });
  });

  it('makes no further read when a needed field is absent, a list has no match or a version differs', async () => {
    const record: SessionPlan['steps'][number] = {
      id: 'R',
      op: 'record.read',
      args: { id: { literal: 'r1' } }
    };
    const next = (from: string): SessionPlan['steps'][number] => ({
      id: 'N',
      op: 'record.read',
      args: { id: { from } }
    });
    // One of the two calendars has no id, so neither of them is read.
    const gap = await run(plan([calendars, eventsOf()], ['B.items']));
    expect(gap.reads).toEqual(['calendar.list']);
    expect(gap.failure).toContain('session_plan_missing_value: B.calendarId');

    const absent = await run(plan([record, next('R.owner')], ['N.revision']));
    expect(absent.reads).toEqual(['record.read']);
    expect(absent.failure).toContain('session_plan_missing_value: N.id');

    const unmatched = await run(
      plan([calendars, eventsOf({ title: { input: 'calendar' } })], ['B.items']),
      (_capability) => ({ calendars: [{ id: 'other', title: '市场' }] })
    );
    expect(unmatched.reads).toEqual(['calendar.list']);
    expect(unmatched.failure).toContain('session_plan_no_match');
    expect(unmatched.failure).toContain('市场');

    const stale = await run(
      plan(
        [{ ...record, expect: { revision: { input: 'revision' } } }, next('R.id')],
        ['N.revision']
      ),
      (_capability, input) => ({ id: input.id, revision: 8 })
    );
    expect(stale.reads).toEqual(['record.read']);
    expect(stale.failure).toContain('session_plan_expectation_failed: R.revision is 8, not 7');
  });

  it('filters and reduces complete results without holding the lists they came from', async () => {
    const rows = [
      { id: '1', title: '例会', hours: 0.1, due: '2026-01-05T09:00:00+08:00' },
      { id: '2', title: '复盘会', hours: 0.2, due: '2026-01-05T02:00:00Z' },
      { id: '3', title: '周会', hours: 4 }
    ];
    const list: SessionPlan['steps'][number] = {
      id: 'T',
      op: 'task.list',
      args: {},
      compute: {
        timed: { list: 'tasks', where: { due: { exists: true } }, fields: ['id'] },
        late: {
          list: 'tasks',
          where: { due: { gt: { literal: '2026-01-05T09:30:00+08:00' } } },
          count: true
        },
        hours: { list: 'tasks', where: { hours: { lt: { literal: 1 } } }, sum: 'hours' },
        longest: { list: 'tasks', max: 'hours' },
        none: { list: 'tasks', where: { title: { literal: '年会' } }, min: 'hours' },
        named: {
          list: 'tasks',
          where: { title: { contains: { literal: '会' }, not: { literal: '例会' } } },
          count: true
        }
      }
    };
    const names = Object.keys(list.compute!);
    const read: SessionPlan['steps'][number] = {
      id: 'B',
      op: 'calendar.read',
      each: { from: 'T.timed' },
      args: { calendarId: { item: 'id' } },
      compute: {
        titles: {
          list: 'items.output.events',
          where: { id: { in: ['2'] } },
          fields: ['title']
        },
        known: {
          list: 'items.output.events',
          where: { id: { in: { from: 'T.ids' } } },
          count: true
        }
      }
    };
    const result = await run(
      plan([list, read], [...names.map((name) => 'T.' + name), 'B.titles', 'B.known']),
      (op, input) => (op === 'task.list' ? { ids: ['1'], tasks: rows } : answers(op, input))
    );
    expect(result, JSON.stringify(result)).toMatchObject({ status: 'succeeded' });
    expect(JSON.parse(result.output!)).toEqual({
      T_timed: [{ id: '1' }, { id: '2' }],
      T_late: 1,
      T_hours: 0.3,
      T_longest: 4,
      T_none: null,
      T_named: 2,
      B_titles: [{ title: '复盘' }, { title: '复盘' }],
      B_known: 2
    });

    const gap = await run(
      plan([{ ...list, compute: { total: { list: 'tasks', sum: 'hours' } } }], ['T.total']),
      () => ({ ids: [], tasks: [...rows, { id: '4', title: '未估' }] })
    );
    expect(gap.failure).toContain('session_plan_missing_value: T.total: hours is absent from 1');
  });

  it('stops on a result outside its declared structure', async () => {
    const result = await run(
      plan([calendars, eventsOf({ title: { input: 'calendar' } })], ['B.items']),
      () => ({ calendars: '项目组' })
    );
    expect(result).toMatchObject({ status: 'failed', reads: ['calendar.list'] });
    expect(result.failure).toContain('session_plan_output_invalid');
  });

  it('repeats a read whose service was briefly unreachable, and no other failure', async () => {
    const one = plan([calendars], ['A.calendars']);
    const failing = (code: string, times: number): Reader => {
      let count = 0;
      return (capability, input) => {
        if (count++ < times) throw Object.assign(new Error(code), { code });
        return answers(capability, input);
      };
    };
    expect(await run(one, failing('provider_rate_limited', 1))).toMatchObject({
      status: 'succeeded',
      reads: ['calendar.list', 'calendar.list']
    });
    expect(await run(one, failing('provider_forbidden', 1))).toMatchObject({
      status: 'failed',
      reads: ['calendar.list']
    });
  });

  it('continues after its process was killed without repeating a read that succeeded', async () => {
    const path = join(root, 'ledger.sqlite');
    const log = join(root, 'reads.log');
    const runId = newEntityId();
    const proposal = plan([calendars, eventsOf({ title: { input: 'calendar' } })], ['B.items']);
    const child = fork(
      resolve('tests/fixtures/session-plan-host.ts'),
      [path, log, runId, JSON.stringify(proposal), 'calendar.read'],
      { execPath: process.execPath, execArgv: ['--import', 'tsx'], stdio: 'pipe' }
    );
    let diagnostics = '';
    child.stderr?.on('data', (data: Buffer) => (diagnostics += data.toString()));
    const exited = new Promise<void>((done) => child.once('exit', () => done()));
    try {
      await new Promise<void>((done, fail) => {
        child.once('message', () => done());
        child.once('exit', () => fail(new Error(`plan process ended early: ${diagnostics}`)));
      });
    } finally {
      child.kill('SIGKILL');
      await exited;
    }
    expect(await readFile(log, 'utf8')).toBe('calendar.list\ncalendar.read\n');

    const reads: string[] = [];
    const host = await openPlanHost(path, (capability, input) => {
      reads.push(capability);
      return answers(capability, input);
    });
    try {
      const { run: settled, calls } = await host.settle(runId);
      expect(settled.status, settled.failure?.message).toBe('succeeded');
      // The lost page is read again under its original call; the list before it is not.
      expect(reads).toEqual(['calendar.read', 'calendar.read']);
      expect(calls.map((call) => call.capabilityId)).toEqual([
        'calendar.list',
        'calendar.read',
        'calendar.read'
      ]);
    } finally {
      await host.close();
    }
  }, 60_000);
});
