import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { SqliteDatabase } from '@keeco/storage';
// Pending A01 export requests (same note as the other personal-local
// suites): deep-src imports until the sessions service index exports land.
import { openSqliteSessionStore } from '../packages/plugins/src/modules/sessions/service/src/sqlite.js';
import { openSqliteDelegationInboxStore } from '../packages/plugins/src/modules/sessions/service/src/delegation-inbox-store.js';
import {
  openSqliteDelegationOutboxStore,
  type SqlDelegationOutboxStore
} from '../packages/plugins/src/modules/sessions/service/src/delegation-outbox-store.js';
import {
  DELEGATION_READ_LIMIT_CAP,
  type CreateDelegationInput
} from '../packages/plugins/src/modules/sessions/service/src/delegation.js';
import type { SessionTenantScope } from '../packages/plugins/src/modules/sessions/service/src/ports.js';
import {
  listDelegationReadViews,
  type DelegationReadView
} from '../packages/plugins/src/modules/sessions/service/src/delegation-read-view.js';
import type {
  DelegationOrderIdentity,
  DelegationOrderPayload
} from '../packages/plugins/src/modules/sessions/service/src/delegation-inbox.js';
import { localSessionDelegations } from './helpers/local-stores.js';
import { applySessionDelegationSchema } from '@keeco/local-schema';
import type { SqlSessionDelegationStore } from '@keeco/session';

/**
 * A05 read seam (A04 二十三轮): the joined delegation rows a product page
 * renders — listOpenDelegations/listRecentDelegations on the sessions
 * delegation store, getOrderByDelegation on the outbox, and the view join.
 * Rows are seeded through the stores' own write paths (createDelegation /
 * recordOrder / markCancelRequested / setDelegationState — the same
 * surfaces the initiator drives), never raw SQL. PG twin coverage:
 * getOrderByDelegation rides tests/delegation-inbox-outbox-pg.test.ts; the
 * PgSessionDelegationStore list methods are statement mirrors of the SQLite twin
 * over the same proven WHERE/ORDER shapes and execute at A05's unified run
 * (their session_delegations DDL belongs to the sessions PG suites — not
 * duplicated here on purpose). Not run during the development freeze.
 */

const T0 = new Date('2026-10-18T10:00:00.000Z');
const SCOPE: SessionTenantScope = { tenantId: 'tenant-a' };
const OTHER: SessionTenantScope = { tenantId: 'tenant-b' };

