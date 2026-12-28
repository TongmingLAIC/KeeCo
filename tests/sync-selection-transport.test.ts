/**
 * R37 (N5 cloud selection authority — transport surface).
 *
 * A01 ruling 2026-10-18 §二.4: the three selection routes exist only when the
 * selection port is composed; the caller's identity comes from the
 * authenticated principal and body/query fields naming a tenant or principal
 * are rejected by the strict wire contract; scope routes resolve the selection FIRST and build the
 * request's service through `serviceFor`, and a failed read is surfaced as
 * `sync_selection_corrupt` — the host service is never used as a fallback to
 * default_all. `sync/status` carries the two flat selection fields only when
 * the selection face exists.
 *
 * The authority here is a fake implementing the frozen port (R35/R36 own the
 * real semantics and storage); this suite pins the ROUTE contract only.
 *
 * WRITTEN, NOT RUN — executed in the unified verification phase; it
 * depends on A01's `sync-transport.ts` selection wiring landing in the same
 * freeze step.
 */
import Fastify, { type FastifyInstance } from 'fastify';
import { describe, expect, it } from 'vitest';
import {
  SyncError,
  type HandoffStore,
  type SyncSelection,
  type SyncSelectionAuthorityPort,
  type SyncSelectionAuthorityState,
  type SyncService
} from '@keeco/session';
import { registerSyncTransportRoutes } from '../apps/api/src/sync-transport.js';

const TENANT = 'tenant-a';
const PRINCIPAL = { type: 'user' as const, id: 'user-1' };
const AUTHENTICATED = { tenantId: TENANT, principal: PRINCIPAL };

const scopeOf = (resourceKind = 'session') => ({
  tenantId: TENANT,
  principal: PRINCIPAL,
  resourceKind,
  resourceId: ''
});

type ReadInput = Parameters<SyncSelectionAuthorityPort['read']>[0];
type WriteInput = Parameters<SyncSelectionAuthorityPort['write']>[0];
type RevokeInput = Parameters<SyncSelectionAuthorityPort['revoke']>[0];

class FakeAuthority implements SyncSelectionAuthorityPort {
  readonly reads: ReadInput[] = [];
  readonly writes: WriteInput[] = [];
  readonly revokes: RevokeInput[] = [];
  state: SyncSelectionAuthorityState = {
    selection: { resourceIds: ['doc-1'] },
    source: 'explicit',
    revision: 4
  };
  readError: unknown;
  writeError: unknown;
  revokeError: unknown;

  async read(input: ReadInput): Promise<SyncSelectionAuthorityState> {
    this.reads.push(input);
    if (this.readError !== undefined) throw this.readError;
    return this.state;
  }
  async write(
    input: WriteInput
  ): Promise<{ selection: SyncSelection; source: 'explicit'; revision: number }> {
    this.writes.push(input);
    if (this.writeError !== undefined) throw this.writeError;
    return { selection: input.selection, source: 'explicit', revision: 5 };
  }
  async revoke(input: RevokeInput): Promise<{ source: 'default_all'; revision: number | null }> {
    this.revokes.push(input);
    if (this.revokeError !== undefined) throw this.revokeError;
    return { source: 'default_all', revision: 6 };
  }
}

interface ServiceCall {
  readonly method: string;
  readonly args: readonly unknown[];
}

const scriptedService = (marker: string, calls: ServiceCall[]) =>
  ({
    async status(...args: unknown[]) {
      calls.push({ method: 'status', args });
      return { marker, checkpointId: args[1] ?? null };
    },
    async snapshotPage(...args: unknown[]) {
      calls.push({ method: 'snapshotPage', args });
      return {
        page: {
          snapshotId: marker,
          items: [],
          position: '',
          highWater: { value: '1', committedAt: '' }
        },
        cursor: `${marker}-cursor`,
        complete: true
      };
    }
  }) as unknown as SyncService;

interface Harness {
  readonly app: FastifyInstance;
  readonly hostCalls: ServiceCall[];
  readonly selectionCalls: ServiceCall[];
  readonly serviceFor: Array<{
    caller: unknown;
    kind: string;
    selection: SyncSelection | undefined;
  }>;
}

async function harness(withSelection: boolean): Promise<Harness> {
  const authority = new FakeAuthority();
  const hostCalls: ServiceCall[] = [];
  const selectionCalls: ServiceCall[] = [];
  const serviceFor: Harness['serviceFor'] = [];
  const app = Fastify();
  registerSyncTransportRoutes(app, {
    service: scriptedService('host-service', hostCalls),
    handoffStore: {} as unknown as HandoffStore,
    resolvePrincipal: () => AUTHENTICATED,
    ...(withSelection
      ? {
          selection: {
            authority,
            serviceFor: async (caller, kind, selection) => {
              serviceFor.push({ caller, kind, selection });
              return scriptedService('scope-service', selectionCalls);
            }
          }
        }
      : {})
  });
  (app as unknown as { fakeAuthority: FakeAuthority }).fakeAuthority = authority;
  return { app, hostCalls, selectionCalls, serviceFor };
}

const authorityOf = (h: Harness): FakeAuthority =>
  (h.app as unknown as { fakeAuthority: FakeAuthority }).fakeAuthority;

