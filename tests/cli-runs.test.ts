import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  AgentRunService,
  InMemoryRunStore,
  LocalTrustedTarget,
  ScriptedModelAdapter,
  builtinTestCapabilities
} from '@keeco/agent-runtime';
import { formatEvents, formatRunDetail, formatRunRow, runsCommand } from '../apps/cli/src/runs.js';

/**
 * Narrows the round-20 submit union — these suites proceed on the run the
 * ledger accepted, so a refusal fails the test with its reason instead of a
 * TypeError on a missing property.
 */
const runOf = (submitted: Awaited<ReturnType<AgentRunService['submit']>>) => {
  if (submitted.outcome === 'refused')
    throw new Error(`submission refused: ${submitted.reason} (${submitted.message})`);
  return submitted.run;
};

/**
 * Ledger observation commands: the pure formatters pin the output shape and
 * the dispatcher routes list/show/events against the store port — the same
 * code path the CLI entry uses with PgRunStore (verified against PostgreSQL
 * by the real-process smoke in the verification record).
 */

function logs(): { lines: string[]; restore: () => void } {
  const lines: string[] = [];
  const spy = vi.spyOn(console, 'log').mockImplementation((line: string) => {
    lines.push(line);
  });
  return { lines, restore: () => spy.mockRestore() };
}

afterEach(() => vi.restoreAllMocks());

async function seededService() {
  const store = new InMemoryRunStore();
  // Scripted clock and id sequence: ledger ordering ties break on id, so real
  // timestamps plus random ids would make newest-first a coin flip within a
  // millisecond.
  const clockMs = { value: Date.parse('2026-09-17T00:00:00Z') };
  let idSeq = 0;
  const service = new AgentRunService({
    store,
    targets: [new LocalTrustedTarget(new ScriptedModelAdapter([]), builtinTestCapabilities())],
    authority: 'cli-test',
    scope: { tenantId: 'tenant-a', workspaceId: 'ws-1' },
    workerId: 'w1',
    now: () => new Date(clockMs.value++),
    makeId: (prefix) => `${prefix}_${(idSeq++).toString(36).padStart(8, '0')}`
  });
  return { store, service, scope: { tenantId: 'tenant-a', workspaceId: 'ws-1' } };
}

describe('run observation formatters', () => {
  it('renders a list row with status, timestamp, id and prompt preview', async () => {
    const { store, service, scope } = await seededService();
    const submitted = await service.submit({
      idempotencyKey: 'cli-row-0001',
      prompt: 'check the ledger from a terminal',
      tools: []
    });
    await service.dispatchAll();
    const run = (await store.getRun(runOf(submitted).id))!;
    const row = formatRunRow(run);
    expect(row).toContain('succeeded');
    expect(row).toContain(run.createdAt.toISOString());
    expect(row).toContain(run.id);
    expect(row).toContain('check the ledger from a terminal');
    expect(run.tenantId).toBe(scope.tenantId);
  });

  it('renders run detail with lifecycle, transcript, calls and checkpoints', async () => {
    const { store } = await seededService();
    const scripted = new ScriptedModelAdapter([
      {
        content: null,
        toolCalls: [{ id: 'tc1', name: 'test.echo', arguments: '{"text":"keeco"}' }]
      },
      { content: 'final: ok', toolCalls: [] }
    ]);
    const rich = new AgentRunService({
      store,
      targets: [new LocalTrustedTarget(scripted, builtinTestCapabilities())],
      authority: 'cli-test',
      scope: { tenantId: 'tenant-a', workspaceId: 'ws-1' },
      workerId: 'w1'
    });
    const submitted = await rich.submit({
      idempotencyKey: 'cli-detail-0001',
      prompt: 'use the tool please',
      tools: ['test.echo']
    });
    await rich.dispatchAll();
    const run = (await store.getRun(runOf(submitted).id))!;
    const calls = await store.listCalls(run.id);
    const checkpoints = await store.listCheckpoints(run.id, 50);
    const detail = formatRunDetail(run, calls, checkpoints);
    expect(detail).toContain(`run ${run.id}  [succeeded]`);
    expect(detail).toContain('output: final: ok');
    expect(detail).toContain('tools: test.echo');
    expect(detail).toContain('transcript:');
    expect(detail).toContain('tool test.echo');
    expect(detail).toContain(`calls (${calls.length}):`);
    expect(detail).toContain('model.generate');
    expect(detail).toContain('test.echo');
    expect(detail).toContain(`checkpoints (${checkpoints.length}):`);
  });

  it('renders event lines with sequence, time, type and head bookkeeping', async () => {
    const { store, service } = await seededService();
    const submitted = await service.submit({
      idempotencyKey: 'cli-events-0001',
      prompt: 'observe events',
      tools: []
    });
    await service.dispatchAll();
    const page = await store.listEvents(runOf(submitted).id, 0, 100);
    const text = formatEvents(page);
    expect(text).toContain('run.started');
    expect(text).toContain('run.succeeded');
    expect(text).toMatch(/\(\d+ events, head seq \d+\)/);
  });
});

