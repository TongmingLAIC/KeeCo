import { Context } from '@keeco/cordis';
import { MonitorService, type MonitorRunRecord } from '@keeco/monitor';
import { reportedCosts } from '@keeco/usage';
import Fastify from 'fastify';
import { expect, it, vi } from 'vitest';
import { registerAgentMonitor } from '../apps/api/src/agent-monitor.js';
import { PluginUnavailableError } from '../apps/api/src/plugin-errors.js';

const start = Date.now() - 60_000;
const at = (offset: number) => new Date(start + offset).toISOString();
const run: MonitorRunRecord = {
  runId: 'run',
  sessionId: 'session',
  title: 'private',
  createdAt: at(0),
  updatedAt: at(5000),
  status: 'succeeded',
  calls: [
    {
      kind: 'model',
      name: 'model',
      startedAt: at(0),
      endedAt: at(1500),
      outcome: 'succeeded',
      tokens: 40
    },
    {
      kind: 'tool',
      name: 'web.fetch',
      startedAt: at(1500),
      endedAt: at(1900),
      read: true,
      outcome: 'failed'
    },
    {
      kind: 'tool',
      name: 'web.fetch',
      startedAt: at(2000),
      endedAt: at(4000),
      read: true,
      repeatedRead: true,
      outcome: 'succeeded'
    },
    {
      kind: 'tool',
      name: 'web.search',
      startedAt: at(2500),
      endedAt: at(3000),
      read: true,
      outcome: 'succeeded'
    }
  ],
  costs: [{ currency: 'CNY', costDecimal: '0.123456789012' }]
};

it('counts overlapping tools once and keeps private performance out of diagnostic events', async () => {
  const monitor = new MonitorService(new Context(), { capacity: 2 });
  const snapshot = await monitor.performance({
    days: 7,
    read: async () => ({
      usageVisible: true,
      runs: [
        run,
        {
          ...run,
          runId: 'failed',
          status: 'failed',
          updatedAt: at(9000),
          calls: [],
          costs: [
            { currency: 'CNY', costDecimal: '0.000000000001' },
            { currency: 'USD', costDecimal: '1' }
          ]
        },
        { ...run, runId: 'active', status: 'running', calls: [], costs: [] }
      ],
      truncated: false
    }),
    sumCosts: reportedCosts
  });
  expect(snapshot.usageVisible).toBe(true);
  expect(snapshot.summary).toMatchObject({
    p50Ms: 5000,
    p95Ms: 9000,
    completed: 2,
    succeeded: 1,
    running: 1,
    modelCalls: 1,
    toolCalls: 3,
    readCalls: 3,
    repeatedReads: 1,
    failedTools: 1,
    tokens: 40,
    costs: [
      { currency: 'CNY', costDecimal: '0.123456789013' },
      { currency: 'USD', costDecimal: '1.000000000000' }
    ]
  });
  expect(snapshot.runs[0]).toMatchObject({
    segments: [
      { phase: 'model', startMs: 0, elapsedMs: 1500 },
      { phase: 'tool', startMs: 1500, elapsedMs: 400 },
      { phase: 'tool', startMs: 2000, elapsedMs: 2000 },
      { phase: 'tool', startMs: 2500, elapsedMs: 500 }
    ],
    firstReadMs: 3000,
    modelWallMs: 1500,
    toolWallMs: 2400,
    tools: [
      { name: 'web.fetch', calls: 2, failed: 1, repeatedReads: 1, wallMs: 2400 },
      { name: 'web.search', calls: 1, failed: 0, repeatedReads: 0, wallMs: 500 }
    ]
  });
  expect(monitor.snapshot().events).toEqual([]);
});

it('distinguishes incomplete usage from zero and bounds the reporting window', async () => {
  const monitor = new MonitorService(new Context(), { capacity: 2 });
  const snapshot = await monitor.performance({
    days: 1,
    read: async ({ limit }) => ({
      runs: Array.from({ length: limit + 1 }, (_, i) => ({
        ...run,
        runId: String(i),
        partial: i === 0
      })),
      truncated: false
    }),
    sumCosts: reportedCosts
  });
  expect(snapshot.runs).toHaveLength(50);
  expect(snapshot.truncated).toBe(true);
  expect(snapshot.runs[0]).toMatchObject({ firstReadMs: null, tokens: null });
  expect(snapshot.summary).toMatchObject({ partial: true, tokens: null, modelCalls: 50 });
});

