import { describe, expect, it } from 'vitest';
import { newEntityId } from '@keeco/ids';
import type { BrowserPageTab, Observation, ResourceBinding } from '@keeco/interaction-contracts';
import {
  InMemoryInteractionStore,
  InteractionAuthority,
  LeaseManager,
  type DownloadOutcome,
  type TrustedExecutionEnvelope,
  type WaitResult
} from '@keeco/interaction-runtime';
import { BrowserUseService, type RunContext } from '@keeco/browser-use';
import { DeterministicProvider } from './helpers/deterministic.js';
import { FAKE_AUTHORITY_ACCOUNT, FakeAuthoritySource } from './helpers/browser-site.js';

/**
 * Browser connection-loss recovery — the mechanism behind the product
 * symptom "当前标签页的连接已失效 / 操作重试已停止": the run lease acquired at
 * browser.open has a TTL, nothing renewed it during a multi-tool-call run,
 * and once it expired every later tool call hit "no active lease" until the
 * user manually reconnected. The service now maintains the lease itself:
 * every run-side use extends it (heartbeat), and a dead lease on a still-
 * alive resource is re-acquired for the SAME run (self-heal) — never across
 * a control transfer that did not end in a clean handback.
 */

/** Deterministic ledger provider plus a schema-valid observe stub, so the
 * service's open → observe path completes without a real browser. */
class ObserveableDeterministicProvider extends DeterministicProvider {
  noteBinding(): void {
    /* No node-side binding state to track in the ledger stub. */
  }

  /* Driver-level members BrowserUseService requires that the base Provider
   * stub does not carry; none are exercised by these lease scenarios. */
  registeredAttachRefs(): string[] {
    return [];
  }

  sessionCount(): number {
    return 0;
  }

  wait(
    _binding: ResourceBinding,
    _request: unknown,
    _envelope: TrustedExecutionEnvelope,
    _signal: AbortSignal
  ): Promise<WaitResult> {
    return Promise.resolve({ condition: 'network_quiet', outcome: 'timeout' });
  }

  tabs(_binding: ResourceBinding): Promise<BrowserPageTab[]> {
    return Promise.resolve([]);
  }

  read(
    _binding: ResourceBinding,
    _envelope: TrustedExecutionEnvelope,
    _budgetChars?: number
  ): Promise<{ text: string; truncated: boolean; revision: number }> {
    return Promise.resolve({ text: '', truncated: false, revision: 1 });
  }

  collectDeliveries(
    _binding: ResourceBinding,
    _envelope: TrustedExecutionEnvelope
  ): Promise<DownloadOutcome[]> {
    return Promise.resolve([]);
  }

  uploadFromAttachment(
    _binding: ResourceBinding,
    _envelope: TrustedExecutionEnvelope,
    _input: { attachmentId: string; targetRef: string; observationRevision: number }
  ): Promise<void | import('@keeco/interaction-contracts').InteractionError> {
    return Promise.resolve(undefined);
  }

  diagnostics(_binding: ResourceBinding): Promise<{ console: unknown[]; network: unknown[] }> {
    return Promise.resolve({ console: [], network: [] });
  }

  surfaceRevision(_resourceId: string): number | null {
    return 1;
  }

  navigate(_binding: ResourceBinding, _url: string): Promise<{ url: string; revision: number }> {
    return Promise.resolve({ url: 'https://lease-recovery.test/', revision: 1 });
  }

  observe(
    _binding: ResourceBinding,
    _request: unknown,
    envelope: TrustedExecutionEnvelope,
    _signal: AbortSignal
  ): Promise<Observation> {
    const observation: Observation = {
      observationId: newEntityId(),
      resourceId: envelope.binding.resourceId,
      activationId: envelope.binding.activationId,
      generation: Number(envelope.binding.generation),
      capturedAt: new Date().toISOString(),
      revision: 1,
      targetRef: 'dom:root',
      parts: [
        {
          mode: 'dom',
          frameRef: 'frame:main',
          nodes: [{ ref: 'dom:root', role: 'generic', actionable: false }],
          truncated: false
        }
      ],
      truncated: false
    };
    return Promise.resolve(observation);
  }
}

