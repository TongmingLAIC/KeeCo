import { accountWorld } from './helpers/account-world.js';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Pool } from 'pg';
import { executionReceiptSchema, type ExecutionReceipt } from '@keeco/contracts';

import {
  AgentRunService,
  InMemoryRunStore,
  LocalTrustedTarget,
  PgRunStore,
  builtinTestCapabilities,
  isDriverState,
  receiptAttemptStatus,
  type DispatchClaim,
  type ModelClient,
  type ModelResponse,
  type RunStore,
  type ServiceObservation
} from '@keeco/agent-runtime';
import { runApproval } from './helpers/permission-policy.js';

const SCRIPT_BASE = Date.parse('2026-09-19T00:00:00Z');
const SCOPE = { tenantId: 'tenant-a', workspaceId: 'ws-1' } as const;

interface StoreHandle {
  store: RunStore;
  pool?: Pool;
}

/** Model whose first answer requests one external-unknown tool call. */
class OneExternalActionModel implements ModelClient {
  readonly id = 'one-external-action';
  readonly responses: ModelResponse[] = [];

  async generate(): Promise<ModelResponse> {
    const next: ModelResponse = {
      content: null,
      toolCalls: [
        { id: 'send1', name: 'test.side-effects', arguments: '{"action":"wire-transfer"}' }
      ]
    };
    this.responses.push(next);
    return next;
  }
}

async function makeService(handle: StoreHandle, model: ModelClient) {
  const clockMs = { value: SCRIPT_BASE };
  const observations: ServiceObservation[] = [];
  let idSeq = 0;
  const service = new AgentRunService({
    approvalPolicy: runApproval(handle.store),
    store: handle.store,
    targets: [new LocalTrustedTarget(model, builtinTestCapabilities())],
    authority: 'local-test',
    scope: SCOPE,
    workerId: 'w1',
    leaseTtlMs: 60_000,
    now: () => new Date(clockMs.value),
    makeId: (prefix) => `${prefix}_x${(idSeq++).toString(36).padStart(6, '0')}`,
    onObservation: (observation) => observations.push(observation)
  });
  return {
    service,
    clock: {
      now: () => new Date(clockMs.value),
      advance: (delta: number) => {
        clockMs.value += delta;
      }
    },
    observations
  };
}

/** Manually claims and receipts the first model call so the tool intent exists without executing anything else. */
async function driveToExternalToolCall(
  service: AgentRunService,
  store: RunStore,
  now: () => Date
): Promise<{ runId: string; toolClaim: DispatchClaim }> {
  const submitted = await service.submit(
    {
      idempotencyKey: 'extunk-0001',
      prompt: 'send the wire',
      tools: ['test.side-effects'],
      approvalMode: 'full_access'
    },
    { principal: null }
  );
  if (submitted.outcome !== 'created') throw new Error(`submit: ${submitted.outcome}`);
  const modelClaim = await store.claimDispatch({ workerId: 'w1', leaseTtlMs: 60_000, now: now() });
  if (!modelClaim) throw new Error('model claim missing');
  const modelReceipt: ExecutionReceipt = {
    attemptId: modelClaim.attempt.id,
    leaseGeneration: modelClaim.attempt.generation,
    outcome: 'succeeded',
    output: {
      content: null,
      toolCalls: [
        { id: 'send1', name: 'test.side-effects', arguments: '{"action":"wire-transfer"}' }
      ]
    }
  };
  await service.submitReceipt(modelClaim.attempt.id, modelReceipt);
  const toolClaim = await store.claimDispatch({ workerId: 'w1', leaseTtlMs: 60_000, now: now() });
  if (!toolClaim || toolClaim.call.kind !== 'tool') throw new Error('tool claim missing');
  return { runId: submitted.run.id, toolClaim };
}

/**
 * E01 R — external-unknown receipts: honest settlement without fabricated
 * failure, no re-dispatch, late receipts archived as facts.
 */
