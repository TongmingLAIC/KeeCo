import { buildExecutionBinding, type RunRecord } from '@keeco/agent-runtime';
import { newEntityId } from '@keeco/ids';
import { expect, it, onTestFinished } from 'vitest';
import { DeliveryReminder } from '../packages/execution-plane/src/delivery-reminder.js';
import { HarnessBootstrap } from '../packages/execution-plane/src/harness/bootstrap.js';
import { AgentRunOrchestrator } from '../packages/execution-plane/src/harness/run-orchestrator.js';
import {
  createMemoryPersistencePlugin,
  fixtureResolver,
  invocationFor,
  MemoryRunLedger,
  ScriptedGovernedClient
} from './fixtures/dsh-run-path/helpers.js';

it.each([
  { open: true, calls: 2 },
  { open: false, calls: 1 }
])('a plain reply with open deliveries $open takes $calls model calls', async ({ open, calls }) => {
  const client = new ScriptedGovernedClient([]);
  const ledger = new MemoryRunLedger();
  const host = { role: 'api' as const, ownerId: 'delivery' };
  const bootstrap = new HarnessBootstrap(host);
  const reminder = new DeliveryReminder(
    { getRun: async () => ({ status: 'running' }) as RunRecord },
    [async () => (open ? [{ subject: 'doc', revision: '2', text: '第 3 页还没有查看' }] : [])],
    (error) => {
      throw error;
    }
  );
  const orchestrator = new AgentRunOrchestrator({
    bootstrap,
    ledger,
    plainReplyContinuation: (runId) => reminder.next(runId)
  });
  onTestFinished(async () => {
    await orchestrator.dispose();
    await bootstrap.close();
  });
  const publicationId = newEntityId();
  const generation = await bootstrap.mount({
    ...host,
    publicationId,
    entries: [{ id: 'persist', name: 'persistence' }],
    moduleResolver: fixtureResolver(
      new Map([
        ['persistence', createMemoryPersistencePlugin('persistence', [], ledger.sessionTable)]
      ])
    )
  });
  bootstrap.registerGovernedRoutes({
    routes: { governed: { name: 'fixture' } },
    clientFor: () => client,
    resolveInvocation: async ({ sessionId, callId }) => {
      const owner = await ledger.resolveRunForSession(sessionId!);
      return owner ? invocationFor(owner, callId) : null;
    }
  });
  const [tenantId, workspaceId, sessionId, runId] = Array.from({ length: 4 }, () => newEntityId());
  ledger.seedRun(runId!);
  const selected = await orchestrator.selectOrCreate({
    executionBinding: buildExecutionBinding({
      principal: {
        tenantId: tenantId!,
        workspaceId: workspaceId!,
        subject: { kind: 'user', id: newEntityId() },
        source: 'http-session',
        delegatedBy: null
      },
      agent: null,
      model: null,
      tools: [],
      skills: [],
      budget: { maxCalls: 10, maxAttemptsPerCall: 2, runDeadlineMs: 60000 },
      compilerVersion: 'fixture/v1',
      targetRequirements: { networkPolicy: null, deploymentTarget: null, sandboxProvider: null }
    }),
    sessionContext: {
      sessionId: sessionId!,
      policyRevision: 1,
      sourceInputSeq: 1,
      digest: 'fixture',
      sections: []
    },
    ownership: {
      tenantId: tenantId!,
      workspaceId: workspaceId!,
      conversationId: sessionId!,
      runId: runId!,
      runtimeSessionId: newEntityId(),
      publicationId,
      generationId: generation.id,
      createdAt: new Date().toISOString()
    },
    agentOptions: { provider: 'governed', model: 'fixture' },
    resume: false
  });
  if (selected.path !== 'bridge') throw Error('Expected native bridge');
  expect(await orchestrator.deliver(runId!, newEntityId(), '做一份经营分析')).toBe(true);
  await selected.run.whenIdle();
  expect(client.calls).toHaveLength(calls);
  if (open) expect(JSON.stringify(client.calls[1]!.transcript)).toContain('第 3 页还没有查看');
  expect(
    selected.run.agent.session.workingEvents().filter((e) => e.type === 'turn/end')
  ).toHaveLength(1);
});