const LEASE_TTL_MS = 250;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe('browser lease lifecycle maintenance', () => {
  function setup() {
    const store = new InMemoryInteractionStore();
    const provider = new ObserveableDeterministicProvider();
    const leases = new LeaseManager({ store });
    const service = new BrowserUseService({
      store,
      provider,
      authority: new InteractionAuthority({ source: new FakeAuthoritySource() }),
      node: { nodeId: newEntityId(), authorityDomain: 'lease-recovery-test' },
      leaseTtlMs: LEASE_TTL_MS
    });
    return { store, provider, leases, service };
  }

  function runContext(runId = newEntityId()): RunContext {
    return {
      runId,
      subjectId: FAKE_AUTHORITY_ACCOUNT,
      policyRevision: 'policy-lease-recovery',
      grantRef: 'grant-lease-recovery'
    };
  }

  async function openResource(service: BrowserUseService, context: RunContext) {
    const opened = await service.open({
      scope: { tenantId: newEntityId(), workspaceId: newEntityId() },
      context,
      url: 'https://lease-recovery.test/'
    });
    if (!opened.opened) throw new Error(opened.error.message);
    return opened;
  }

  function actCall(service: BrowserUseService, context: RunContext, resourceId: string) {
    return service.act({
      context,
      resourceId,
      invocationId: newEntityId(),
      action: {
        kind: 'activate',
        target: { observationId: newEntityId(), targetRef: 'dom:root', revision: 1 }
      }
    });
  }

  it('heartbeat: every run-side use extends the lease, so continuous work never ages out mid-task', async () => {
    const { store, service } = await setup();
    const context = runContext();
    const opened = await openResource(service, context);
    const leaseBefore = (await store.listActiveLeases()).find(
      (lease) => lease.resourceId === opened.resourceId
    );
    if (!leaseBefore) throw new Error('open did not grant a lease');

    await sleep(100);
    const acted = await actCall(service, context, opened.resourceId);
    expect('error' in acted).toBe(false);
    const leaseAfter = (await store.listActiveLeases()).find(
      (lease) => lease.resourceId === opened.resourceId
    );
    if (!leaseAfter) throw new Error('lease vanished');
    // Same lease row, deadline pushed past where the original TTL put it.
    expect(leaseAfter.id).toBe(leaseBefore.id);
    expect(Date.parse(leaseAfter.deadlineAt)).toBeGreaterThan(Date.parse(leaseBefore.deadlineAt));

    // Well past the ORIGINAL deadline, but within the renewed one.
    await sleep(LEASE_TTL_MS);
    const actedLater = await actCall(service, context, opened.resourceId);
    expect('error' in actedLater).toBe(false);
  }, 15_000);

  it('self-heal: an expired lease on a live resource is re-acquired for the same run, not refused', async () => {
    const { store, service } = await setup();
    const context = runContext();
    const opened = await openResource(service, context);
    const deadLease = (await store.listActiveLeases()).find(
      (lease) => lease.resourceId === opened.resourceId
    );
    if (!deadLease) throw new Error('open did not grant a lease');

    // The lease ages out with no tool call in between (recovery sweep has not
    // run yet — the row still reads active but its deadline is past).
    await sleep(LEASE_TTL_MS + 100);
    const acted = await actCall(service, context, opened.resourceId);
    expect('error' in acted).toBe(false);
    const revived = (await store.listActiveLeases()).find(
      (lease) => lease.resourceId === opened.resourceId
    );
    if (!revived) throw new Error('no lease after recovery');
    expect(revived.id).not.toBe(deadLease.id);
    expect(Date.parse(revived.deadlineAt)).toBeGreaterThan(Date.now());
    // The dead row was expired honestly (fence discipline), not overwritten.
    expect((await store.getLease(deadLease.id))?.status).toBe('expired');
  }, 15_000);

  it('self-heal: a lease the recovery sweep already expired is re-acquired the same way', async () => {
    const { store, service } = await setup();
    const context = runContext();
    const opened = await openResource(service, context);
    const sweepLease = (await store.listActiveLeases()).find(
      (lease) => lease.resourceId === opened.resourceId
    );
    if (!sweepLease) throw new Error('open did not grant a lease');
    await sleep(LEASE_TTL_MS + 100);
    // Simulate the periodic RecoveryService.scan expiring the dead lease.
    expect((await store.getLease(sweepLease.id))?.status).toBe('active');
    await store.expireLease({ leaseId: sweepLease.id, now: new Date() });
    expect((await store.getLease(sweepLease.id))?.status).toBe('expired');

    const acted = await actCall(service, context, opened.resourceId);
    expect('error' in acted).toBe(false);
  }, 15_000);

  it('self-heal after a clean handback: the run resumes when the human gives control back', async () => {
    const { store, leases, service } = await setup();
    const context = runContext();
    const opened = await openResource(service, context);

    const takeover = await leases.takeover({
      resourceId: opened.resourceId,
      subjectId: FAKE_AUTHORITY_ACCOUNT,
      ttlMs: LEASE_TTL_MS
    });
    expect(takeover.status).toBe('granted');

    // Handback: the controller lease is revoked with the handback reason —
    // exactly what the ClientPort resume path does.
    const controllerLease = (await store.listActiveLeases()).find(
      (lease) => lease.resourceId === opened.resourceId
    );
    if (!controllerLease) throw new Error('no controller lease');
    const revoked = await leases.revoke({
      leaseId: controllerLease.id,
      reason: 'handback',
      onlyIfActive: true
    });
    expect(revoked?.revokedReason).toBe('handback');

    const acted = await actCall(service, context, opened.resourceId);
    expect('error' in acted).toBe(false);
  }, 15_000);

  it('no auto-snatch: an active controller lease still refuses agent input (A07 unchanged)', async () => {
    const { leases, service } = await setup();
    const context = runContext();
    const opened = await openResource(service, context);
    const takeover = await leases.takeover({
      resourceId: opened.resourceId,
      subjectId: FAKE_AUTHORITY_ACCOUNT,
      ttlMs: 60_000
    });
    expect(takeover.status).toBe('granted');

    const acted = await actCall(service, context, opened.resourceId);
    expect('error' in acted && acted.error.recovery).toBe('wait_for_browser_handback');
  }, 15_000);

  it('no auto-snatch: an abandoned (expired, no handback) controller lease is never revived by the agent', async () => {
    const { leases, service } = await setup();
    const context = runContext();
    const opened = await openResource(service, context);
    const takeover = await leases.takeover({
      resourceId: opened.resourceId,
      subjectId: FAKE_AUTHORITY_ACCOUNT,
      ttlMs: LEASE_TTL_MS
    });
    expect(takeover.status).toBe('granted');
    await sleep(LEASE_TTL_MS + 100);

    const acted = await actCall(service, context, opened.resourceId);
    expect('error' in acted && acted.error.recovery).toBe('restore_browser_connection');
  }, 15_000);

  it('no cross-run heal: a different run cannot revive the previous run’s dead lease', async () => {
    const { store, service } = await setup();
    const first = runContext();
    const opened = await openResource(service, first);
    await sleep(LEASE_TTL_MS + 100);

    const other = runContext();
    const acted = await actCall(service, other, opened.resourceId);
    expect('error' in acted && acted.error.recovery).toBe('restore_browser_connection');
    // Nobody revived a lease for the other run: the only row left is the
    // first run's dead one (not yet swept), with no fresh grant beside it.
    const rows = (await store.listResourceLeases(opened.resourceId)).filter(
      (lease) => lease.status === 'active' && Date.parse(lease.deadlineAt) > Date.now()
    );
    expect(rows).toHaveLength(0);
  }, 15_000);

  it('a closed resource never self-heals — the refusal stays honest', async () => {
    const { service } = await setup();
    const context = runContext();
    const opened = await openResource(service, context);
    const stop = await service.stop({ resourceId: opened.resourceId, reason: 'user_stop' });
    if ('error' in stop) throw new Error(stop.error.message);

    const acted = await actCall(service, context, opened.resourceId);
    expect('error' in acted).toBe(true);
    if ('error' in acted) expect(acted.error.recovery).not.toBe('retry');
  }, 15_000);
});