function externalUnknownContract(
  name: string,
  make: () => Promise<StoreHandle>,
  cleanup?: () => Promise<void>
) {
  describe(`${name} external-unknown receipt contract`, () => {
    beforeEach(async () => {
      await cleanup?.();
    });

    it('settles an external-unknown receipt as UNKNOWN and fails the run instead of retrying', async () => {
      const handle = await make();
      const model = new OneExternalActionModel();
      const { service, clock } = await makeService(handle, model);
      const { runId, toolClaim } = await driveToExternalToolCall(service, handle.store, clock.now);

      // The executor lost the connection after dispatching the send: it has
      // NO terminal evidence for the external effect.
      await service.submitReceipt(toolClaim.attempt.id, {
        attemptId: toolClaim.attempt.id,
        leaseGeneration: toolClaim.attempt.generation,
        outcome: 'external-unknown',
        error: {
          code: 'connection_lost_after_send',
          message: 'Send dispatched; connection lost before any response'
        }
      });

      const run = await handle.store.getRun(runId);
      expect(run?.status).toBe('failed');
      expect(run?.failure?.code).toBe('unknown_side_effect');
      const calls = await handle.store.listCalls(runId);
      const toolCall = calls.find((call) => call.kind === 'tool');
      expect(toolCall?.status).toBe('unknown'); // never a fabricated 'failed'
      expect(toolCall?.error?.code).toBe('connection_lost_after_send');
      // The round never folded: the driver stays in the tools phase with the
      // pending send, so no follow-up model call intent can exist — the model
      // was never offered a "tool failed, please retry" prompt.
      const state = run && isDriverState(run.driverState) ? run.driverState : null;
      expect(state?.phase).toBe('tools');
      expect(state?.pendingTools.map((tool) => tool.toolCallId)).toEqual(['send1']);
      expect(calls.filter((call) => call.kind === 'model')).toHaveLength(1);
      // Both receipts in this scenario are hand-delivered, so the model ran
      // zero times — and the unknown effect never created work for it either.
      expect(model.responses).toHaveLength(0);
    });

    it('never re-dispatches an unknown call (no double send)', async () => {
      const handle = await make();
      const model = new OneExternalActionModel();
      const { service, clock } = await makeService(handle, model);
      const { runId, toolClaim } = await driveToExternalToolCall(service, handle.store, clock.now);
      await service.submitReceipt(toolClaim.attempt.id, {
        attemptId: toolClaim.attempt.id,
        leaseGeneration: toolClaim.attempt.generation,
        outcome: 'external-unknown',
        error: { code: 'no_terminal_evidence', message: 'Effect state unobservable' }
      });

      // Nothing is claimable anymore: the outbox entry was consumed and the
      // call is terminal-unknown, so a second send cannot even be attempted.
      const reclaimed = await handle.store.claimDispatch({
        workerId: 'w2',
        leaseTtlMs: 60_000,
        now: clock.now()
      });
      expect(reclaimed).toBeNull();
      // Lease expiry finds nothing in flight: the attempt already settled as
      // external-unknown, and recovery never queues an unknown effect again.
      const recovered = await handle.store.recoverExpired({
        now: new Date(clock.now().getTime() + 120_000),
        limit: 10
      });
      expect(recovered).toEqual([]);
      const calls = await handle.store.listCalls(runId);
      expect(calls.find((call) => call.kind === 'tool')?.attemptCount).toBe(1);
      const run = await handle.store.getRun(runId);
      expect(run?.status).toBe('failed'); // unchanged by recovery
    });

    it('treats identical redelivery as a duplicate and archives a differing late receipt as fact', async () => {
      const handle = await make();
      const model = new OneExternalActionModel();
      const { service, clock } = await makeService(handle, model);
      const { runId, toolClaim } = await driveToExternalToolCall(service, handle.store, clock.now);
      const unknownReceipt: ExecutionReceipt = {
        attemptId: toolClaim.attempt.id,
        leaseGeneration: toolClaim.attempt.generation,
        outcome: 'external-unknown',
        error: { code: 'no_terminal_evidence', message: 'Effect state unobservable' }
      };
      await service.submitReceipt(toolClaim.attempt.id, unknownReceipt);

      // Identical redelivery: a duplicate — no second event, no state touch.
      await service.submitReceipt(toolClaim.attempt.id, unknownReceipt);
      let events = (await handle.store.listEvents(runId, 0, 100)).events;
      expect(events.filter((event) => event.type === 'call.settled')).toHaveLength(2); // model + tool, once each
      expect(events.filter((event) => event.type === 'attempt.late_receipt_archived')).toHaveLength(
        0
      );

      // The provider later reports the REAL terminal outcome (it actually
      // failed). Receive ≠ advance: the fact is archived with an event, the
      // settled state (call unknown, run failed) never moves.
      await service.submitReceipt(toolClaim.attempt.id, {
        attemptId: toolClaim.attempt.id,
        leaseGeneration: toolClaim.attempt.generation,
        outcome: 'failed',
        error: { code: 'provider_reported_failure', message: 'The send did not complete' }
      });
      events = (await handle.store.listEvents(runId, 0, 100)).events;
      const late = events.find((event) => event.type === 'attempt.late_receipt_archived');
      expect(late?.payload).toMatchObject({
        attemptId: toolClaim.attempt.id,
        settledOutcome: 'external-unknown',
        lateOutcome: 'failed'
      });
      const run = await handle.store.getRun(runId);
      expect(run?.status).toBe('failed');
      expect(run?.failure?.code).toBe('unknown_side_effect');
      const calls = await handle.store.listCalls(runId);
      expect(calls.find((call) => call.kind === 'tool')?.status).toBe('unknown');
    });

    it('archives late receipts on attempts settled by a rewind-voided branch (F2/F3 preserved)', async () => {
      const handle = await make();
      const model = new OneExternalActionModel();
      const { service, clock } = await makeService(handle, model);
      const { runId, toolClaim } = await driveToExternalToolCall(service, handle.store, clock.now);

      // Rewind voids the open tool call; the in-flight attempt stays open.
      const checkpoints = await handle.store.listCheckpoints(runId);
      const rewound = await service.rewind(runId, checkpoints[0]!.id);
      expect(rewound.outcome).toBe('rewound');
      const voidedCall = (await handle.store.listCalls(runId)).find(
        (call) => call.id === toolClaim.call.id
      );
      expect(voidedCall?.status).toBe('canceled');

      // First late receipt from the voided branch: the attempt settles (it was
      // still in flight) and the receipt is archived as stale-generation.
      await service.submitReceipt(toolClaim.attempt.id, {
        attemptId: toolClaim.attempt.id,
        leaseGeneration: toolClaim.attempt.generation,
        outcome: 'external-unknown',
        error: { code: 'no_terminal_evidence', message: 'Effect state unobservable' }
      });
      let events = (await handle.store.listEvents(runId, 0, 100)).events;
      expect(
        events.some(
          (event) =>
            event.type === 'attempt.receipt-archived' &&
            event.payload['outcome'] === 'external-unknown'
        )
      ).toBe(true);

      // A further differing receipt for the now-settled attempt: archived as
      // attempt-settled fact (receive/advance separation), never a duplicate
      // and never an advance.
      await service.submitReceipt(toolClaim.attempt.id, {
        attemptId: toolClaim.attempt.id,
        leaseGeneration: toolClaim.attempt.generation,
        outcome: 'succeeded',
        output: { performed: 'wire-transfer' }
      });
      events = (await handle.store.listEvents(runId, 0, 100)).events;
      expect(events.some((event) => event.type === 'attempt.late_receipt_archived')).toBe(true);
      const stillVoided = (await handle.store.listCalls(runId)).find(
        (call) => call.id === toolClaim.call.id
      );
      expect(stillVoided?.status).toBe('canceled'); // the late success never resurrects it
    });

    it('keeps the recovery-path unknown classification intact (expired lease, external effect)', async () => {
      const handle = await make();
      const model = new OneExternalActionModel();
      const { service, clock } = await makeService(handle, model);
      const { runId, toolClaim } = await driveToExternalToolCall(service, handle.store, clock.now);

      // The worker died with the send in flight; the lease expires. An
      // external-unknown effect is NEVER blindly re-queued — the run fails
      // unknown_side_effect and the call settles unknown.
      clock.advance(120_000);
      const actions = await handle.store.recoverExpired({ now: clock.now(), limit: 10 });
      expect(actions).toContainEqual({
        action: 'run-failed',
        runId,
        code: 'unknown_side_effect',
        message: expect.stringContaining(toolClaim.call.id)
      });
      const run = await handle.store.getRun(runId);
      expect(run?.status).toBe('failed');
      expect(run?.failure?.code).toBe('unknown_side_effect');
      const calls = await handle.store.listCalls(runId);
      expect(calls.find((call) => call.kind === 'tool')?.status).toBe('unknown');
      expect(
        await handle.store.claimDispatch({ workerId: 'w2', leaseTtlMs: 60_000, now: clock.now() })
      ).toBeNull();
    });
  });
}

describe('external-unknown contract mapping', () => {
  it('accepts the outcome on the wire schema and maps the attempt status', () => {
    const receipt = executionReceiptSchema.parse({
      attemptId: 'att_0123456789abcdef01234567',
      leaseGeneration: 1,
      outcome: 'external-unknown',
      error: { code: 'connection_lost', message: 'no terminal evidence' }
    });
    expect(receipt.outcome).toBe('external-unknown');
    expect(receiptAttemptStatus('external-unknown')).toBe('external-unknown');
  });
});

externalUnknownContract('in-memory', async () => ({ store: new InMemoryRunStore() }));

const databaseConfig = resolve('.local/test-database.yaml');
const databaseCleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of databaseCleanup.splice(0).reverse()) await close();
});
if (existsSync(databaseConfig)) {
  externalUnknownContract('PostgreSQL', async () => {
    const world = await accountWorld(databaseCleanup, 'external_receipts');
    return { store: new PgRunStore(world.pool), pool: world.pool };
  });
}
