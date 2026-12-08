/**
 * US02 (docs/runtime/UNIFIED-SESSION-CONTRACTS.md §2/§3): neutral Session domain
 * rules and the in-memory store twin. Pure behavior: lifecycle transitions,
 * role gating, stop-epoch CAS semantics, input status machine and the
 * one-live-root rule — no database required.
 *
 * WRITTEN, NOT RUN — the unified verification phase executes these.
 */
import { describe, expect, it } from 'vitest';
import { newEntityId } from '@keeco/ids';
import {
  InMemorySessionStore,
  createMemorySessionCore,
  SessionError,
  bindingCompetesForLiveRoot,
  canTransitionInputStatus,
  canTransitionSessionLifecycle,
  effectiveRole,
  historyVisibleFrom,
  inputIsClaimable,
  roleAllows,
  sessionIsReadable,
  sessionIsWritable,
  stopEpochMatches,
  type SessionMembershipRecord
} from '@keeco/session';

const now = new Date('2026-09-29T00:00:00Z');
const scope = { tenantId: 'tenant-a', workspaceId: 'ws-1' };

describe('unified session domain rules', () => {
  it('keeps lifecycle transitions open↔archived and terminal tombstone', () => {
    expect(canTransitionSessionLifecycle('open', 'archived')).toBe(true);
    expect(canTransitionSessionLifecycle('archived', 'open')).toBe(true);
    expect(canTransitionSessionLifecycle('open', 'tombstoned')).toBe(true);
    expect(canTransitionSessionLifecycle('tombstoned', 'open')).toBe(false);
    expect(sessionIsWritable('open')).toBe(true);
    expect(sessionIsWritable('archived')).toBe(false);
    expect(sessionIsReadable('archived')).toBe(true);
    expect(sessionIsReadable('tombstoned')).toBe(false);
  });

  it('gates actions by role with owner supremacy and viewer read-only', () => {
    expect(roleAllows('owner', 'member.manage')).toBe(true);
    expect(roleAllows('editor', 'input.submit')).toBe(true);
    expect(roleAllows('editor', 'member.manage')).toBe(false);
    expect(roleAllows('reviewer', 'delivery.approve')).toBe(true);
    expect(roleAllows('reviewer', 'input.submit')).toBe(false);
    expect(roleAllows('viewer', 'session.read')).toBe(true);
    expect(roleAllows('viewer', 'control.stop')).toBe(false);
  });

  it('picks the effective role: owner wins, else highest rank', () => {
    const mk = (
      role: SessionMembershipRecord['role'],
      principalId: string,
      status: SessionMembershipRecord['status'] = 'active'
    ): SessionMembershipRecord => ({
      id: newEntityId(),
      sessionId: 's1',
      tenantId: 'tenant-a',
      principalType: 'human',
      principalId,
      role,
      historyGrant: false,
      historyFromInputSeq: null,
      status,
      policyRevision: 0,
      createdAt: now,
      updatedAt: now
    });
    const memberships = [
      mk('viewer', 'u1'),
      mk('editor', 'u1'),
      mk('owner', 'u2'),
      mk('editor', 'u1', 'removed')
    ];
    expect(effectiveRole(memberships, 'human', 'u1')).toBe('editor');
    expect(effectiveRole(memberships, 'human', 'u2')).toBe('owner');
    expect(effectiveRole(memberships, 'human', 'u3')).toBeNull();
  });

  it('derives history visibility from grants', () => {
    expect(historyVisibleFrom({ ...baseMembership(), historyGrant: false })).toBe(0);
    expect(
      historyVisibleFrom({ ...baseMembership(), historyGrant: true, historyFromInputSeq: 12 })
    ).toBe(12);
    expect(historyVisibleFrom({ ...baseMembership(), historyGrant: true })).toBe(0);
  });

  it('treats only parentless roots and continuations as live-root competitors', () => {
    expect(bindingCompetesForLiveRoot({ sessionId: 's', runId: 'r', runRole: 'root' })).toBe(true);
    expect(
      bindingCompetesForLiveRoot({ sessionId: 's', runId: 'r', runRole: 'continuation' })
    ).toBe(true);
    expect(
      bindingCompetesForLiveRoot({
        sessionId: 's',
        runId: 'r',
        runRole: 'root',
        parentRunId: 'parent'
      })
    ).toBe(false);
    expect(bindingCompetesForLiveRoot({ sessionId: 's', runId: 'r', runRole: 'child' })).toBe(
      false
    );
  });

  it('matches stop epochs with start-epoch semantics', () => {
    expect(stopEpochMatches(undefined, 3)).toBe(true);
    expect(stopEpochMatches(3, 3)).toBe(true);
    expect(stopEpochMatches(2, 3)).toBe(false);
  });

  it('walks the input evidence chain and blocks shortcuts', () => {
    const chain = ['accepted', 'queued', 'attached', 'runtime_received', 'applied', 'processed'];
    for (let i = 0; i + 1 < chain.length; i += 1) {
      expect(canTransitionInputStatus(chain[i] as never, chain[i + 1] as never)).toBe(true);
    }
    expect(canTransitionInputStatus('processed', 'queued')).toBe(false);
    expect(canTransitionInputStatus('withdrawn', 'attached')).toBe(false);
    expect(canTransitionInputStatus('blocked', 'attached')).toBe(true);
    expect(inputIsClaimable('queued')).toBe(true);
    expect(inputIsClaimable('blocked')).toBe(true);
    expect(inputIsClaimable('attached')).toBe(false);
  });

  function baseMembership(): SessionMembershipRecord {
    return {
      id: newEntityId(),
      sessionId: 's1',
      tenantId: 'tenant-a',
      principalType: 'human',
      principalId: 'u1',
      role: 'viewer',
      historyGrant: false,
      historyFromInputSeq: null,
      status: 'active',
      policyRevision: 0,
      createdAt: now,
      updatedAt: now
    };
  }
});

