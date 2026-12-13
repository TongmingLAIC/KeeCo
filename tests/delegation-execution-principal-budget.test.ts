/**
 * EC-06b: the target-side delegation execution port with a subject source
 * and a quota ledger wired. What this suite pins:
 *
 * - the personal binding stays byte-identical when no subject source is
 *   configured (submit carries principal:null, the original service default);
 * - a cloud order executes under the RESOLVED principal (the run service is
 *   called with the exact `{ principal, includeConnectionTools:false }`, so tenant/workspace and the idempotency
 *   identity come from the proven subject, never the host default);
 * - an unprovable subject is a DURABLE authority refusal, and a subject
 *   authority that cannot answer is TRANSIENT (`unavailable`) — the two never
 *   collapse, and neither fabricates a run;
 * - a subject from another tenant never executes this order;
 * - R24: a referenced order is verified against the quota ledger BEFORE the
 *   run is submitted — `unprepared` refuses durably, an unreadable ledger is
 *   `unavailable`, and an unreferenced order is not probed at all;
 * - the shared binding's outcome mapping is untouched (conflict /
 *   missing_service / other refusals).
 *
 */
import { describe, expect, it } from 'vitest';
import type { ExecutionPrincipal } from '@keeco/agent-runtime';
import {
  createAgentRunDelegationExecution,
  type DelegationBudgetLedgerPort,
  type RemoteDelegationExecutionPort
} from '@keeco/session';

const TENANT = 'tenant-a';
const ORDER_KEY = 'delegation:d-remote';

const principal = (overrides: Partial<ExecutionPrincipal> = {}): ExecutionPrincipal => ({
  tenantId: TENANT,
  workspaceId: 'ws-1',
  subject: { kind: 'user', id: 'u-owner' },
  source: 'http-session',
  delegatedBy: null,
  ...overrides
});

type Order = Parameters<RemoteDelegationExecutionPort['submit']>[0];

const order = (overrides: Partial<Order> = {}): Order => ({
  orderKey: ORDER_KEY,
  tenantId: TENANT,
  taskPrompt: 'summarize the edge report',
  resultSchema: { type: 'string' },
  context: {},
  authorityCeiling: { tenantId: TENANT, workspaceId: 'ws-1' },
  hardDeadline: 1_800_000_000_000,
  receivedAt: 1_799_999_000_000,
  budgetReference: null,
  materials: null,
  materialsDigest: null,
  sessionRef: 'sess-remote',
  delegationRef: 'd-remote',
  ...overrides
});

interface SubmitCall {
  input: { idempotencyKey: string; prompt: string; budget?: { runDeadlineMs?: number } };
  context: unknown;
}

function scriptedService(outcome: unknown) {
  const calls: SubmitCall[] = [];
  return {
    calls,
    service: {
      async submit(input: SubmitCall['input'], context?: unknown) {
        calls.push({ input, context });
        return outcome as never;
      }
    } as never
  };
}

const store = {
  async getRun() {
    return null;
  },
  async cancelRun() {
    return { outcome: 'rejected' as const, reason: 'run-missing' as const };
  }
} as never;

function scriptedBudget(answer: () => Promise<'funded' | 'unprepared'>) {
  const lookups: Array<{ id: string }> = [];
  const budget: DelegationBudgetLedgerPort = {
    async reserve() {
      return true;
    },
    async settle() {},
    async confirmEnded() {},
    async pending() {
      return [];
    },
    async findPending(id: string) {
      lookups.push({ id });
      const verdict = await answer();
      return verdict === 'funded'
        ? { id, tenantId: TENANT, bucket: 'delegation', amount: 100, requestId: null }
        : null;
    }
  };
  return { budget, lookups };
}

