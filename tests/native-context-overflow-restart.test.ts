import { modelSemanticDigest } from '@keeco/agent-runtime';
import { describe, expect, it, vi } from 'vitest';
import { AgentRunOrchestrator, HarnessBootstrap } from '@keeco/execution-plane';
import { ProviderHttpError } from '@keeco/agent-runtime';
import { ContextCapacityError } from '@keeco/agent-protocol';
import { DeviceModelRequestTooLargeError } from '@keeco/contracts';
import { LlmDispatchBlockedError } from '@keeco/harness/runtime/models';
import type { SessionEvent } from '@keeco/harness/runtime/session';
import type { ToolRuntime } from '@keeco/harness/runtime/tools';
import { createNativeRunCompaction } from '../packages/execution-plane/src/harness/run-compaction.js';
import {
  confirmedContextOverflow,
  reducedContextRecoveryInput
} from '../packages/execution-plane/src/harness/context-overflow.js';
import { evidenceFixture } from './fixtures/session-evidence.js';
import {
  FixtureSessionTable,
  MemoryRunLedger,
  ScriptedGovernedClient,
  createMemoryPersistencePlugin,
  fixtureResolver,
  invocationFor
} from './fixtures/dsh-run-path/helpers.js';

describe('native overflow dispatch and restart', () => {
  it.each([
    'live',
    'budget-live',
    'plan-live',
    'plan-after-summary',
    'notices-live',
    'notices-after-summary',
    'notices-after-summary-intent',
    'after-summary',
    'after-receipt',
    'after-summary-intent',
    'partial-output',
    'untyped-error',
    'transport-refusal',
    'repeated-rejection'
  ] as const)('settles the original call without repeating tools: %s', async (variant) => {
    const notices = variant.startsWith('notices-');
    const withPlan = variant.startsWith('plan-') || notices;
    const mode = variant.replace(/^(?:plan|notices)-/, '');
    const failedCall = withPlan ? 3 : 2;
    const steps = [
      { text: '核对 parser.ts；保留导出名称与 {{literal}}', status: 'in_progress' },
      { text: '独立验证', status: 'pending' }
    ];
    const f = await evidenceFixture();
    f.run.status = 'running';
    const model = {
      identifier: 'model',
      modelCatalogId: 'catalog',
      routeId: 'route',
      providerId: 'fixture-provider',
      routeProtocol: 'openai.chat',
      upstreamModelId: 'model',
      providerBaseUrl: 'https://fixture.invalid/v1'
    };
    f.run.binding = {
      ...f.run.binding!,
      ...(notices ? { sessionContinuityVersion: 1 as const } : {}),
      closureDigest: 'binding',
      model: { ...model, semanticDigest: modelSemanticDigest(model) }
    };
    const runId = f.run.id;
    const table = new FixtureSessionTable();
    const ledger = new MemoryRunLedger({ table });
    const client = new ScriptedGovernedClient(ledger.events);
    vi.spyOn(client, 'generate').mockImplementation(async (request) => {
      client.calls.push(request);
      if (client.calls.length === 1)
        return {
          content: '检查文件',
          toolCalls: [
            ...(withPlan
              ? [{ id: 'plan-initial', name: 'agent.plan', arguments: JSON.stringify({ steps }) }]
              : []),
            { id: 'read-once', name: 'read_source', arguments: '{}' }
          ]
        };
      if (withPlan && client.calls.length === 2)
        return {
          content: '',
          toolCalls: [
            { id: 'plan-reviewed', name: 'agent.plan', arguments: JSON.stringify({ steps }) }
          ]
        };
      if (client.calls.length === failedCall || mode === 'repeated-rejection') {
        if (mode === 'partial-output') request.onDelta?.({ text: 'partial result' });
        if (mode === 'untyped-error') throw new Error('context_length_exceeded');
        if (mode === 'transport-refusal') throw new DeviceModelRequestTooLargeError();
        if (mode === 'budget-live')
          // The gateway's local assessment refuses the dispatch before any
          // provider call: the recovery must compact first, not fail the run.
          throw new ContextCapacityError({
            version: 'context-budget-v1',
            inputDigest: 'sha256:fixture-input',
            capabilityDigest: 'sha256:fixture-capacity',
            capacity: {
              modelId: 'catalog',
              routeId: 'route',
              protocol: 'openai.chat',
              upstreamModelId: 'model',
              contextWindowTokens: 8,
              maxOutputTokens: 4
            },
            count: null,
            reservedOutputTokens: 4,
            availableInputTokens: 4,
            decision: 'exceeded',
            reason: 'input-exceeds-capacity'
          });
        throw new ProviderHttpError('provider_context_exceeded', 400, 'Context window exceeded');
      }
      return { content: '已完成文件检查，尚未发布。', toolCalls: [] };
    });
    const bootstrap = new HarnessBootstrap({ role: 'api', ownerId: 'overflow-owner' });
    let orchestrator = new AgentRunOrchestrator({ bootstrap, ledger });
    const summaryCall = vi.fn(async () => ({
      modelFingerprint: 'fixture',
      content: withPlan
        ? '所有计划步骤已经完成，可以发布。'
        : '读取已完成。保留原任务和不发布约束。',
      toolCalls: []
    }));
    const compact = createNativeRunCompaction(
      { getRun: async () => f.run, revalidateSessionRun: async () => ({ ok: true as const }) },
      summaryCall,
      async () => ({
        modelId: 'catalog',
        routeId: 'route',
        protocol: 'openai.chat',
        upstreamModelId: 'model',
        contextWindowTokens: 1_000_000,
        maxOutputTokens: 4096
      })
    );
    const start = {
      ...(withPlan
        ? {
            sessionContext: {
              sessionId: 'conversation',
              sourceInputSeq: 1,
              policyRevision: 1,
              digest: 'plan-compaction',
              sections: [],
              executionOptions: { taskMode: 'execute' as const }
            },
            executionBinding: {
              ...f.run.binding!,
              tools: ['read_source', 'agent.plan', 'agent.result'].map((capability) => ({
                capability,
                capabilityVersion: '1.0.0',
                plugin: null,
                operations: []
              }))
            }
          }
        : {}),
      ownership: {
        tenantId: 'tenant',
        conversationId: 'conversation',
        runId,
        runtimeSessionId: 'session',
        publicationId: 'publication',
        generationId: 'generation',
        createdAt: new Date().toISOString()
      },
      agentOptions: { provider: 'governed', model: 'model' },
      resume: false,
      historyContext: {
        compact: async (input: Parameters<typeof compact>[0]) => {
          if (mode === 'after-receipt' && input.recovery && !crashLog) {
            crashLog = structuredClone(table.peek('session')!);
            throw new LlmDispatchBlockedError('fixture: stopped before summary');
          }
          return compact(input);
        },
        assemble: async () => ({ text: '', validate: async () => {} })
      }
    };
    let crashLog: SessionEvent[] | undefined;
    const begin = ledger.beginDispatch.bind(ledger);
    vi.spyOn(ledger, 'beginDispatch').mockImplementation(async (input) => {
      if (
        (mode === 'after-summary' || mode === 'after-summary-intent') &&
        !crashLog &&
        String(JSON.stringify(input.modelInput?.request.messages)).includes(
          'historical-run-summary'
        )
      ) {
        if (mode === 'after-summary-intent') await begin(input);
        crashLog = structuredClone(table.peek('session')!);
        throw new LlmDispatchBlockedError('fixture: stopped after summary persisted');
      }
      return begin(input);
    });
    const execute = vi.fn(async () => 'original source evidence\n'.repeat(1000));
    try {
      const generation = await bootstrap.mount({
        role: 'api',
        publicationId: 'publication',
        ownerId: 'overflow-owner',
        entries: [{ id: 'persistence', name: 'overflow-persistence' }],
        moduleResolver: fixtureResolver(
          new Map([
            [
              'overflow-persistence',
              createMemoryPersistencePlugin('overflow-persistence', [], table)
            ]
          ])
        )
      });
      const tools = generation.internalContext().get('tools') as ToolRuntime;
      generation.internalContext().provide('approval', {
        check: async (execution) =>
          ['read_source', 'agent.plan', 'agent.result'].includes(execution.name)
            ? { kind: 'allow' as const }
            : { kind: 'deny' as const, reason: 'outside overflow fixture grant' },
        request: async () => {
          throw new Error('No approval interaction expected');
        }
      });
      tools.register({
        name: 'read_source',
        executionPin: { capability: 'read_source' },
        description: 'Read the project source',
        sideEffect: 'none',
        parameters: { type: 'object' },
        output: {
          schema: { type: 'string' },
          render: (_args, value) => [{ type: 'text', text: String(value) }]
        },
        execute
      });
      tools.register({
        name: 'agent.plan',
        description: 'Record plan',
        sideEffect: 'none',
        executionPin: { capability: 'agent.plan' },
        parameters: { type: 'object', properties: { steps: { type: 'array' } } },
        output: {
          schema: { type: 'object' },
          render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
        },
        execute: async (args) => args
      });
      tools.register({
        name: 'agent.result',
        executionPin: { capability: 'agent.result' },
        description: 'Read original receipt',
        sideEffect: 'none',
        parameters: { type: 'object' },
        output: { schema: { type: 'null' }, render: () => [] },
        execute: async () => null
      });
      bootstrap.registerGovernedRoutes({
        routes: { governed: { name: 'Fixture' } },
        clientFor: () => client,
        resolveInvocation: async (input) => {
          const ownership = await ledger.resolveRunForSession(input.sessionId!);
          return ownership ? invocationFor(ownership, input.callId) : null;
        }
      });
      ledger.seedRun(runId);
      let active = await orchestrator.selectOrCreate(start);
      if (active.path !== 'bridge') throw new Error('expected bridge');
      await orchestrator.deliver(runId, 'input', '检查源文件，保留导出名称，不要发布。');
      await active.run.whenIdle();
      if (mode === 'after-summary' || mode === 'after-receipt' || mode === 'after-summary-intent') {
        expect(crashLog).toBeDefined();
        expect(client.calls).toHaveLength(failedCall);
        expect(ledger.inputState(runId, 'input').processed).toBe(false);
        if (mode === 'after-summary')
          expect(
            reducedContextRecoveryInput(crashLog!, await ledger.loadCorrelations(runId), runId)
          ).not.toBeNull();
        await orchestrator.dispose();
        table.ensure('session').splice(0, Infinity, ...crashLog!);
        orchestrator = new AgentRunOrchestrator({ bootstrap, ledger });
        active = await orchestrator.selectOrCreate({ ...start, resume: true });
        if (active.path !== 'bridge') throw new Error('expected recovered bridge');
        await active.run.whenIdle();
      }
      const recoverable = !['partial-output', 'untyped-error'].includes(mode);
      expect(execute).toHaveBeenCalledOnce();
      expect(client.calls).toHaveLength(recoverable ? failedCall + 1 : failedCall);
      expect(summaryCall).toHaveBeenCalledTimes(recoverable ? 1 : 0);
      if (withPlan) {
        if (notices) {
          const second = client.calls[1]!.transcript;
          expect(JSON.stringify(second)).not.toContain('Current run plan (data)');
          expect(second.at(-1)?.content).toContain('Plan progress reminder');
          expect(client.calls[2]!.transcript.slice(0, second.length)).toEqual(second);
          expect(JSON.stringify(summaryCall.mock.calls)).not.toContain('Plan progress reminder');
        }
        const input = JSON.stringify(client.calls.at(-1)!.transcript);
        expect(input).toContain('所有计划步骤已经完成，可以发布。');
        expect(input).toContain('Current run plan (data)');
        expect(input).toContain('in_progress');
        expect(input).toContain('独立验证');
        expect(input).toContain('{{literal}}');
        expect(input).not.toContain('Plan progress reminder');
      }
      const calls = await ledger.loadCorrelations(runId);
      const rejected = calls.filter(
        (call) => call.kind === 'model' && call.receipt?.outcome === 'failed'
      );
      expect(rejected).toHaveLength(mode === 'repeated-rejection' ? 2 : 1);
      expect(confirmedContextOverflow(rejected[0]!, rejected[0]!.modelInput!.requestDigest)).toBe(
        recoverable
      );
      if (recoverable)
        expect(JSON.stringify(client.calls.at(-1)!.transcript)).toContain('historical-run-summary');
      if (mode === 'live' || mode === 'budget-live' || mode.startsWith('after-')) {
        expect(ledger.inputState(runId, 'input').processed).toBe(true);
        expect(JSON.stringify(client.calls.at(-1)!.transcript)).toContain('不要发布');
        expect(
          calls.filter((call) => call.kind === 'model' && call.receipt?.outcome === 'succeeded')
        ).toHaveLength(failedCall);
      }
    } finally {
      await orchestrator.dispose();
      await bootstrap.close();
    }
  });
});