it('accounts for overlap across model and tool windows and diagnoses only measured behavior', async () => {
  const monitor = new MonitorService(new Context(), { capacity: 2 });
  const model = run.calls[0]!;
  const tool = run.calls[2]!;
  const first = {
    ...run,
    updatedAt: at(85_000),
    strategy: 'harness/agent',
    version: 'v2',
    calls: [
      { ...model, endedAt: at(40_000), outcome: 'failed' },
      { ...tool, startedAt: at(30_000), endedAt: at(40_000), repeatedRead: false },
      { ...tool, startedAt: at(35_000), endedAt: at(39_000) },
      { ...tool, startedAt: at(40_000), endedAt: at(41_000), outcome: 'failed' },
      { ...tool, startedAt: at(41_000), endedAt: at(42_000) }
    ]
  };
  const result = await monitor.performance({
    days: 30,
    cursor: 'older',
    sumCosts: reportedCosts,
    read: async ({ cursor }) => {
      expect(cursor).toBe('older');
      return {
        runs: [first, { ...first, runId: 'partial', partial: true }],
        truncated: true,
        nextCursor: 'last'
      };
    }
  });
  expect(result.nextCursor).toBe('last');
  expect(result.runs[0]).toMatchObject({
    strategy: 'harness/agent',
    version: 'v2',
    toolWallMs: 12_000,
    modelWallMs: 40_000,
    parallelMs: 4_000,
    otherMs: 43_000,
    diagnostics: expect.arrayContaining([
      { code: 'model-failures', value: 1 },
      { code: 'no-progress', value: 3 },
      { code: 'parallel', value: 4000 },
      { code: 'slow-read', value: 39_000 },
      { code: 'long-wait', value: 43_000 }
    ])
  });
  expect(result.runs[1]).not.toHaveProperty('otherMs');
  expect(result.runs[1]?.diagnostics?.map((d) => d.code)).not.toContain('long-wait');
});

it('refuses a disabled panel or a revocation while a performance snapshot is being read', async () => {
  const app = Fastify();
  const url = '/api/v1/agent-activity/monitor';
  let gate = 'workspace';
  const monitor = new MonitorService(new Context(), { capacity: 2 });
  const performance = vi.fn(async () =>
    monitor.performance({
      days: 7,
      read: async () => ({ runs: [run], truncated: false }),
      sumCosts: reportedCosts
    })
  );
  registerAgentMonitor(
    app,
    {
      workspaceId: 'workspace',
      get engine(): never {
        throw new Error('Unexpected ledger query');
      },
      principal: () => ({ userId: 'user', tenantId: 'tenant', ownerId: 'owner' }),
      permits: async (_, permission) =>
        permission === 'workspace.access' ? gate !== 'workspace' : gate !== 'revoked'
    },
    {
      application: {
        async withPermissions(_, permissions, task) {
          expect(permissions).toEqual(['sessions.read']);
          if (gate === 'sessions') throw Object.assign(new Error(), { statusCode: 403 });
          const result = await task();
          if (gate === 'usage') gate = 'revoked';
          return result;
        }
      }
    },
    {
      monitor: { performance, timeline: monitor.timeline.bind(monitor) },
      admit: async () =>
        gate === 'disabled'
          ? null
          : async () => {
              if (gate === 'uninstalled') throw new PluginUnavailableError('Monitor');
            }
    }
  );
  try {
    for (gate of ['workspace', 'sessions', 'disabled', 'usage', 'uninstalled']) {
      const reply = await app.inject({ url });
      expect(reply.statusCode).toBe(['disabled', 'uninstalled'].includes(gate) ? 503 : 403);
      expect(reply.body).not.toContain('private');
    }
    expect(performance).toHaveBeenCalledTimes(2);
  } finally {
    await app.close();
  }
});