describe('runs command dispatch', () => {
  it('lists runs newest first and filters by status', async () => {
    const { store, service, scope } = await seededService();
    await service.submit({ idempotencyKey: 'cli-list-0001', prompt: 'first', tools: [] });
    await service.dispatchAll();
    await service.submit({ idempotencyKey: 'cli-list-0002', prompt: 'second', tools: [] });
    await service.dispatchAll();
    const { lines, restore } = logs();
    try {
      await runsCommand(['list'], store, scope);
      const rows = lines.filter((line) => line.includes('run_'));
      expect(rows).toHaveLength(2);
      expect(lines.at(-1)).toContain('newest first');
      expect(rows[1]).toContain('first');
      expect(rows[0]).toContain('second');
      const before = lines.length;
      await runsCommand(['list', '--status', 'running'], store, scope);
      expect(lines.slice(before).some((line) => line.includes('run_'))).toBe(false);
      expect(lines.at(-1)).toContain('status running');
      await service.submit({ idempotencyKey: 'cli-list-0003', prompt: 'third', tools: [] });
      await runsCommand(['list', '--limit', '1'], store, scope);
      expect(lines.at(-2)).toContain('third');
      await runsCommand(['list', '--limit', '1', '--status', 'succeeded'], store, scope);
      expect(lines.at(-2)).toContain('second');
      expect((await store.listRuns(scope, { limit: 1 }))[0]?.input.prompt).toBe('first');
    } finally {
      restore();
    }
  });

  it('shows a run and rejects unknown ids or usage', async () => {
    const { store, service, scope } = await seededService();
    const submitted = await service.submit({
      idempotencyKey: 'cli-show-0001',
      prompt: 'show me',
      tools: []
    });
    await service.dispatchAll();
    const { lines, restore } = logs();
    try {
      await runsCommand(['show', runOf(submitted).id], store, scope);
      expect(lines[0]).toContain(`run ${runOf(submitted).id}`);
    } finally {
      restore();
    }
    await expect(runsCommand(['show', 'run_missing'], store, scope)).rejects.toThrow(
      '未找到运行 run_missing。'
    );
    await expect(runsCommand(['show'], store, scope)).rejects.toThrow('Usage');
    await expect(runsCommand(['list', '--status', 'exploded'], store, scope)).rejects.toThrow(
      'Usage'
    );
    await expect(runsCommand(['purge'], store, scope)).rejects.toThrow('Usage');
  });

  it('tails run events from a cursor', async () => {
    const { store, service, scope } = await seededService();
    const submitted = await service.submit({
      idempotencyKey: 'cli-tail-0001',
      prompt: 'tail events',
      tools: []
    });
    await service.dispatchAll();
    const { lines, restore } = logs();
    try {
      await runsCommand(['events', runOf(submitted).id, '--after', '0'], store, scope);
      expect(lines.some((line) => line.includes('run.started'))).toBe(true);
      expect(lines.at(-1)).toContain('head seq');
    } finally {
      restore();
    }
  });
});