describe('sync selection transport', () => {
  it('GET reads the AUTHENTICATED principal and reports default_all as null', async () => {
    const h = await harness(true);
    authorityOf(h).state = { selection: undefined, source: 'default_all', revision: null };
    const response = await h.app.inject({ url: '/api/v1/sync/selection?kind=session' });
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json()).toEqual({
      kind: 'session',
      selection: null,
      source: 'default_all',
      revision: null
    });
    expect(authorityOf(h).reads[0]).toEqual({
      tenantId: TENANT,
      principalType: PRINCIPAL.type,
      principalId: PRINCIPAL.id,
      resourceKind: 'session'
    });
  });

  it('GET returns the explicit selection and revision', async () => {
    const h = await harness(true);
    const response = await h.app.inject({ url: '/api/v1/sync/selection?kind=artifact' });
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json()).toEqual({
      kind: 'artifact',
      selection: { resourceIds: ['doc-1'] },
      source: 'explicit',
      revision: 4
    });
  });

  it('PUT rejects body identity overrides and stores valid input under the authenticated principal', async () => {
    const h = await harness(true);
    const forged = await h.app.inject({
      method: 'PUT',
      url: '/api/v1/sync/selection',
      payload: {
        kind: 'session',
        selection: { resourceIds: ['s-1'] },
        ifRevision: 4,
        tenantId: 'tenant-evil',
        principalId: 'user-evil'
      }
    });
    expect(forged.statusCode).toBe(400);
    expect(authorityOf(h).writes).toEqual([]);
    const response = await h.app.inject({
      method: 'PUT',
      url: '/api/v1/sync/selection',
      payload: { kind: 'session', selection: { resourceIds: ['s-1'] }, ifRevision: 4 }
    });
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json()).toMatchObject({
      kind: 'session',
      selection: { resourceIds: ['s-1'] },
      source: 'explicit',
      revision: 5
    });
    const written = authorityOf(h).writes[0]!;
    expect(written.tenantId).toBe(TENANT);
    expect(written.principalType).toBe(PRINCIPAL.type);
    expect(written.principalId).toBe(PRINCIPAL.id);
    expect(written.resourceKind).toBe('session');
    expect(written.ifRevision).toBe(4);
    expect(written.updatedBy).toBe(PRINCIPAL.id);
  });

  it('surfaces an invalid payload as 400 sync_selection_invalid', async () => {
    const h = await harness(true);
    authorityOf(h).writeError = new SyncError(
      'sync_selection_invalid',
      400,
      '空选择不是可存储的选择'
    );
    const response = await h.app.inject({
      method: 'PUT',
      url: '/api/v1/sync/selection',
      payload: { kind: 'session', selection: {} }
    });
    expect(response.statusCode).toBe(400);
    expect(response.json().error.code).toBe('sync_selection_invalid');
  });

  it('surfaces a lost CAS as 409 sync_selection_conflict', async () => {
    const h = await harness(true);
    authorityOf(h).writeError = new SyncError('sync_selection_conflict', 409, 'revision changed');
    const response = await h.app.inject({
      method: 'PUT',
      url: '/api/v1/sync/selection',
      payload: { kind: 'session', selection: { resourceIds: ['s-1'] }, ifRevision: 1 }
    });
    expect(response.statusCode).toBe(409);
    expect(response.json().error.code).toBe('sync_selection_conflict');
  });

  it('DELETE returns to default_all without transporting the previous selection', async () => {
    const h = await harness(true);
    const response = await h.app.inject({
      method: 'DELETE',
      url: '/api/v1/sync/selection',
      payload: { kind: 'session', ifRevision: 4 }
    });
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json()).toEqual({ kind: 'session', source: 'default_all', revision: 6 });
    const revoked = authorityOf(h).revokes[0]!;
    expect(revoked).toMatchObject({
      tenantId: TENANT,
      principalType: PRINCIPAL.type,
      principalId: PRINCIPAL.id,
      resourceKind: 'session',
      ifRevision: 4
    });
  });

  it('resolves the scope selection before building the request service', async () => {
    const h = await harness(true);
    const response = await h.app.inject({
      method: 'POST',
      url: '/api/v1/sync/status',
      payload: { scope: scopeOf(), checkpointId: 'cp-1' }
    });
    expect(response.statusCode, response.body).toBe(200);
    expect(authorityOf(h).reads[0]).toMatchObject({
      tenantId: TENANT,
      principalId: PRINCIPAL.id,
      resourceKind: 'session'
    });
    expect(h.serviceFor).toHaveLength(1);
    expect(h.serviceFor[0]).toMatchObject({
      caller: AUTHENTICATED,
      kind: 'session',
      selection: { resourceIds: ['doc-1'] }
    });
    expect(h.selectionCalls.map((call) => call.method)).toEqual(['status']);
    expect(h.hostCalls).toHaveLength(0);
    expect(response.json()).toMatchObject({ selectionSource: 'explicit', selectionRevision: 4 });
  });

  it('fails a corrupt read as 500 and never falls back to the host service', async () => {
    const h = await harness(true);
    authorityOf(h).readError = new SyncError(
      'sync_selection_corrupt',
      500,
      'stored row cannot decode'
    );
    const response = await h.app.inject({
      method: 'POST',
      url: '/api/v1/sync/status',
      payload: { scope: scopeOf(), checkpointId: 'cp-1' }
    });
    expect(response.statusCode).toBe(500);
    expect(response.json().error.code).toBe('sync_selection_corrupt');
    expect(h.hostCalls).toHaveLength(0);
    expect(h.selectionCalls).toHaveLength(0);
  });

  it('mounts no selection routes and no status fields when the port is absent', async () => {
    const h = await harness(false);
    const read = await h.app.inject({ url: '/api/v1/sync/selection?kind=session' });
    expect(read.statusCode).toBe(404);
    const status = await h.app.inject({
      method: 'POST',
      url: '/api/v1/sync/status',
      payload: { scope: scopeOf(), checkpointId: 'cp-1' }
    });
    expect(status.statusCode, status.body).toBe(200);
    expect(status.json().selectionSource).toBeUndefined();
    expect(status.json().selectionRevision).toBeUndefined();
    expect(h.hostCalls.map((call) => call.method)).toEqual(['status']);
  });
});
