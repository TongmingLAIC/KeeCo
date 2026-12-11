import { describe, expect, it } from 'vitest';
import {
  InMemoryInteractionStore,
  LeaseManager,
  ResourceManager
} from '@keeco/interaction-runtime';
import { DeterministicProvider } from './helpers/deterministic.js';
import { desktopSurfaceKey, makeSpec, testScope } from './helpers/fixtures.js';

/**
 * WP03 steps 2–3 — leases, fences and surface exclusivity:
 * one writable lease per activation; desktop-class surfaces exclusive across
 * resources; revoke/pause/transfer semantics; node-side fence rejection of
 * stale control epochs.
 */
describe('WP03 leases and surface exclusivity', () => {
  const RUN_A = { kind: 'run' as const, runId: '0192f6a1-2b3c-7d4e-8a2c-4d5e6f7a8192' };
  const RUN_B = { kind: 'run' as const, runId: '0192f6a1-2b3c-7d4e-ab3d-5e6f7a81923a' };

  async function setup() {
    const store = new InMemoryInteractionStore();
    const provider = new DeterministicProvider();
    const resources = new ResourceManager({ store, provider });
    const leases = new LeaseManager({ store });
    return { store, provider, resources, leases };
  }

  async function readyResource(
    resources: ResourceManager,
    exclusivityKey: string | null,
    nodeId = '0192f6a1-2b3c-7d4e-8a2c-4d5e6f7a8192'
  ) {
    const provisioned = await resources.provision({
      scope: testScope(),
      ownerSubjectId: nodeId,
      spec: makeSpec({ nodeId }),
      exclusivityKey
    });
    if (provisioned.status !== 'ready') throw new Error('provision failed');
    return provisioned;
  }

  it('grants one writable lease per activation and refuses a second (A05)', async () => {
    const { leases, resources } = await setup();
    const { resource } = await readyResource(resources, null);
    const first = await leases.acquire({ resourceId: resource.id, holder: RUN_A, ttlMs: 60_000 });
    if ('refused' in first) throw new Error(first.refused);
    expect(first.status).toBe('active');
    const second = await leases.acquire({ resourceId: resource.id, holder: RUN_B, ttlMs: 60_000 });
    expect(second).toEqual({ refused: 'lease-active' });
  });

  it('exclusive desktop surface: computer-use and headed browser cannot both hold it (A05)', async () => {
    const { leases, resources } = await setup();
    const nodeId = '0192f6a1-2b3c-7d4e-8a2c-4d5e6f7a8192';
    const surface = desktopSurfaceKey(nodeId);
    const computer = await readyResource(resources, surface, nodeId);
    const headedBrowser = await readyResource(resources, surface, nodeId);
    const first = await leases.acquire({
      resourceId: computer.resource.id,
      holder: RUN_A,
      ttlMs: 60_000
    });
    if ('refused' in first) throw new Error(first.refused);
    const second = await leases.acquire({
      resourceId: headedBrowser.resource.id,
      holder: RUN_B,
      ttlMs: 60_000
    });
    // Cross-resource, same physical surface → refused, whoever asks second.
    expect(second).toEqual({ refused: 'surface-busy' });
    // And the surface frees up only after the holder gives it up.
    await leases.revoke({ leaseId: first.id, reason: 'turn-complete' });
    const third = await leases.acquire({
      resourceId: headedBrowser.resource.id,
      holder: RUN_B,
      ttlMs: 60_000
    });
    expect('refused' in third).toBe(false);
  });

  it('isolated browser runners provision and lease in parallel (no shared surface)', async () => {
    const { leases, resources } = await setup();
    const a = await readyResource(resources, null);
    const b = await readyResource(resources, null);
    const leaseA = await leases.acquire({
      resourceId: a.resource.id,
      holder: RUN_A,
      ttlMs: 60_000
    });
    const leaseB = await leases.acquire({
      resourceId: b.resource.id,
      holder: RUN_B,
      ttlMs: 60_000
    });
    expect('refused' in leaseA).toBe(false);
    expect('refused' in leaseB).toBe(false);
  });

  it('release is voluntary (no fence bump); revoke raises the fence and kills old tokens', async () => {
    const { leases, resources, store } = await setup();
    const { resource } = await readyResource(resources, null);
    const first = await leases.acquire({ resourceId: resource.id, holder: RUN_A, ttlMs: 60_000 });
    if ('refused' in first) throw new Error(first.refused);

    // Voluntary release: same fence, holder is done.
    const fenceBefore = (await store.getResource(resource.id))!.fence;
    expect(await leases.release({ leaseId: first.id, expectedFence: first.fence })).toBe(true);
    expect((await store.getResource(resource.id))!.fence).toBe(fenceBefore);

    const second = await leases.acquire({ resourceId: resource.id, holder: RUN_B, ttlMs: 60_000 });
    if ('refused' in second) throw new Error(second.refused);
    expect(second.fence).toBe(fenceBefore);

    // Revocation (control transfer): fence bumps, so the old holder's renew
    // CAS fails and a node holding the old fence value must refuse.
    const revoked = await leases.revoke({ leaseId: second.id, reason: 'human-takeover' });
    expect(revoked?.status).toBe('revoked');
    const after = (await store.getResource(resource.id))!;
    expect(after.fence).toBe(fenceBefore + 1n);
    expect(
      await leases.renew({ leaseId: second.id, expectedFence: second.fence, ttlMs: 1000 })
    ).toBe(false);
  });

  it('a lease created after a fence bump carries the new fence', async () => {
    const { leases, resources, store } = await setup();
    const { resource } = await readyResource(resources, null);
    const first = await leases.acquire({ resourceId: resource.id, holder: RUN_A, ttlMs: 60_000 });
    if ('refused' in first) throw new Error(first.refused);
    await leases.revoke({ leaseId: first.id, reason: 'takeover' });
    const second = await leases.acquire({ resourceId: resource.id, holder: RUN_B, ttlMs: 60_000 });
    if ('refused' in second) throw new Error(second.refused);
    expect(second.fence).toBe((await store.getResource(resource.id))!.fence);
    expect(second.fence).toBeGreaterThan(first.fence);
  });

  it('pause keeps the lease but stops input admission', async () => {
    const { leases, resources, store } = await setup();
    const { resource } = await readyResource(resources, null);
    const lease = await leases.acquire({ resourceId: resource.id, holder: RUN_A, ttlMs: 60_000 });
    if ('refused' in lease) throw new Error(lease.refused);
    const paused = await leases.pause({ leaseId: lease.id });
    expect(paused?.mode).toBe('paused');
    expect((await store.getLease(lease.id))?.status).toBe('active');
    // Enqueue under a paused lease is refused — see controller suite for the
    // full queue path; here the mode itself is the contract.
    expect((await store.getLease(lease.id))?.mode).toBe('paused');
  });

  it('takeover revokes the agent lease and grants the human controller control', async () => {
    const { leases, resources } = await setup();
    const { resource } = await readyResource(resources, null);
    const agentLease = await leases.acquire({
      resourceId: resource.id,
      holder: RUN_A,
      ttlMs: 60_000
    });
    if ('refused' in agentLease) throw new Error(agentLease.refused);
    const takeover = await leases.takeover({
      resourceId: resource.id,
      subjectId: '0192f6a1-2b3c-7d4e-9a1b-3c4d5e6f7a81',
      ttlMs: 60_000
    });
    expect(takeover.status).toBe('granted');
    if (takeover.status !== 'granted') return;
    expect(takeover.lease.mode).toBe('human');
    expect(takeover.lease.holder).toEqual({
      kind: 'controller',
      subjectId: '0192f6a1-2b3c-7d4e-9a1b-3c4d5e6f7a81'
    });
    expect(takeover.revokedLeaseId).toBe(agentLease.id);
    // A second takeover while a human holds control is refused.
    const again = await leases.takeover({
      resourceId: resource.id,
      subjectId: '0192f6a1-2b3c-7d4e-8eae-b5c6d7e8f9ab',
      ttlMs: 60_000
    });
    expect(again.status).toBe('refused');
  });

  it('renew extends the deadline only for the current fence holder', async () => {
    const { leases, resources } = await setup();
    const { resource } = await readyResource(resources, null);
    const lease = await leases.acquire({ resourceId: resource.id, holder: RUN_A, ttlMs: 60_000 });
    if ('refused' in lease) throw new Error(lease.refused);
    expect(
      await leases.renew({ leaseId: lease.id, expectedFence: lease.fence, ttlMs: 120_000 })
    ).toBe(true);
    expect(
      await leases.renew({ leaseId: lease.id, expectedFence: lease.fence + 1n, ttlMs: 120_000 })
    ).toBe(false);
  });

  it('refuses leases on resources without a live activation', async () => {
    const { leases, provider, resources } = await setup();
    const { resource } = await readyResource(resources, null);
    provider.closeScript = { behavior: 'ok' };
    await resources.close({ resourceId: resource.id, reason: 'user_stop' });
    const refused = await leases.acquire({ resourceId: resource.id, holder: RUN_A, ttlMs: 60_000 });
    expect(refused).toEqual({ refused: 'resource-unavailable' });
  });

  it('pause on an already-released lease returns null without writing a tombstone or audit event', async () => {
    const { leases, resources, store } = await setup();
    const { resource } = await readyResource(resources, null);
    const lease = await leases.acquire({ resourceId: resource.id, holder: RUN_A, ttlMs: 60_000 });
    if ('refused' in lease) throw new Error(lease.refused);

    expect(await leases.release({ leaseId: lease.id, expectedFence: lease.fence })).toBe(true);
    const paused = await leases.pause({ leaseId: lease.id });
    expect(paused).toBeNull();

    const events = await store.listResourceEvents(resource.id);
    expect(events.filter((event) => event.type === 'lease.paused')).toHaveLength(0);
    const tombstones = await store.listTombstones({ leaseId: lease.id });
    expect(tombstones.filter((stone) => stone.reason === 'pause')).toHaveLength(0);
  });

  it('pause does not append a lease.paused audit event when pauseLease races and returns null', async () => {
    const { leases, resources, store } = await setup();
    const { resource } = await readyResource(resources, null);
    const lease = await leases.acquire({ resourceId: resource.id, holder: RUN_A, ttlMs: 60_000 });
    if ('refused' in lease) throw new Error(lease.refused);

    const origPauseLease = store.pauseLease.bind(store);
    store.pauseLease = async (input) => {
      await store.releaseLease({ leaseId: lease.id, expectedFence: lease.fence, now: new Date() });
      return origPauseLease(input);
    };

    const paused = await leases.pause({ leaseId: lease.id });
    expect(paused).toBeNull();

    const events = await store.listResourceEvents(resource.id);
    expect(events.filter((event) => event.type === 'lease.paused')).toHaveLength(0);
  });
});