describe('EC-06b delegation execution with subject and quota ledger', () => {
  it('keeps the personal binding principal-free when no subject source is wired', async () => {
    const scripted = scriptedService({ outcome: 'created', run: { id: 'run-local' } });
    const port = createAgentRunDelegationExecution({
      service: scripted.service,
      store
    });
    const result = await port.submit(order());
    expect(result).toEqual({ outcome: 'submitted', runId: 'run-local' });
    expect(scripted.calls).toHaveLength(1);
    // Explicit null preserves the original host scope; the delegated ceiling stays exact.
    expect(scripted.calls[0]!.context).toEqual({ principal: null, includeConnectionTools: false });
    expect(scripted.calls[0]!.input.idempotencyKey).toBe(ORDER_KEY);
  });

  it('submits a cloud order under the resolved principal', async () => {
    const scripted = scriptedService({ outcome: 'created', run: { id: 'run-cloud' } });
    const resolved = principal();
    const seen: string[] = [];
    const { budget } = scriptedBudget(async () => 'funded');
    const port = createAgentRunDelegationExecution({
      service: scripted.service,
      store,
      principalFor: async (orderFacts) => {
        seen.push(`${orderFacts.tenantId}:${orderFacts.orderKey}`);
        return resolved;
      },
      budget
    });
    const result = await port.submit(order());
    expect(result).toEqual({ outcome: 'submitted', runId: 'run-cloud' });
    expect(seen).toEqual([`${TENANT}:${ORDER_KEY}`]);
    expect(scripted.calls[0]!.context).toEqual({
      principal: resolved,
      includeConnectionTools: false
    });
    // The deadline budget stays anchored to the durable order, never now():
    // hardDeadline − receivedAt, exactly (the 1s floor is a schema guard).
    expect(scripted.calls[0]!.input.budget?.runDeadlineMs).toBe(1_000_000);
  });

  it('refuses durably when no subject exists — never a fabricated run', async () => {
    const scripted = scriptedService({ outcome: 'created', run: { id: 'never' } });
    const { budget, lookups } = scriptedBudget(async () => 'funded');
    const port = createAgentRunDelegationExecution({
      service: scripted.service,
      store,
      principalFor: async () => null,
      budget
    });
    const result = await port.submit(order());
    expect(result).toEqual({ outcome: 'refused', reason: 'authority_ceiling' });
    expect(scripted.calls).toEqual([]);
    // No ledger write was attempted, so no budget lookup either.
    expect(lookups).toEqual([]);
  });

  it('reports a subject authority that cannot answer as transient', async () => {
    const scripted = scriptedService({ outcome: 'created', run: { id: 'never' } });
    const { budget } = scriptedBudget(async () => 'funded');
    const port = createAgentRunDelegationExecution({
      service: scripted.service,
      store,
      principalFor: async () => {
        throw new Error('identity directory unreachable');
      },
      budget
    });
    const result = await port.submit(order());
    expect(result).toEqual({ outcome: 'unavailable' });
    expect(scripted.calls).toEqual([]);
  });

  it('never executes a tenant order under another tenant subject', async () => {
    const scripted = scriptedService({ outcome: 'created', run: { id: 'never' } });
    const { budget } = scriptedBudget(async () => 'funded');
    const port = createAgentRunDelegationExecution({
      service: scripted.service,
      store,
      principalFor: async () => principal({ tenantId: 'tenant-b' }),
      budget
    });
    const result = await port.submit(order());
    expect(result).toEqual({ outcome: 'refused', reason: 'authority_ceiling' });
    expect(scripted.calls).toEqual([]);
  });

  it('verifies a referenced order against the quota ledger before submitting', async () => {
    const funded = scriptedService({ outcome: 'created', run: { id: 'run-funded' } });
    const fundedBudget = scriptedBudget(async () => 'funded');
    const fundedPort = createAgentRunDelegationExecution({
      service: funded.service,
      store,
      principalFor: async () => principal(),
      budget: fundedBudget.budget
    });
    expect(
      await fundedPort.submit(order({ budgetReference: 'delrs:tenant-a:delegation%3Ad-remote' }))
    ).toEqual({ outcome: 'submitted', runId: 'run-funded' });
    expect(fundedBudget.lookups).toEqual([{ id: 'delrs:tenant-a:delegation%3Ad-remote' }]);

    const unprepared = scriptedService({ outcome: 'created', run: { id: 'never' } });
    const unpreparedPort = createAgentRunDelegationExecution({
      service: unprepared.service,
      store,
      principalFor: async () => principal(),
      budget: scriptedBudget(async () => 'unprepared').budget
    });
    expect(
      await unpreparedPort.submit(order({ budgetReference: 'delrs:tenant-a:unfunded' }))
    ).toEqual({ outcome: 'refused', reason: 'budget_unprepared' });
    expect(unprepared.calls).toEqual([]);
  });

  it('reports an unreadable ledger as transient, never as a durable verdict', async () => {
    const scripted = scriptedService({ outcome: 'created', run: { id: 'never' } });
    const port = createAgentRunDelegationExecution({
      service: scripted.service,
      store,
      principalFor: async () => principal(),
      budget: scriptedBudget(async () => {
        throw new Error('quota ledger unavailable');
      }).budget
    });
    const result = await port.submit(order({ budgetReference: 'delrs:tenant-a:any' }));
    expect(result).toEqual({ outcome: 'unavailable' });
    expect(scripted.calls).toEqual([]);
  });

  it('does not probe the ledger for an unreferenced order', async () => {
    const scripted = scriptedService({ outcome: 'created', run: { id: 'run-noref' } });
    const { budget, lookups } = scriptedBudget(async () => 'unprepared');
    const port = createAgentRunDelegationExecution({
      service: scripted.service,
      store,
      principalFor: async () => principal(),
      budget
    });
    expect(await port.submit(order())).toEqual({ outcome: 'submitted', runId: 'run-noref' });
    expect(lookups).toEqual([]);
  });

  it('keeps the binding outcome mapping intact', async () => {
    const { budget } = scriptedBudget(async () => 'funded');
    const build = (outcome: unknown) => {
      const scripted = scriptedService(outcome);
      return createAgentRunDelegationExecution({
        service: scripted.service,
        store,
        principalFor: async () => principal(),
        budget
      });
    };
    expect(await build({ outcome: 'conflict', run: { id: 'run-x' } }).submit(order())).toEqual({
      outcome: 'refused',
      reason: 'order_conflict'
    });
    expect(
      await build({ outcome: 'refused', reason: 'missing_service', message: 'not ready' }).submit(
        order()
      )
    ).toEqual({ outcome: 'unavailable' });
    expect(
      await build({ outcome: 'refused', reason: 'model_unavailable', message: 'no model' }).submit(
        order()
      )
    ).toEqual({ outcome: 'refused', reason: 'authority_ceiling' });
  });
});