describe('InMemorySessionStore (US02 twin of SqlSessionStore)', () => {
  it('creates idempotently, registers aliases and seeds the owner membership', async () => {
    const store = new InMemorySessionStore();
    const sessionId = newEntityId();
    const first = await store.createSession({
      sessionId,
      tenantId: scope.tenantId,
      workspaceId: scope.workspaceId,
      ownerType: 'human',
      ownerId: 'u1',
      title: 'First',
      now
    });
    const second = await store.createSession({
      sessionId,
      tenantId: scope.tenantId,
      workspaceId: scope.workspaceId,
      ownerType: 'human',
      ownerId: 'u1',
      title: 'First',
      now
    });
    expect(second.id).toBe(first.id);
    const members = await store.listMemberships(scope, sessionId);
    expect(members).toHaveLength(1);
    expect(members[0]?.role).toBe('owner');
  });

  it('rejects cross-tenant reads and enforces rename revision CAS', async () => {
    const store = new InMemorySessionStore();
    const sessionId = newEntityId();
    const created = await store.createSession({
      sessionId,
      tenantId: scope.tenantId,
      workspaceId: scope.workspaceId,
      ownerType: 'human',
      ownerId: 'u1',
      title: 't',
      now
    });
    expect(await store.getSession({ tenantId: 'tenant-b' }, sessionId)).toBeNull();
    const renamed = await store.renameSession(scope, sessionId, 'new', created.revision, now);
    expect(renamed.outcome).toBe('renamed');
    const stale = await store.renameSession(scope, sessionId, 'stale', created.revision, now);
    expect(stale.outcome).toBe('revision_conflict');
    expect(stale.session.title).toBe('new');
  });

  it('bumps stop epoch via CAS and couples control revision', async () => {
    const store = new InMemorySessionStore();
    const sessionId = newEntityId();
    const created = await store.createSession({
      sessionId,
      tenantId: scope.tenantId,
      workspaceId: scope.workspaceId,
      ownerType: 'human',
      ownerId: 'u1',
      title: 't',
      now
    });
    const bumped = await store.bumpStopEpoch(scope, sessionId, created.stopEpoch, now);
    expect(bumped.outcome).toBe('bumped');
    expect(bumped.outcome === 'bumped' ? bumped.session.stopEpoch : 0).toBe(1);
    const stale = await store.bumpStopEpoch(scope, sessionId, created.stopEpoch, now);
    expect(stale.outcome).toBe('stop_epoch_conflict');
  });

  it('guards the last owner and bumps policy revision on membership changes', async () => {
    const store = new InMemorySessionStore();
    const sessionId = newEntityId();
    await store.createSession({
      sessionId,
      tenantId: scope.tenantId,
      workspaceId: scope.workspaceId,
      ownerType: 'human',
      ownerId: 'u1',
      title: 't',
      now
    });
    const before = (await store.getSession(scope, sessionId))?.policyRevision ?? 0;
    const added = await store.addMembership({
      sessionId,
      tenantId: scope.tenantId,
      principalType: 'human',
      principalId: 'u2',
      role: 'viewer',
      historyGrant: true,
      historyFromInputSeq: 5,
      now
    });
    expect(added.outcome).toBe('added');
    const duplicate = await store.addMembership({
      sessionId,
      tenantId: scope.tenantId,
      principalType: 'human',
      principalId: 'u2',
      role: 'viewer',
      historyGrant: true,
      now
    });
    expect(duplicate.outcome).toBe('duplicate');
    const after = (await store.getSession(scope, sessionId))?.policyRevision ?? 0;
    expect(after).toBeGreaterThan(before);
    const lastOwner = await store.removeMembership(scope, sessionId, 'human', 'u1', now);
    expect(lastOwner.outcome).toBe('last_owner');
    const removed = await store.removeMembership(scope, sessionId, 'human', 'u2', now);
    expect(removed.outcome).toBe('removed');
    const missing = await store.removeMembership(scope, sessionId, 'human', 'u3', now);
    expect(missing.outcome).toBe('member_not_found');
  });

  it('enforces one live root per session and frees the slot on terminal status', async () => {
    const store = new InMemorySessionStore();
    const sessionId = newEntityId();
    await store.createSession({
      sessionId,
      tenantId: scope.tenantId,
      workspaceId: scope.workspaceId,
      ownerType: 'human',
      ownerId: 'u1',
      title: 't',
      now
    });
    const run1 = newEntityId();
    const run2 = newEntityId();
    store.observeRunStatus(run1, 'running');
    const first = await store.bindRun(scope, { sessionId, runId: run1, runRole: 'root' }, now);
    expect(first.outcome).toBe('bound');
    const second = await store.bindRun(scope, { sessionId, runId: run2, runRole: 'root' }, now);
    expect(second.outcome).toBe('live_root_exists');
    // Children never compete for the root slot.
    const child = await store.bindRun(
      scope,
      { sessionId, runId: run2, runRole: 'child', parentRunId: run1 },
      now
    );
    expect(child.outcome).toBe('bound');
    store.observeRunStatus(run1, 'succeeded');
    const nextRoot = await store.bindRun(
      scope,
      { sessionId, runId: run2, runRole: 'continuation' },
      now
    );
    expect(nextRoot.outcome).toBe('bound');
  });

  it('allocates consecutive event seqs and replays by source event id', async () => {
    const store = new InMemorySessionStore();
    const sessionId = newEntityId();
    await store.createSession({
      sessionId,
      tenantId: scope.tenantId,
      workspaceId: scope.workspaceId,
      ownerType: 'human',
      ownerId: 'u1',
      title: 't',
      now
    });
    const makeEvent = (n: number) => ({
      eventId: `evt-${n}`,
      type: 'input.accepted',
      source: { kind: 'session', id: sessionId, eventId: `src-${n}` },
      actor: { type: 'human' as const, id: 'u1' },
      payload: { n },
      occurredAt: now
    });
    const appended = await store.appendEvents(scope, sessionId, [makeEvent(1), makeEvent(2)]);
    expect(appended.map((e) => e.seq)).toEqual([0, 1]);
    const replay = await store.appendEvents(scope, sessionId, [makeEvent(2), makeEvent(3)]);
    // Re-delivery of src-2 replays seq 1; src-3 takes seq 2.
    expect(replay.map((e) => e.seq)).toEqual([1, 2]);
    expect(await store.eventHead(scope, sessionId)).toBe(2);
    const page = await store.listEvents(scope, sessionId, { afterSeq: 0 });
    expect(page.events.map((e) => e.seq)).toEqual([1, 2]);
  });

  it('scopes session lists to memberships and hides tombstoned sessions', async () => {
    const store = new InMemorySessionStore();
    const s1 = newEntityId();
    const s2 = newEntityId();
    await store.createSession({
      sessionId: s1,
      tenantId: scope.tenantId,
      workspaceId: scope.workspaceId,
      ownerType: 'human',
      ownerId: 'u1',
      title: 'a',
      now
    });
    const created2 = await store.createSession({
      sessionId: s2,
      tenantId: scope.tenantId,
      workspaceId: scope.workspaceId,
      ownerType: 'human',
      ownerId: 'u1',
      title: 'b',
      now
    });
    await store.setLifecycle(scope, s2, 'tombstoned', created2.revision, now);
    const mine = await store.listSessions(scope, 'u1');
    expect(mine.sessions.map((s) => s.id)).toEqual([s1]);
    const theirs = await store.listSessions(scope, 'u2');
    expect(theirs.sessions).toHaveLength(0);
  });

  it('resolves aliases registered at creation', async () => {
    const store = new InMemorySessionStore();
    const sessionId = newEntityId();
    await store.createSession({
      sessionId,
      tenantId: scope.tenantId,
      workspaceId: scope.workspaceId,
      ownerType: 'human',
      ownerId: 'u1',
      title: 't',
      aliases: [{ sourceKind: 'channel', sourceId: 'channel-1' }],
      now
    });
    const alias = await store.resolveAlias(scope.tenantId, 'channel', 'channel-1');
    expect(alias?.sessionId).toBe(sessionId);
    expect(await store.resolveAlias(scope.tenantId, 'collaboration', 'channel-1')).toBeNull();
    expect(await store.resolveAlias('tenant-b', 'channel', 'channel-1')).toBeNull();
  });

  it('only resolves historical product aliases and rejects new product creation', async () => {
    const core = createMemorySessionCore();
    const store = new InMemorySessionStore(core);
    const sessionId = newEntityId();
    const base = {
      sessionId,
      tenantId: scope.tenantId,
      workspaceId: scope.workspaceId,
      ownerType: 'human' as const,
      ownerId: 'u1',
      title: 't',
      now
    };
    await store.createSession(base);
    core.aliases.set(`${scope.tenantId}|assistant|old-source`, {
      tenantId: scope.tenantId,
      sourceKind: 'assistant',
      sourceId: 'old-source',
      sessionId,
      createdAt: now
    });
    expect((await store.resolveAlias(scope.tenantId, 'assistant', 'old-source'))?.sessionId).toBe(
      sessionId
    );
    const invalid = {
      ...base,
      sessionId: newEntityId(),
      aliases: [{ sourceKind: 'assistant', sourceId: 'new-source' }]
    };
    await expect(
      store.createSession(
        invalid as unknown as Parameters<InMemorySessionStore['createSession']>[0]
      )
    ).rejects.toMatchObject({ code: 'retired_alias_source' });
    await expect(
      store.ensureSessionByAlias({
        ...base,
        sourceKind: 'assistant',
        sourceId: 'new-source'
      } as unknown as Parameters<InMemorySessionStore['ensureSessionByAlias']>[0])
    ).rejects.toMatchObject({ code: 'retired_alias_source' });
    expect(await store.getSession(scope, invalid.sessionId)).toBeNull();
  });

  it('throws typed SessionError codes for missing sessions', async () => {
    const store = new InMemorySessionStore();
    await expect(store.getSession(scope, newEntityId())).resolves.toBeNull();
    await expect(store.eventHead(scope, newEntityId())).rejects.toMatchObject({
      code: 'session_not_found'
    });
    expect(() => {
      throw new SessionError('live_root_exists', 'x');
    }).toThrow('x');
  });
});
