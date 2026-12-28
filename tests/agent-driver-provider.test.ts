import { describe, expect, it } from 'vitest';
import {
  AgentRunService,
  InMemoryRunStore,
  LocalTrustedTarget,
  defaultAgentDriver,
  type AgentDriver
} from '@keeco/agent-runtime';

const scope = { tenantId: 'local', workspaceId: 'default' };
describe('versioned Agent decision provider', () => {
  it('does not recover or advance a Run whose composition this node does not own', async () => {
    const store = new InMemoryRunStore();
    const pending = await store.submitRun({
      runId: 'foreign-composition-run',
      taskId: 'foreign-composition-task',
      ...scope,
      authority: 'test',
      idempotencyKey: 'foreign-composition',
      idempotencyDigest: 'foreign-composition-digest',
      prompt: 'hello',
      tools: [],
      budget: { maxCalls: 2, maxAttemptsPerCall: 1, runDeadlineMs: 60_000 },
      binding: null,
      principal: null,
      history: null,
      now: new Date()
    });
    const service = new AgentRunService({
      store,
      scope,
      authority: 'test',
      targets: [],
      canServeRun: () => false
    });
    expect(await service.recover()).toBe(0);
    await service.step(pending.run.id);
    expect((await store.getRun(pending.run.id))?.status).toBe('pending');
  });

  it('records a failing provider as a terminal failure instead of retrying the strategy forever', async () => {
    const store = new InMemoryRunStore();
    const service = new AgentRunService({
      store,
      scope,
      authority: 'test',
      targets: [],
      driver: {
        ...defaultAgentDriver,
        next() {
          throw new Error('provider detail');
        }
      }
    });
    const submitted = await service.submit({ idempotencyKey: 'driver-error', prompt: 'hello' });
    if (submitted.outcome !== 'created') throw new Error('submission failed');
    expect((await store.getRun(submitted.run.id))?.failure?.message).toBe('Agent 驱动决策失败。');
    expect(await store.listCalls(submitted.run.id)).toHaveLength(0);
  });
  it('replaces decision policy while preserving the same ledger authority', async () => {
    const store = new InMemoryRunStore();
    const driver: AgentDriver = {
      ...defaultAgentDriver,
      id: 'test.custom',
      version: '1',
      next: () => ({ action: 'complete', output: 'custom result' })
    };
    const service = new AgentRunService({ store, scope, authority: 'test', targets: [], driver });
    const submitted = await service.submit({ idempotencyKey: 'custom-driver', prompt: 'hello' });
    if (submitted.outcome !== 'created') throw new Error('submission failed');
    const run = await store.getRun(submitted.run.id);
    expect(run?.output).toBe('custom result');
    expect(run?.driverState).toMatchObject({ strategy: { id: 'test.custom', version: '1' } });
  });

  it('refuses a different provider after restart without creating more work', async () => {
    const store = new InMemoryRunStore();
    const paused: AgentDriver = {
      ...defaultAgentDriver,
      id: 'test.custom',
      version: '1',
      next: () => ({ action: 'await-receipts' })
    };
    const first = new AgentRunService({
      store,
      scope,
      authority: 'test',
      targets: [],
      driver: paused
    });
    const submitted = await first.submit({ idempotencyKey: 'driver-recovery', prompt: 'hello' });
    if (submitted.outcome !== 'created') throw new Error('submission failed');
    const recovered = new AgentRunService({
      store,
      scope,
      authority: 'test',
      targets: [],
      driver: { ...paused, version: '2' }
    });
    await recovered.step(submitted.run.id);
    expect((await store.getRun(submitted.run.id))?.failure?.message).toContain('strategy drift');
    expect(await store.listCalls(submitted.run.id)).toEqual([]);
  });

  it('refuses already-enqueued model work before any external call after strategy drift', async () => {
    const store = new InMemoryRunStore();
    let externalCalls = 0;
    const target = new LocalTrustedTarget(
      {
        id: 'counting',
        async generate() {
          externalCalls++;
          return { content: 'unexpected', toolCalls: [] };
        }
      },
      []
    );
    const first = new AgentRunService({ store, scope, authority: 'test', targets: [target] });
    const submitted = await first.submit({ idempotencyKey: 'queued-drift', prompt: 'hello' });
    if (submitted.outcome !== 'created') throw new Error('submission failed');
    expect(await store.listCalls(submitted.run.id)).toHaveLength(1);
    const second = new AgentRunService({
      store,
      scope,
      authority: 'test',
      targets: [target],
      driver: { ...defaultAgentDriver, version: 'different' }
    });
    await second.dispatchAll();
    expect(externalCalls).toBe(0);
    expect((await store.getRun(submitted.run.id))?.status).toBe('failed');
    expect((await store.listCalls(submitted.run.id))[0]?.error?.code).toBe('driver_unavailable');
  });
});
