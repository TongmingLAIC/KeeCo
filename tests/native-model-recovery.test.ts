import { describe, expect, it, vi } from 'vitest';
import {
  AgentRunOrchestrator,
  HarnessBootstrap,
  registerReferenceComposer
} from '@keeco/execution-plane';
import { createReferenceAssembly, ReferenceMaterialChangedError } from '@keeco/agent-runtime';
import { foldInputProcessing, type SessionOwnershipRecord } from '@keeco/harness';
import { LlmDispatchBlockedError } from '@keeco/harness/runtime/models';
import type { ToolRuntime } from '@keeco/harness/runtime/tools';
import type { SessionEvent } from '@keeco/harness/runtime/session';
import { recoverableNativeInputs } from '../packages/execution-plane/src/harness/native-model-recovery.js';
import {
  FixtureSessionTable,
  MemoryRunLedger,
  ScriptedGovernedClient,
  createMemoryPersistencePlugin,
  fixtureResolver,
  invocationFor,
  until
} from './fixtures/dsh-run-path/helpers.js';

describe('native prepared model continuation', () => {
  it.each([
    'prepared',
    'after-tool',
    'entered',
    'changed-input',
    'unknown-tool',
    'new-input',
    'after-tool-new-input',
    'new-input-reference-update',
    'new-input-no-protocol',
    'new-input-before-begin-crash',
    'new-input-after-begin-crash',
    'reference-update',
    'reference-cleared',
    'reference-race',
    'reference-timeout',
    'reference-not-authorized'
  ] as const)('rebuilds the agent from the durable %s boundary', async (mode) => {
    const hasTool = mode.startsWith('after-tool');
    const hasNewInput = mode.includes('new-input');
    let continuationCrashLog: SessionEvent[] | undefined;
    const table = new FixtureSessionTable();
    const ledger = new MemoryRunLedger({ table });
    if (mode === 'new-input-no-protocol')
      Object.defineProperty(ledger, 'modelInputContinuationProtocol', { value: undefined });
    const client = new ScriptedGovernedClient(ledger.events);
    const bootstrap = new HarnessBootstrap({ role: 'api', ownerId: 'recovery-owner' });
    let orchestrator = new AgentRunOrchestrator({ bootstrap, ledger });
    const start = {
      ownership: {
        tenantId: 'tenant',
        conversationId: 'conversation',
        runId: 'run',
        runtimeSessionId: 'session',
        publicationId: 'publication',
        generationId: 'generation',
        createdAt: new Date().toISOString()
      },
      agentOptions: { provider: 'governed', model: 'model' },
      resume: false
    };
    let crashLog: SessionEvent[] | undefined;
    let oldOwnership: SessionOwnershipRecord | undefined;
    let savedCallId: string | undefined;
    let material = 'original authorized material';
    let raced = false;
    const executeTool = vi.fn(async () => null);
    if (hasTool) {
      const generate = client.generate.bind(client);
      vi.spyOn(client, 'generate').mockImplementationOnce(async (request) => ({
        ...(await generate(request)),
        toolCalls: [{ id: 'confirmed-tool', name: 'recovery_probe', arguments: '{}' }]
      }));
    }
    const begin = ledger.beginDispatch.bind(ledger);
    const beginSpy = vi.spyOn(ledger, 'beginDispatch').mockImplementation(async (input) => {
      if (mode === 'new-input-before-begin-crash' && input.continuedFrom && !continuationCrashLog) {
        continuationCrashLog = structuredClone(table.peek('session')!);
        throw new LlmDispatchBlockedError('fixture: stopped after claiming new input');
      }
      const result = await begin(input);
      if (mode === 'new-input-after-begin-crash' && input.continuedFrom && !continuationCrashLog) {
        continuationCrashLog = structuredClone(table.peek('session')!);
        throw new LlmDispatchBlockedError('fixture: stopped after committing successor');
      }
      if (input.deferModelEntry && !crashLog && (!hasTool || client.calls.length > 0)) {
        crashLog = structuredClone(table.peek('session')!);
        oldOwnership = input.ownership;
        savedCallId = input.callId;
        if (mode === 'entered')
          await ledger.enterModelDispatch({
            ownership: input.ownership,
            callId: input.callId,
            attemptId: input.attemptId,
            requestDigest: input.modelInput!.requestDigest
          });
        throw new LlmDispatchBlockedError('fixture: process stopped at durable dispatch boundary');
      }
      return result;
    });
    try {
      const generation = await bootstrap.mount({
        role: 'api',
        publicationId: 'publication',
        ownerId: 'recovery-owner',
        entries: [{ id: 'persistence', name: 'recovery-persistence' }],
        moduleResolver: fixtureResolver(
          new Map([
            [
              'recovery-persistence',
              createMemoryPersistencePlugin('recovery-persistence', [], table)
            ]
          ])
        )
      });
      generation.internalContext().provide('approval', {
        check: async (execution) =>
          execution.name === 'recovery_probe'
            ? { kind: 'allow' as const }
            : { kind: 'deny' as const, reason: 'outside recovery fixture grant' },
        request: async () => {
          throw new Error('No approval interaction expected');
        }
      });
      (generation.internalContext().get('tools') as ToolRuntime).register({
        name: 'recovery_probe',
        description: 'Record a completed operation',
        sideEffect: 'idempotent',
        parameters: { type: 'object', additionalProperties: false },
        output: { schema: { type: 'null' }, render: () => [] },
        execute: executeTool
      });
      if (mode.includes('reference-'))
        registerReferenceComposer(
          generation.internalContext(),
          {
            assembleReferences: async (request) =>
              createReferenceAssembly(request, [
                { id: 'memory', version: 'v1', content: material }
              ]),
            validateReferences: async (_request, assembly) => {
              if ((assembly.references[0]?.content ?? '') !== material) {
                if (mode === 'reference-timeout') return new Promise<void>(() => {});
                if (mode === 'reference-not-authorized')
                  throw new Error('source authorization revoked');
                if (mode === 'reference-race' && !raced) {
                  raced = true;
                  material = 'newest authorized material';
                }
                throw new ReferenceMaterialChangedError('memory');
              }
            }
          },
          {
            required: true,
            timeoutMs: mode === 'reference-timeout' ? 50 : 5000,
            requestFor: async (_context, signal) => ({ runId: 'run', signal })
          }
        );
      bootstrap.registerGovernedRoutes({
        routes: { governed: { name: 'Fixture' } },
        clientFor: () => client,
        resolveInvocation: async (input) => {
          const ownership = await ledger.resolveRunForSession(input.sessionId!);
          return ownership ? invocationFor(ownership, input.callId) : null;
        }
      });
      ledger.seedRun('run');
      const first = await orchestrator.selectOrCreate(start);
      if (first.path !== 'bridge') throw new Error('expected bridge');
      await orchestrator.deliver('run', 'input', 'Keep the original goal and constraints');
      await until(() => crashLog !== undefined);
      await first.run.whenIdle();
      expect(client.calls).toHaveLength(hasTool ? 1 : 0);
      expect(
        ledger.inputState('run', 'input').processed,
        JSON.stringify(
          first.run.agent.session.snapshotEvents().filter((event) => event.type === 'turn/end')
        )
      ).toBe(false);
      expect(
        foldInputProcessing(first.run.agent.session.snapshotEvents()).unresolved.has('input')
      ).toBe(true);
      if (mode === 'unknown-tool')
        await begin({
          ownership: oldOwnership!,
          callId: 'unsettled-tool',
          attemptId: 'tool-attempt',
          kind: 'tool',
          providerOrTool: 'external-write'
        });
      if (hasNewInput)
        await ledger.recordRunInput({
          runId: 'run',
          inputId: 'later-input',
          content: 'A later request'
        });
      await orchestrator.dispose();
      // Keep exactly the events that were durable at the process-stop point;
      // no graceful teardown facts or in-process recovery flags survive.
      table.ensure('session').splice(0, Infinity, ...crashLog!);
      material = mode === 'reference-cleared' ? '' : 'updated authorized material';
      orchestrator = new AgentRunOrchestrator({ bootstrap, ledger });
      const recoveredStart = {
        ...start,
        resume: true,
        ...(mode === 'changed-input'
          ? { skills: { pinned: [], load: async () => ['Changed instructions'] } }
          : {})
      };
      if (['entered', 'unknown-tool', 'new-input-no-protocol'].includes(mode)) {
        const resumed = await orchestrator.selectOrCreate(recoveredStart);
        if (resumed.path !== 'bridge') throw new Error('expected resumed bridge');
        await resumed.run.whenIdle();
        const calls = await ledger.loadCorrelations('run');
        expect(calls.find((call) => call.callId === savedCallId)?.receipt?.outcome).toBe(
          'cancelled'
        );
        if (mode === 'unknown-tool')
          expect(calls.find((call) => call.callId === 'unsettled-tool')?.receipt?.outcome).toBe(
            'external-unknown'
          );
        expect(JSON.stringify(client.calls[0]!.transcript)).toContain('Keep the original goal');
        expect(ledger.inputState('run', 'input').processed).toBe(true);
        if (hasNewInput) expect(ledger.inputState('run', 'later-input').processed).toBe(true);
        return;
      }
      let second = await orchestrator.selectOrCreate(recoveredStart);
      if (second.path !== 'bridge') throw new Error('expected recovered bridge');
      await second.run.whenIdle();
      if (continuationCrashLog) {
        expect(client.calls).toHaveLength(0);
        expect(ledger.inputState('run', 'input').processed).toBe(false);
        expect(ledger.inputState('run', 'later-input').processed).toBe(false);
        await orchestrator.dispose();
        table.ensure('session').splice(0, Infinity, ...continuationCrashLog);
        orchestrator = new AgentRunOrchestrator({ bootstrap, ledger });
        second = await orchestrator.selectOrCreate(recoveredStart);
        if (second.path !== 'bridge') throw new Error('expected successor recovery');
        await second.run.whenIdle();
      }
      if (mode === 'reference-race') {
        expect(client.calls).toHaveLength(0);
        expect(ledger.inputState('run', 'input').processed).toBe(false);
        expect(
          (await ledger.loadCorrelations('run'))[0]!.modelInput!.entry!.revisions
        ).toBeUndefined();
        await orchestrator.dispose();
        orchestrator = new AgentRunOrchestrator({ bootstrap, ledger });
        second = await orchestrator.selectOrCreate(recoveredStart);
        if (second.path !== 'bridge') throw new Error('expected recovery after another update');
        await second.run.whenIdle();
      }
      const calls = await ledger.loadCorrelations('run');
      const endings = JSON.stringify(
        second.run.agent.session.snapshotEvents().filter((event) => event.type === 'turn/end')
      );
      expect(calls, endings).toHaveLength((hasTool ? 3 : 1) + (hasNewInput ? 1 : 0));
      const originalCall = calls.find((call) => call.callId === savedCallId)!;
      const continued = hasNewInput
        ? calls.find((call) => call.callId === originalCall.modelInput!.entry!.supersededBy)!
        : originalCall;
      expect(continued).toBeDefined();
      const processing = foldInputProcessing(second.run.agent.session.snapshotEvents());
      if (
        mode === 'changed-input' ||
        mode === 'reference-not-authorized' ||
        mode === 'reference-timeout'
      ) {
        expect(client.calls).toHaveLength(0);
        expect(processing.unresolved.has('input')).toBe(true);
        expect(ledger.inputState('run', 'input').processed).toBe(false);
        expect(continued.modelInput!.entry!.attempts).toBe(1);
      } else {
        expect(client.calls, endings).toHaveLength(hasTool ? 2 : 1);
        expect(executeTool).toHaveBeenCalledTimes(hasTool ? 1 : 0);
        expect(ledger.inputState('run', 'input').processed).toBe(true);
        if (hasNewInput) {
          expect(originalCall.dispatchState).toBe('superseded');
          expect(originalCall.receipt).toBeUndefined();
          expect(originalCall.modelInput!.entry!.attempts).toBe(1);
          expect(continued.modelInput!.entry!.continuedFrom).toMatchObject({
            callId: savedCallId,
            inputIds: ['later-input']
          });
          expect(ledger.inputState('run', 'later-input').processed).toBe(true);
          const transcript = JSON.stringify(client.calls.at(-1)!.transcript);
          expect(transcript).toContain('Keep the original goal and constraints');
          expect(transcript).toContain('A later request');
          if (mode === 'new-input-reference-update') {
            expect(transcript).toContain('updated authorized material');
            expect(transcript).not.toContain('original authorized material');
          }
          expect(
            table
              .peek('session')!
              .filter(
                (event) =>
                  event.type === 'user/message' &&
                  event.data.source.kind === 'user' &&
                  event.data.source.inputId === 'later-input'
              )
          ).toHaveLength(1);
          expect(continued.modelInput!.entry!.attempts).toBe(
            mode === 'new-input-after-begin-crash' ? 2 : 1
          );
        } else
          expect(continued.modelInput!.entry).toMatchObject({
            phase: 'entered',
            attempts: 2,
            priorAttempts: [{ writerFence: oldOwnership!.writerFence }]
          });
        expect(continued.writerFence).toBe(second.run.ownership.writerFence);
        expect(continued.receipt!.outcome).toBe('succeeded');
        const originalMessage = table
          .peek('session')!
          .find(
            (event) =>
              event.type === 'user/message' &&
              event.data.source.kind === 'user' &&
              event.data.source.inputId === 'input'
          );
        if (originalMessage?.type !== 'user/message') throw new Error('missing original input');
        expect(
          table
            .peek('session')!
            .filter(
              (event) =>
                event.type === 'surface/claimed' &&
                event.data.messageIds.includes(originalMessage.data.id)
            )
        ).toHaveLength(1);
        if (
          mode === 'reference-update' ||
          mode === 'reference-race' ||
          mode === 'reference-cleared'
        ) {
          expect(continued.modelInput!.entry!.revisions).toHaveLength(1);
          expect(JSON.stringify(continued.modelInput!.entry!.revisions![0]!.input)).toContain(
            'original authorized material'
          );
          expect(JSON.stringify(client.calls[0]!.transcript)).toContain(material);
          expect(JSON.stringify(client.calls[0]!.transcript)).not.toContain(
            'original authorized material'
          );
        }
        expect(
          table
            .peek('session')!
            .filter(
              (event) =>
                event.type === 'user/message' &&
                event.data.source.kind === 'user' &&
                event.data.source.inputId === 'input'
            )
        ).toHaveLength(1);
      }
      expect(
        recoverableNativeInputs(
          second.run.ownership,
          second.run.agent.session.snapshotEvents(),
          await ledger.loadRunInputs('run'),
          calls
        ).size
      ).toBe(
        mode === 'changed-input' ||
          mode === 'reference-not-authorized' ||
          mode === 'reference-timeout'
          ? 1
          : 0
      );
    } finally {
      beginSpy.mockRestore();
      await orchestrator.dispose();
      await bootstrap.close();
    }
  });
});