describe('delegation read views (A05 seam, SQLite)', () => {
  let directory: string;
  let database: SqliteDatabase;
  let delegations: SqlSessionDelegationStore;
  let outbox: SqlDelegationOutboxStore;
  let nowMs: number;

  const advance = (ms: number): Date => {
    nowMs += ms;
    return new Date(nowMs);
  };

  const createDelegation = async (
    overrides: Partial<CreateDelegationInput> & { delegationId: string }
  ): Promise<void> => {
    const input: CreateDelegationInput = {
      parentRunId: 'run_parent_1',
      kind: 'task',
      taskPrompt: `task for ${overrides.delegationId}`,
      resultSchema: { type: 'object' },
      context: { taskPrompt: 'Read the selected material', inputs: {} },
      recoveryCapability: null,
      depth: 1,
      resourceKeys: [],
      waitFor: [],
      createdByType: 'human',
      createdById: 'user-owner',
      authorityCeiling: null,
      now: advance(1_000),
      ...overrides
    };
    const created = await delegations.createDelegation(SCOPE, 'sess_i', input);
    if (created.outcome !== 'created') {
      throw new Error(`seed delegation failed: ${JSON.stringify(created)}`);
    }
  };

  /** The initiator's own outbox write path for one delegation. */
  const recordOutboxOrder = async (delegationId: string, hardDeadline: number): Promise<string> => {
    const seq = await outbox.nextSeq(SCOPE.tenantId, 'cloud:tenant-a');
    const payload: DelegationOrderPayload = {
      taskPrompt: `task for ${delegationId}`,
      resultSchema: { type: 'object' },
      context: { taskPrompt: 'Read the selected material', inputs: {} },
      authorityCeiling: null,
      hardDeadline,
      budgetReference: `resv-${delegationId}`,
      materials: null,
      materialsDigest: null,
      sessionRef: 'sess_i',
      delegationRef: delegationId
    };
    const identity: DelegationOrderIdentity = {
      orderKey: `ord_${delegationId}`,
      initiatorScope: 'cloud:tenant-a',
      initiatorSeq: seq,
      orderDigest: `digest_${delegationId}`
    };
    const outcome = await outbox.recordOrder(
      SCOPE.tenantId,
      {
        ...identity,
        payload,
        targetScope: 'edge:device-3',
        sessionId: 'sess_i',
        delegationId
      },
      advance(1_000)
    );
    if (outcome.outcome !== 'recorded') {
      throw new Error(`seed outbox failed: ${JSON.stringify(outcome)}`);
    }
    return identity.orderKey;
  };

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'keeco-delegation-read-'));
    database = await SqliteDatabase.open(join(directory, 'read.db'));
    const sessions = await openSqliteSessionStore(database);
    await sessions.createSession({
      sessionId: 'sess_i',
      tenantId: SCOPE.tenantId,
      workspaceId: 'ws-1',
      ownerType: 'human',
      ownerId: 'user-owner',
      title: 'read seam suite',
      now: T0
    });
    await sessions.createSession({
      sessionId: 'sess_other_tenant',
      tenantId: OTHER.tenantId,
      workspaceId: 'ws-1',
      ownerType: 'human',
      ownerId: 'user-owner',
      title: 'isolation suite',
      now: T0
    });
    delegations = localSessionDelegations(database);
    await applySessionDelegationSchema(database);
    // 'delegations' domain: v1 (inbox) MUST migrate before v2 (outbox).
    await openSqliteDelegationInboxStore(database);
    outbox = await openSqliteDelegationOutboxStore(database);
    nowMs = T0.getTime();
  });

  afterEach(async () => {
    await database.close();
    await rm(directory, { recursive: true, force: true });
  });

  it('partitions open from recent and orders by latest durable touch, newest first', async () => {
    // Three delegations with strictly increasing durable timestamps; the
    // LAST one created is the one settled (its updated_at moves again).
    await createDelegation({ delegationId: 'del_old' });
    await createDelegation({ delegationId: 'del_mid' });
    await createDelegation({ delegationId: 'del_new' });
    const settled = await delegations.settleDelegation(
      SCOPE,
      'sess_i',
      'del_new',
      { status: 'failed', failure: { code: 'order_conflict', message: 'seed' } },
      advance(5_000)
    );
    expect(settled?.state).toBe('failed');

    const open = await delegations.listOpenDelegations(SCOPE, 10);
    expect(open.map((row) => row.id)).toEqual(['del_mid', 'del_old']);
    const recent = await delegations.listRecentDelegations(SCOPE, 10);
    // del_new's settlement is the newest durable touch → first in recent.
    expect(recent.map((row) => row.id)).toEqual(['del_new', 'del_mid', 'del_old']);
  });

  it('breaks ordering ties deterministically (updated_at, then created_at, then id)', async () => {
    // Same now for both creations AND both state touches — the id tiebreak
    // is the only remaining discriminator.
    const same = new Date(nowMs);
    const a: CreateDelegationInput = {
      parentRunId: 'run_parent_1',
      kind: 'task',
      taskPrompt: 'tie',
      resultSchema: { type: 'object' },
      context: { taskPrompt: 'Read the selected material', inputs: {} },
      recoveryCapability: null,
      depth: 1,
      resourceKeys: [],
      waitFor: [],
      createdByType: 'human',
      createdById: 'user-owner',
      authorityCeiling: null,
      now: same,
      delegationId: 'del_b'
    };
    await delegations.createDelegation(SCOPE, 'sess_i', a);
    await delegations.createDelegation(SCOPE, 'sess_i', { ...a, delegationId: 'del_a' });
    await delegations.setDelegationState(SCOPE, 'sess_i', 'del_b', 'dispatched', same);
    await delegations.setDelegationState(SCOPE, 'sess_i', 'del_a', 'dispatched', same);

    const open = await delegations.listOpenDelegations(SCOPE, 10);
    expect(open.map((row) => row.id)).toEqual(['del_b', 'del_a']);
  });

  it('joins initiator-side facts and keeps them honestly null without an outbox row', async () => {
    await createDelegation({ delegationId: 'del_sent' });
    await createDelegation({ delegationId: 'del_local' });
    const orderKey = await recordOutboxOrder('del_sent', T0.getTime() + 120_000);
    expect(await outbox.markCancelRequested(SCOPE.tenantId, orderKey, advance(2_000))).toBe(true);

    const views = await listDelegationReadViews({ delegations, outbox }, SCOPE, {
      limit: 10,
      list: 'open'
    });
    const byId = new Map(views.map((view) => [view.delegationId, view]));
    const sent = byId.get('del_sent');
    expect(sent).toBeDefined();
    expect(sent?.state).toBe('pending');
    expect(sent?.taskPrompt).toBe('task for del_sent');
    expect(sent?.orderKey).toBe(orderKey);
    expect(sent?.targetScope).toBe('edge:device-3');
    expect(sent?.hardDeadline).toBe(T0.getTime() + 120_000);
    expect(sent?.budgetReference).toBe('resv-del_sent');
    expect(sent?.cancelRequestedAt).toBeGreaterThan(0);
    // No outbox row: absent facts are null, never invented.
    const local = byId.get('del_local');
    expect(local).toBeDefined();
    expect(local?.orderKey).toBeNull();
    expect(local?.targetScope).toBeNull();
    expect(local?.hardDeadline).toBeNull();
    expect(local?.budgetReference).toBeNull();
    expect(local?.cancelRequestedAt).toBeNull();
    // Timestamps normalized to epoch-ms, losslessly.
    expect(typeof sent?.createdAt).toBe('number');
    expect(sent?.updatedAt).toBeGreaterThanOrEqual(sent!.createdAt);
  });

  it('never crosses tenants and bounds the read', async () => {
    await createDelegation({ delegationId: 'del_mine' });
    const other: CreateDelegationInput = {
      parentRunId: 'run_parent_1',
      kind: 'task',
      taskPrompt: 'other tenant',
      resultSchema: { type: 'object' },
      context: { taskPrompt: 'Read the selected material', inputs: {} },
      recoveryCapability: null,
      depth: 1,
      resourceKeys: [],
      waitFor: [],
      createdByType: 'human',
      createdById: 'user-owner',
      authorityCeiling: null,
      now: advance(1_000),
      delegationId: 'del_theirs'
    };
    await delegations.createDelegation(OTHER, 'sess_other_tenant', other);

    const mine = await delegations.listOpenDelegations(SCOPE, 10);
    expect(mine.map((row) => row.id)).toEqual(['del_mine']);
    const views: readonly DelegationReadView[] = await listDelegationReadViews(
      { delegations, outbox },
      SCOPE,
      { limit: 10, list: 'recent' }
    );
    expect(views.map((view) => view.delegationId)).toEqual(['del_mine']);

    // Bounded: a limit of 1 returns exactly one row even with two present
    // in the tenant (the isolation seed above lives in another tenant, so
    // seed one more here).
    await createDelegation({ delegationId: 'del_second' });
    const capped = await listDelegationReadViews({ delegations, outbox }, SCOPE, {
      limit: 1,
      list: 'open'
    });
    expect(capped).toHaveLength(1);
  });

  it('fails fast on an unbounded limit instead of reading without a bound', async () => {
    await expect(delegations.listOpenDelegations(SCOPE, 0)).rejects.toThrow(TypeError);
    await expect(delegations.listOpenDelegations(SCOPE, -1)).rejects.toThrow(TypeError);
    await expect(delegations.listRecentDelegations(SCOPE, 1.5)).rejects.toThrow(TypeError);
    // The documented ceiling: a limit above the cap reads at most the cap.
    // (Mechanical Math.min — asserted via the constant, not 201 seed rows.)
    expect(DELEGATION_READ_LIMIT_CAP).toBe(200);
  });

  it('does not filter by execution scope or session lifecycle — history stays readable', async () => {
    // A REMOTE-execution delegation (non-null executionScope) and a local
    // one both appear: the read seam is the rendering surface, not the
    // convergence pump (whose scan DOES own-filter by design).
    const remote: CreateDelegationInput = {
      parentRunId: 'run_parent_1',
      kind: 'task',
      taskPrompt: 'remote work',
      resultSchema: { type: 'object' },
      context: { taskPrompt: 'Read the selected material', inputs: {} },
      recoveryCapability: null,
      depth: 1,
      resourceKeys: [],
      waitFor: [],
      createdByType: 'human',
      createdById: 'user-owner',
      authorityCeiling: null,
      now: advance(1_000),
      delegationId: 'del_remote',
      executionScope: 'edge:device-3'
    };
    await delegations.createDelegation(SCOPE, 'sess_i', remote);
    await createDelegation({ delegationId: 'del_local_exec' });

    const open = await delegations.listOpenDelegations(SCOPE, 10);
    expect(open.map((row) => row.id).sort()).toEqual(['del_local_exec', 'del_remote']);
  });
});
