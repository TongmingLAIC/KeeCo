import type { FastifyInstance, FastifyRequest } from 'fastify';
import {
  accountClaimExecuteRequestSchema,
  accountClaimMaterialConsumeRequestSchema,
  accountClaimMaterialIssueRequestSchema,
  accountClaimPlanRequestSchema,
  cloudExitPlanRequestSchema,
  handoffAbortRequestSchema,
  handoffActivateRequestSchema,
  handoffCreateRequestSchema,
  handoffFreezeTimeoutRequestSchema,
  handoffResourceKindSchema,
  handoffRestoreInspectionRequestSchema,
  handoffSnapshotReadyRequestSchema,
  syncCheckpointStatusRequestSchema,
  syncCommitBaselineRequestSchema,
  syncEnqueueIntentRequestSchema,
  syncIncrementalCommitRequestSchema,
  syncIncrementalPageRequestSchema,
  syncPendingIntentSchema,
  syncReconnectRequestSchema,
  syncRecordDeletionRequestSchema,
  syncResolveConflictRequestSchema,
  syncScopeSchema,
  syncSelectionReadQuerySchema,
  syncSelectionRevokeRequestSchema,
  syncSelectionWriteRequestSchema,
  syncSettleIntentRequestSchema,
  syncSnapshotPageRequestSchema,
  syncStatusViewRequestSchema,
  SUPPORTED_SYNC_TRANSPORT_PROTOCOL_VERSIONS
} from '@keeco/contracts';
import {
  AccountClaimError,
  AccountClaimExecutor,
  CloudExitService,
  SyncError,
  SyncService,
  planAccountClaim,
  type AccountClaimPlanStore,
  type HandoffStore,
  type SyncCursorRef,
  type SyncPendingIntent,
  type SyncPrincipal,
  type SyncResourceKind,
  type SyncScope,
  type SyncSelection,
  type SyncSelectionAuthorityPort,
  type SyncSelectionAuthorityState,
  type SyncStatusViewer
} from '@keeco/session';
import {
  AccountClaimMaterialError,
  type AccountClaimMaterialStore,
  type AccountClaimPrincipalProofPort,
  type DeviceAuthorizationPort
} from '@keeco/identity';

/**
 * EC-05 transport routes (edge-cloud C batch, interfaces.md §9.2).
 *
 * One factory serves BOTH hosts: the personal-local entry mounts it over the
 * SQLite stores, the PostgreSQL composition root over the PG stores — the
 * same DTOs, the same semantics, no host branching inside. The routes are
 * thin: validate against the contracts DTOs, derive the caller's
 * {tenantId, principal} from the authenticated session, refuse a body scope
 * that names someone else, then call the frozen sync service.
 *
 * Incremental delivery is page + ack (protocol §5.1): `incremental/page`
 * serves ONE page through the service without committing; the replica
 * applies it and only then commits via `incremental/commit` with the
 * `fromCursor` it read as the CAS expectation. A lost ack re-serves the
 * same page (duplicates are legal and deduplicated downstream); a raced
 * commit answers `stale` and the replica re-reads. Page and commit go
 * through the ONE composed facade (A03 §9.9: single engine, single clock,
 * single page limit — no second stateless engine beside the service).
 */

/** The authenticated caller every scope-bearing body must agree with. */
export interface SyncTransportPrincipal {
  readonly tenantId: string;
  readonly principal: { readonly type: 'user' | 'device' | 'agent'; readonly id: string };
  /**
   * The caller's OWN account id, when the host resolved one (both hosts'
   * resolvers already walk this far). Present ⇒ the claim routes bind
   * `from` to it — a same-tenant caller can never plan or execute a claim
   * over someone else's account (A03 static audit hole a). Absent ⇒ the
   * claim routes refuse `claim_source_unbound`: an accountless principal
   * owns no claimable source (hole c).
   */
  readonly accountId?: string;
}

/**
 * Principal-bound same-human verification (A03 static audit hole b, A02
 * slice): the route proves the claim's `from` and `remote` are one human
 * against the AUTHENTICATED principal — no token ever rides the body
 * (§9.3). A02 owns the port and both implementations (SQLite + PG); this
 * face is their `AccountClaimPrincipalProofPort` verbatim, never a local
 * mirror.
 */
export interface SyncTransportClaims {
  /** Production hosts accept control only through their verified material orchestration. */
  readonly serverControlled?: boolean;
  readonly store: AccountClaimPlanStore;
  readonly executor: AccountClaimExecutor;
  /**
   * Present ⇒ `/plan` verifies the same-human fact server-side and
   * OVERWRITES the body flag; absent ⇒ planning refuses
   * `account_claim_unproven` — a client self-attestation never plans.
   */
  readonly proofs?: AccountClaimPrincipalProofPort;
  /**
   * Present ⇒ `/execute` drives A02's merge authorization (the §10 chain's
   * third call) with the request's `claimControl` BEFORE the sync-domain
   * steps — one receipted merge chain over the same ledger, never two.
   */
  readonly authorizer?: {
    authorizeClaim(request: {
      localToken: string;
      remoteToken: string;
      remote: { accountId: string; attestedBy: string; attestation: string };
      survivor: 'local' | 'remote';
    }): Promise<{ kind: string; reason?: string }>;
  };
  /**
   * Present ⇒ `/plan` derives BOTH supersede-intent and checkpoint
   * enumerations SERVER-SIDE through A03's principal-filtered ports (A05
   * §4.3(c): a claim's supersede binds the SOURCE principal, never the
   * whole tenant); absent ⇒ planning refuses `open_intents_not_composed` —
   * a client that under-reports its source intents must never get a
   * "completed" claim with the missing writes still live under the
   * superseded identity (the old identity replay the rules forbid). The
   * cursor enumeration (`listCursors`, A03 2026-10-18) closes the same
   * hole for checkpoints; the request DTO carries neither field.
   */
  readonly intents?: {
    listOpenIntents(
      tenantId: string,
      limit: number,
      principal?: SyncPrincipal
    ): Promise<SyncPendingIntent[]>;
    listCursors(
      tenantId: string,
      principal: SyncPrincipal,
      limit: number
    ): Promise<SyncCursorRef[]>;
  };
}

/**
 * N5 cloud selection authority (ruling 2026-10-18 §四): present on a
 * multi-tenant host, where the explicit selection belongs to the
 * AUTHENTICATED principal rather than to the process. The transport reads
 * the authority and hands the resolved selection to `serviceFor`; it never
 * falls back to the host-lifetime `service` (that would silently widen the
 * projection to default_all).
 */
export interface SyncTransportSelection {
  readonly authority: SyncSelectionAuthorityPort;
  /**
   * Assembles the request-scoped `SyncService` for the authenticated caller
   * and this request's resource kind. Pure assembly: no cross-request state,
   * the selection is already read by the transport (this face must not read
   * the authority a second time or cache instances across requests).
   */
  readonly serviceFor: (
    caller: SyncTransportPrincipal,
    resourceKind: SyncResourceKind,
    selection: SyncSelection | undefined
  ) => Promise<SyncService>;
}

/**
 * G4 claim materials (ruling a01-ruling-a02-g4-g5 §一/§二.3): issuance binds
 * the caller's OWN account; consumption resolves the presented device
 * credential to `{deviceId, accountId}` and never reads those from the body.
 */
export interface SyncTransportClaimMaterials {
  readonly store: AccountClaimMaterialStore;
  readonly devices: DeviceAuthorizationPort;
}

export interface SyncTransportOptions {
  readonly service: SyncService;
  readonly handoffStore: HandoffStore;
  /** Present ⇒ the A05 read-only cross-host status view is mounted. */
  readonly status?: SyncStatusViewer;
  /** Present ⇒ account claim planning/execution is mounted. */
  readonly claims?: SyncTransportClaims;
  /** Present ⇒ every scope route resolves its service through `serviceFor`. */
  readonly selection?: SyncTransportSelection;
  /** Present ⇒ the G4 claim-material issue/consume routes are mounted. */
  readonly claimMaterials?: SyncTransportClaimMaterials;
  /** Throws (or 401s via its caller) when no authenticated principal. */
  readonly resolvePrincipal: (request: FastifyRequest) => SyncTransportPrincipal;
}

const invalid = (
  request: FastifyRequest,
  message: string
): {
  readonly error: { readonly code: string; readonly message: string; readonly requestId: string };
} => ({
  error: { code: 'INVALID_REQUEST', message, requestId: request.id }
});

/**
 * Bound of the server-side open-intent enumeration feeding a claim plan —
 * the same bound the sync service itself uses for its status face. A full
 * page refuses `/plan` (`open_intents_overflow`): a bound-sized answer
 * cannot prove the enumeration ended, and planning over a possibly
 * truncated list would re-open the under-report hole.
 */
const OPEN_INTENTS_PLAN_LIMIT = 1_000;

/** Same bound and same fail-closed rule for the checkpoint enumeration. */
const OPEN_CHECKPOINTS_PLAN_LIMIT = 1_000;

/**
 * Parses `body` with `schema`, mapping failures to the shared 400 envelope.
 * After a successful parse the H09 version gate runs (§9.2 amendment): an
 * explicitly declared `protocolVersion` this face does not list fails
 * visibly with the supported list, BEFORE any admission — a mixed-version
 * client gets a negotiable answer, never a guessed interpretation.
 * Returns the parsed value or `undefined` after replying.
 */
function parse<T>(
  request: FastifyRequest,
  reply: { code: (status: number) => { send: (body: unknown) => void } },
  schema: { safeParse: (input: unknown) => { success: boolean; data?: T } },
  body: unknown
): T | undefined {
  const parsed = schema.safeParse(body);
  if (!parsed.success) {
    reply.code(400).send(invalid(request, 'Invalid sync transport request'));
    return undefined;
  }
  const declared = (parsed.data as { protocolVersion?: unknown } | undefined)?.protocolVersion;
  if (declared !== undefined) {
    if (
      typeof declared !== 'number' ||
      !SUPPORTED_SYNC_TRANSPORT_PROTOCOL_VERSIONS.includes(declared as 1)
    ) {
      reply.code(400).send({
        error: {
          code: 'sync_version_unsupported',
          message: `Sync transport protocol version ${String(declared)} is not supported`,
          supportedProtocolVersions: SUPPORTED_SYNC_TRANSPORT_PROTOCOL_VERSIONS
        }
      });
      return undefined;
    }
  }
  return parsed.data;
}

/** Refuses a scope that names a tenant/principal other than the caller's. */
function assertScopeOwnership(scope: SyncScope, caller: SyncTransportPrincipal): void {
  if (
    scope.tenantId !== caller.tenantId ||
    scope.principal.type !== caller.principal.type ||
    scope.principal.id !== caller.principal.id
  ) {
    throw new SyncError('sync_scope_mismatch', 403, 'Scope does not belong to the caller');
  }
}

/**
 * Maps SyncError/AccountClaimError onto the transport error envelope; other
 * errors propagate to the host error handler.
 */
function failWith(
  error: unknown,
  reply: { code: (status: number) => { send: (body: unknown) => void } }
): boolean {
  if (error instanceof AccountClaimError) {
    reply.code(error.status).send({ error: { code: error.code, message: error.message } });
    return true;
  }
  if (error instanceof SyncError) {
    reply.code(error.status).send({ error: { code: error.code, message: error.message } });
    return true;
  }
  return false;
}

/** Extracts the scope after schema validation + ownership check. */
function ownedScope(
  request: FastifyRequest,
  reply: { code: (status: number) => { send: (body: unknown) => void } },
  caller: SyncTransportPrincipal,
  body: unknown
): SyncScope | undefined {
  const parsed = parse(request, reply, syncScopeSchema, (body as { scope?: unknown })?.scope);
  if (parsed === undefined) return undefined;
  try {
    assertScopeOwnership(parsed, caller);
  } catch (error) {
    if (!failWith(error, reply)) throw error;
    return undefined;
  }
  return parsed;
}

// Principal attribution stays in the ledger for account claims.
const publicIntent = syncPendingIntentSchema.strip();

export function registerSyncTransportRoutes(
  app: FastifyInstance,
  options: SyncTransportOptions
): void {
  const caller = (request: FastifyRequest): SyncTransportPrincipal =>
    options.resolvePrincipal(request);

  /**
   * The service that answers a scope-bearing route, plus the authority state
   * the status face reports.
   *
   * - No selection port ⇒ the host-lifetime `service`, byte-identical to the
   *   pre-N5 behaviour (the personal-local entry keeps reading
   *   `options.syncSelection` inside its own domains).
   * - Selection port ⇒ ALWAYS the authority's answer routed through
   *   `serviceFor`. A failed read (`sync_selection_corrupt`) propagates to the
   *   route's `failWith`; there is deliberately no fallback to `service`/
   *   default_all, because that would project everything a user just narrowed.
   */
  const scopeService = async (
    principal: SyncTransportPrincipal,
    scope: SyncScope
  ): Promise<{ service: SyncService; selectionState?: SyncSelectionAuthorityState }> => {
    const selection = options.selection;
    if (selection === undefined) return { service: options.service };
    const state = await selection.authority.read({
      tenantId: principal.tenantId,
      principalType: principal.principal.type,
      principalId: principal.principal.id,
      resourceKind: scope.resourceKind
    });
    return {
      service: await selection.serviceFor(principal, scope.resourceKind, state.selection),
      selectionState: state
    };
  };

  // ---- selective sync (EC-05b) ----------------------------------------------

  app.post('/api/v1/sync/status', async (request, reply) => {
    try {
      const principal = caller(request);
      const body = parse(request, reply, syncCheckpointStatusRequestSchema, request.body);
      if (!body) return reply;
      const scope = ownedScope(request, reply, principal, { scope: body.scope });
      if (!scope) return reply;
      const { service, selectionState } = await scopeService(principal, scope);
      const result = await service.status(scope, body.checkpointId);
      return selectionState === undefined
        ? result
        : {
            ...result,
            selectionSource: selectionState.source,
            selectionRevision: selectionState.revision
          };
    } catch (error) {
      if (!failWith(error, reply)) throw error;
      return reply;
    }
  });

  app.post('/api/v1/sync/snapshot/page', async (request, reply) => {
    try {
      const principal = caller(request);
      const body = parse(request, reply, syncSnapshotPageRequestSchema, request.body);
      if (!body) return reply;
      const scope = ownedScope(request, reply, principal, { scope: body.scope });
      if (!scope) return reply;
      const { service } = await scopeService(principal, scope);
      const result = await service.snapshotPage(scope, body.cursor);
      return {
        snapshotId: result.page.snapshotId,
        items: result.page.items,
        position: result.page.position,
        highWater: result.page.highWater,
        nextCursor: result.cursor,
        complete: result.complete
      };
    } catch (error) {
      if (!failWith(error, reply)) throw error;
      return reply;
    }
  });

  app.post('/api/v1/sync/snapshot/commit-baseline', async (request, reply) => {
    try {
      const principal = caller(request);
      const body = parse(request, reply, syncCommitBaselineRequestSchema, request.body);
      if (!body) return reply;
      const scope = ownedScope(request, reply, principal, { scope: body.scope });
      if (!scope) return reply;
      const { service } = await scopeService(principal, scope);
      return {
        result: await service.commitBaseline(scope, body.checkpointId, body.cursor)
      };
    } catch (error) {
      if (!failWith(error, reply)) throw error;
      return reply;
    }
  });

  app.post('/api/v1/sync/incremental/page', async (request, reply) => {
    try {
      const principal = caller(request);
      const body = parse(request, reply, syncIncrementalPageRequestSchema, request.body);
      if (!body) return reply;
      const scope = ownedScope(request, reply, principal, { scope: body.scope });
      if (!scope) return reply;
      const { service } = await scopeService(principal, scope);
      const { page, stored } = await service.incrementalPage(scope, body.checkpointId);
      return {
        fromCursor: stored,
        changes: page.changes,
        nextCursor: page.nextCursor,
        hasMore: page.hasMore,
        highWater: page.highWater
      };
    } catch (error) {
      if (!failWith(error, reply)) throw error;
      return reply;
    }
  });

  app.post('/api/v1/sync/incremental/commit', async (request, reply) => {
    try {
      const principal = caller(request);
      const body = parse(request, reply, syncIncrementalCommitRequestSchema, request.body);
      if (!body) return reply;
      const scope = ownedScope(request, reply, principal, { scope: body.scope });
      if (!scope) return reply;
      const { service } = await scopeService(principal, scope);
      return {
        result: await service.commit(scope, body.checkpointId, body.expected, body.next)
      };
    } catch (error) {
      if (!failWith(error, reply)) throw error;
      return reply;
    }
  });

  app.post('/api/v1/sync/intents', async (request, reply) => {
    try {
      const principal = caller(request);
      const body = parse(request, reply, syncEnqueueIntentRequestSchema, request.body);
      if (!body) return reply;
      const scope = ownedScope(request, reply, principal, { scope: body.scope });
      if (!scope) return reply;
      const { service } = await scopeService(principal, scope);
      const { outcome, intent } = await service.enqueueIntent(scope, {
        requestKey: body.requestKey,
        resourceId: body.resourceId,
        operation: body.operation,
        payload: body.payload
      });
      return { outcome, intent: publicIntent.parse(intent) };
    } catch (error) {
      if (!failWith(error, reply)) throw error;
      return reply;
    }
  });

  app.post('/api/v1/sync/intents/reconnect', async (request, reply) => {
    try {
      const principal = caller(request);
      const body = parse(request, reply, syncReconnectRequestSchema, request.body);
      if (!body) return reply;
      const scope = ownedScope(request, reply, principal, { scope: body.scope });
      if (!scope) return reply;
      const { service } = await scopeService(principal, scope);
      const { decision, intent } = await service.reconnect(scope, body.requestKey);
      return { decision, intent: intent && publicIntent.parse(intent) };
    } catch (error) {
      if (!failWith(error, reply)) throw error;
      return reply;
    }
  });

  app.post('/api/v1/sync/intents/settle', async (request, reply) => {
    try {
      const principal = caller(request);
      const body = parse(request, reply, syncSettleIntentRequestSchema, request.body);
      if (!body) return reply;
      const scope = ownedScope(request, reply, principal, { scope: body.scope });
      if (!scope) return reply;
      const { service } = await scopeService(principal, scope);
      const intent = await service.settleIntent(scope, body.requestKey, body.outcome);
      return { intent: intent && publicIntent.parse(intent) };
    } catch (error) {
      if (!failWith(error, reply)) throw error;
      return reply;
    }
  });

  app.post('/api/v1/sync/deletions', async (request, reply) => {
    try {
      const principal = caller(request);
      const body = parse(request, reply, syncRecordDeletionRequestSchema, request.body);
      if (!body) return reply;
      const scope = ownedScope(request, reply, principal, { scope: body.scope });
      if (!scope) return reply;
      const { service } = await scopeService(principal, scope);
      return await service.recordDeletion(scope, body.resourceId, body.version);
    } catch (error) {
      if (!failWith(error, reply)) throw error;
      return reply;
    }
  });

  app.post('/api/v1/sync/tombstones/sweep', async (_request, _reply) => {
    return { swept: await options.service.sweepTombstones() };
  });

  // ---- N5 cloud selection authority (ruling 2026-10-18 §四.4) ----------------
  //
  // The authenticated principal IS the scope: no body carries tenant or
  // principal. Mounted only when the host composed an authority — an absent
  // port is an honest 404, never a fake default_all write face. Responses:
  // `selection: null` = default_all; `revision` stays visible after a revoke
  // so cursors bound to the old selection rebuild.
  if (options.selection) {
    const authority = options.selection.authority;
    const authorityKey = (principal: SyncTransportPrincipal) => ({
      tenantId: principal.tenantId,
      principalType: principal.principal.type,
      principalId: principal.principal.id
    });

    app.get('/api/v1/sync/selection', async (request, reply) => {
      try {
        const principal = caller(request);
        const query = parse(request, reply, syncSelectionReadQuerySchema, request.query);
        if (!query) return reply;
        const state = await authority.read({
          ...authorityKey(principal),
          resourceKind: query.kind
        });
        return {
          kind: query.kind,
          selection: state.selection === undefined ? null : state.selection,
          source: state.source,
          revision: state.revision
        };
      } catch (error) {
        if (!failWith(error, reply)) throw error;
        return reply;
      }
    });

    app.put('/api/v1/sync/selection', async (request, reply) => {
      try {
        const principal = caller(request);
        const body = parse(request, reply, syncSelectionWriteRequestSchema, request.body);
        if (!body) return reply;
        const written = await authority.write({
          ...authorityKey(principal),
          resourceKind: body.kind,
          selection: {
            ...(body.selection.resourceIds === undefined
              ? {}
              : { resourceIds: body.selection.resourceIds }),
            ...(body.selection.workspaceIds === undefined
              ? {}
              : { workspaceIds: body.selection.workspaceIds }),
            ...(body.selection.since === undefined ? {} : { since: body.selection.since })
          },
          // Audit attribution only — identity comes from the session, never
          // from the body; ruling §3: the authenticated principal id verbatim.
          updatedBy: principal.principal.id,
          ...(body.ifRevision === undefined ? {} : { ifRevision: body.ifRevision })
        });
        return {
          kind: body.kind,
          selection: written.selection,
          source: written.source,
          revision: written.revision
        };
      } catch (error) {
        if (!failWith(error, reply)) throw error;
        return reply;
      }
    });

    app.delete('/api/v1/sync/selection', async (request, reply) => {
      try {
        const principal = caller(request);
        const body = parse(request, reply, syncSelectionRevokeRequestSchema, request.body);
        if (!body) return reply;
        const revoked = await authority.revoke({
          ...authorityKey(principal),
          resourceKind: body.kind,
          updatedBy: principal.principal.id,
          ...(body.ifRevision === undefined ? {} : { ifRevision: body.ifRevision })
        });
        // Ruling §4.4: the revoke answer is `{kind, source:'default_all',
        // revision}` — the absence of `selection` IS the default_all fact.
        return {
          kind: body.kind,
          source: revoked.source,
          revision: revoked.revision
        };
      } catch (error) {
        if (!failWith(error, reply)) throw error;
        return reply;
      }
    });
  }

  // ---- G4 claim materials (ruling a01-ruling-a02-g4-g5 §一/§二.3) -----------
  //
  // Issue binds the caller's OWN cloud account (`claim_source_unbound` when
  // the session has none); consume resolves the presented device credential
  // over the 03b seam and never trusts a body account/device. The plaintext
  // token appears only in the issuance response.
  if (options.claimMaterials) {
    app.get('/api/v1/account-claims/capabilities', async () => ({ mode: 'cloud' }));
    const materials = options.claimMaterials;
    const materialFailure = (
      error: unknown,
      reply: { code: (status: number) => { send: (body: unknown) => void } }
    ): boolean => {
      if (error instanceof AccountClaimMaterialError) {
        reply.code(error.statusCode).send({ error: { code: error.code, message: error.message } });
        return true;
      }
      return false;
    };
    const bearerDeviceKey = (request: FastifyRequest): string | null => {
      const header = request.headers.authorization;
      if (typeof header !== 'string' || !header.startsWith('Bearer ')) return null;
      const key = header.slice('Bearer '.length).trim();
      return key.length > 0 ? key : null;
    };

    app.post('/api/v1/account-claims/materials', async (request, reply) => {
      try {
        const principal = caller(request);
        const body = parse(request, reply, accountClaimMaterialIssueRequestSchema, request.body);
        if (!body) return reply;
        if (principal.accountId === undefined) {
          reply.code(403).send({
            error: {
              code: 'claim_source_unbound',
              message: 'The authenticated principal names no account to issue a claim material for'
            }
          });
          return reply;
        }
        return await materials.store.issue({
          accountId: principal.accountId,
          tenantId: principal.tenantId,
          attestation: body.attestation
        });
      } catch (error) {
        if (materialFailure(error, reply)) return reply;
        if (!failWith(error, reply)) throw error;
        return reply;
      }
    });

    app.post('/api/v1/account-claims/materials/:materialId/consume', async (request, reply) => {
      try {
        const body = parse(request, reply, accountClaimMaterialConsumeRequestSchema, request.body);
        if (!body) return reply;
        const { materialId } = request.params as { materialId: string };
        const deviceKey = bearerDeviceKey(request);
        if (deviceKey === null) {
          reply.code(401).send({
            error: {
              code: 'claim_material_invalid',
              message: 'Claim material consumption requires a paired device credential'
            }
          });
          return reply;
        }
        const device = await materials.devices.resolveDevicePrincipal({ deviceKey });
        if (device === null) {
          // Unknown/blocked/expired credential: the same answer as a wrong
          // token — no existence oracle over device credentials.
          reply.code(403).send({
            error: {
              code: 'claim_material_unknown',
              message: 'No claim material matches this request'
            }
          });
          return reply;
        }
        const outcome = await materials.store.consume({
          materialId,
          accountId: device.accountId,
          deviceId: device.deviceId,
          token: body.token
        });
        if (outcome.kind === 'refused') {
          reply.code(403).send({
            error: {
              code: outcome.reason,
              message:
                outcome.reason === 'claim_material_expired'
                  ? 'Claim material expired; issue a fresh one'
                  : 'No claim material matches this request'
            }
          });
          return reply;
        }
        return { kind: outcome.kind, material: outcome.material };
      } catch (error) {
        if (materialFailure(error, reply)) return reply;
        if (!failWith(error, reply)) throw error;
        return reply;
      }
    });
  }

  app.post('/api/v1/sync/conflicts/resolve', async (request, reply) => {
    try {
      const body = parse(request, reply, syncResolveConflictRequestSchema, request.body);
      if (!body) return reply;
      return await options.service.resolveConflict(body.resourceKind, {
        resourceId: body.resourceId,
        baseVersion: body.baseVersion,
        localVersion: body.localVersion,
        remoteVersion: body.remoteVersion
      });
    } catch (error) {
      if (!failWith(error, reply)) throw error;
      return reply;
    }
  });

  if (options.status) {
    const viewer = options.status;
    app.post('/api/v1/sync/status-view', async (request, reply) => {
      try {
        const principal = caller(request);
        const body = parse(request, reply, syncStatusViewRequestSchema, request.body);
        if (!body) return reply;
        const scope = ownedScope(request, reply, principal, { scope: body.scope });
        if (!scope) return reply;
        return await viewer.describe({
          scope,
          checkpoints: body.checkpoints.map((checkpoint) => ({
            id: checkpoint.id,
            ...(checkpoint.resourceId === undefined ? {} : { resourceId: checkpoint.resourceId }),
            ...(checkpoint.lastSeen === undefined
              ? {}
              : { lastSeen: new Date(checkpoint.lastSeen) })
          })),
          ...(body.handoffs === undefined ? {} : { handoffs: body.handoffs }),
          ...(body.limit === undefined ? {} : { limit: body.limit })
        });
      } catch (error) {
        if (!failWith(error, reply)) throw error;
        return reply;
      }
    });
  }

  // ---- authority handoff (EC-05c) ---------------------------------------------

  const recordOf = async (
    transferId: string,
    reply: { code: (status: number) => { send: (body: unknown) => void } },
    tenantId: string
  ) => {
    const record = await options.handoffStore.read(transferId);
    if (!record) {
      reply.code(404).send({ error: { code: 'sync_not_found', message: 'Transfer not found' } });
      return null;
    }
    if (record.tenantId !== tenantId) {
      // Existence of another tenant's transfer is never disclosed.
      reply.code(404).send({ error: { code: 'sync_not_found', message: 'Transfer not found' } });
      return null;
    }
    return record;
  };

  app.post('/api/v1/handoffs', async (request, reply) => {
    try {
      const principal = caller(request);
      const body = parse(request, reply, handoffCreateRequestSchema, request.body);
      if (!body) return reply;
      if (body.tenantId !== principal.tenantId)
        throw new SyncError('sync_scope_mismatch', 403, 'Transfer tenant is not the caller');
      return await options.service.requestHandoff(body);
    } catch (error) {
      if (!failWith(error, reply)) throw error;
      return reply;
    }
  });

  app.get('/api/v1/handoffs/:transferId', async (request, reply) => {
    const principal = caller(request);
    const { transferId } = request.params as { transferId: string };
    const record = await recordOf(transferId, reply, principal.tenantId);
    if (!record) return;
    return record;
  });

  app.get('/api/v1/handoffs/by-resource/:resourceKind/:resourceId', async (request) => {
    const principal = caller(request);
    const params = handoffResourceKindSchema.safeParse(
      (request.params as { resourceKind: unknown }).resourceKind
    );
    if (!params.success) throw new SyncError('sync_not_found', 404, 'Unknown resource kind');
    const { resourceId } = request.params as { resourceId: string };
    return await options.handoffStore.listByResource(principal.tenantId, params.data, resourceId);
  });

  const phaseStep = (path: string, step: (transferId: string) => Promise<unknown>): void => {
    app.post(`/api/v1/handoffs/:transferId/${path}`, async (request, reply) => {
      try {
        const principal = caller(request);
        const { transferId } = request.params as { transferId: string };
        const record = await recordOf(transferId, reply, principal.tenantId);
        if (!record) return;
        return await step(transferId);
      } catch (error) {
        if (!failWith(error, reply)) throw error;
        return reply;
      }
    });
  };

  phaseStep('validate', (transferId) => options.service.validateHandoff(transferId));
  phaseStep('freeze', (transferId) => options.service.freezeHandoff(transferId));
  phaseStep('prepare', (transferId) => options.service.prepareHandoff(transferId));
  phaseStep('complete', (transferId) => options.service.completeHandoff(transferId));

  app.post('/api/v1/handoffs/:transferId/snapshot-ready', async (request, reply) => {
    try {
      const principal = caller(request);
      const { transferId } = request.params as { transferId: string };
      const record = await recordOf(transferId, reply, principal.tenantId);
      if (!record) return;
      const body = parse(request, reply, handoffSnapshotReadyRequestSchema, request.body);
      if (!body) return reply;
      return await options.service.snapshotReady(transferId, {
        ...body,
        manifest: {
          ...body.manifest,
          pendingIntents: body.manifest.pendingIntents.map(
            ({ authorizationGeneration, settled, ...intent }) => ({
              ...intent,
              ...(authorizationGeneration === undefined ? {} : { authorizationGeneration }),
              ...(settled === undefined ? {} : { settled })
            })
          ),
          entries: body.manifest.entries.map(({ note, ...entry }) => ({
            ...entry,
            ...(note === undefined ? {} : { note })
          }))
        }
      });
    } catch (error) {
      if (!failWith(error, reply)) throw error;
      return reply;
    }
  });

  app.post('/api/v1/handoffs/:transferId/seal', async (request, reply) => {
    try {
      const principal = caller(request);
      const { transferId } = request.params as { transferId: string };
      const record = await recordOf(transferId, reply, principal.tenantId);
      if (!record) return;
      return await options.service.sealHandoff(transferId);
    } catch (error) {
      if (!failWith(error, reply)) throw error;
      return reply;
    }
  });

  app.get('/api/v1/handoffs/:transferId/proof', async (request, reply) => {
    try {
      const principal = caller(request);
      const { transferId } = request.params as { transferId: string };
      const record = await recordOf(transferId, reply, principal.tenantId);
      if (!record) return;
      return await options.service.handoffProof(transferId);
    } catch (error) {
      if (!failWith(error, reply)) throw error;
      return reply;
    }
  });

  app.post('/api/v1/handoffs/:transferId/activate', async (request, reply) => {
    try {
      const principal = caller(request);
      const { transferId } = request.params as { transferId: string };
      const record = await recordOf(transferId, reply, principal.tenantId);
      if (!record) return;
      const body = parse(request, reply, handoffActivateRequestSchema, request.body);
      if (!body) return reply;
      return await options.service.activateHandoff(transferId, body.proof);
    } catch (error) {
      if (!failWith(error, reply)) throw error;
      return reply;
    }
  });

  app.post('/api/v1/handoffs/:transferId/abort', async (request, reply) => {
    try {
      const principal = caller(request);
      const { transferId } = request.params as { transferId: string };
      const record = await recordOf(transferId, reply, principal.tenantId);
      if (!record) return;
      const body = parse(request, reply, handoffAbortRequestSchema, request.body);
      if (!body) return reply;
      return await options.service.abortHandoff(transferId, body.reason);
    } catch (error) {
      if (!failWith(error, reply)) throw error;
      return reply;
    }
  });

  app.post('/api/v1/handoffs/:transferId/freeze-timeout', async (request, reply) => {
    try {
      const principal = caller(request);
      const { transferId } = request.params as { transferId: string };
      const record = await recordOf(transferId, reply, principal.tenantId);
      if (!record) return;
      const body = parse(request, reply, handoffFreezeTimeoutRequestSchema, request.body);
      if (!body) return reply;
      return await options.service.freezeTimeout(transferId, body.afterMs);
    } catch (error) {
      if (!failWith(error, reply)) throw error;
      return reply;
    }
  });

  app.post('/api/v1/handoffs/restore-inspection', async (request, reply) => {
    try {
      const principal = caller(request);
      const body = parse(request, reply, handoffRestoreInspectionRequestSchema, request.body);
      if (!body) return reply;
      return await options.service.inspectRestore(
        principal.tenantId,
        body.resourceKind,
        body.resourceId
      );
    } catch (error) {
      if (!failWith(error, reply)) throw error;
      return reply;
    }
  });

  // ---- account claim -----------------------------------------------------------

  if (options.claims) {
    const claims = options.claims;
    /**
     * Hole (a) of A03's static audit: `from` is the caller's OWN account or
     * the route refuses — a same-tenant principal never plans or executes a
     * claim over someone else's account (model preferences, checkpoints,
     * offline intents are all movable by a claim).
     */
    const bindFrom = (
      from: { principal: { type: string; id: string }; accountId: string },
      callerPrincipal: SyncTransportPrincipal,
      reply: { code: (status: number) => { send: (body: unknown) => void } },
      requestId: string
    ): boolean => {
      // An accountless principal cannot OWN a claim source — refusing here
      // (A03 static audit hole c) closes the "return true" pass-through that
      // let a user/device principal plan or execute a claim over ANY `from`
      // account on hosts whose resolver stopped at the session.
      if (callerPrincipal.accountId === undefined) {
        reply.code(403).send({
          error: {
            code: 'claim_source_unbound',
            message:
              'Authenticated principal is not bound to an account; claims need the caller own account',
            requestId
          }
        });
        return false;
      }
      if (
        from.accountId === callerPrincipal.accountId &&
        from.principal.id === callerPrincipal.principal.id &&
        from.principal.type === callerPrincipal.principal.type
      )
        return true;
      reply.code(403).send({
        error: {
          code: 'claim_source_not_caller',
          message: 'Claim source account is not the authenticated caller',
          requestId
        }
      });
      return false;
    };
    app.post('/api/v1/account-claims/plan', async (request, reply) => {
      try {
        if (claims.serverControlled)
          return reply.code(403).send({ error: { code: 'claim_verified_material_required' } });
        const principal = caller(request);
        const body = parse(request, reply, accountClaimPlanRequestSchema, request.body);
        if (!body) return reply;
        if (body.tenantId !== principal.tenantId)
          throw new SyncError('sync_scope_mismatch', 403, 'Claim tenant is not the caller');
        if (!bindFrom(body.from, principal, reply, request.id)) return;
        // Hole (b): the same-human fact is SERVER-VERIFIED or the plan
        // refuses. The proof face binds the caller's principal to the
        // remote attestation — the body flag is overwritten on proof and
        // never trusted otherwise (no client self-attestation plans).
        if (!claims.proofs) {
          return {
            status: 'refused',
            reason: 'account_claim_unproven',
            blockers: ['proofs_not_composed']
          };
        }
        if (!body.remote) {
          return {
            status: 'refused',
            reason: 'account_claim_unproven',
            blockers: ['remote_attestation_missing']
          };
        }
        const verification = await claims.proofs.verifySameHumanForPrincipal({
          tenantId: principal.tenantId,
          // The proof binds to the CALLER'S OWN account (bindFrom already
          // proved it is `from.accountId`): A02's port speaks the account
          // principal kind, and the route derives it from the authenticated
          // session — never from the body.
          principal: { type: 'account', id: body.from.accountId },
          remote: body.remote
        });
        if (!verification.provenSameHuman) {
          return {
            status: 'refused',
            reason: verification.reason ?? 'account_claim_unproven',
            blockers: ['same_human_unproven']
          };
        }
        // Hole (d) of A03's second audit: the supersede-intent enumeration
        // is SERVER-DERIVED through the principal-filtered port — a body
        // that under-reports the source's open intents must never plan a
        // "complete" claim (the omitted writes would stay live under the
        // superseded identity). Without the face, planning is refused
        // fail-closed; the request DTO carries no `openIntents` at all.
        if (!claims.intents) {
          return {
            status: 'refused',
            reason: 'open_intents_not_composed',
            blockers: ['open_intents_not_composed']
          };
        }
        const openIntents = await claims.intents.listOpenIntents(
          principal.tenantId,
          OPEN_INTENTS_PLAN_LIMIT,
          body.from.principal
        );
        if (openIntents.length >= OPEN_INTENTS_PLAN_LIMIT) {
          // A full page cannot prove the enumeration ended — planning over
          // a possibly-truncated list is the under-report hole again, so it
          // refuses loudly until the backlog drains (fail-closed).
          return {
            status: 'refused',
            reason: 'open_intents_overflow',
            blockers: ['open_intents_overflow']
          };
        }
        // Same server-side derivation for checkpoints (A03's listCursors):
        // the body's checkpoint list is never a planner input, and a full
        // page refuses with the same fail-closed rule.
        const cursors = await claims.intents.listCursors(
          principal.tenantId,
          body.from.principal,
          OPEN_CHECKPOINTS_PLAN_LIMIT
        );
        if (cursors.length >= OPEN_CHECKPOINTS_PLAN_LIMIT) {
          return {
            status: 'refused',
            reason: 'open_checkpoints_overflow',
            blockers: ['open_checkpoints_overflow']
          };
        }
        const checkpoints = cursors.map((cursor) => ({
          checkpointId: cursor.checkpointId,
          resourceKind: cursor.resourceKind,
          resourceId: cursor.resourceId
        }));
        const planned = planAccountClaim({
          tenantId: body.tenantId,
          from: body.from,
          to: body.to,
          provenSameHuman: true,
          checkpoints,
          openIntents,
          fromPreference: body.fromPreference,
          toPreference: body.toPreference,
          createdAt: body.createdAt
        });
        if (planned.status === 'refused') return planned;
        // Persist at PLANNING time: `/execute` runs only server-planned
        // shapes read back from this store, so the plan a client may echo
        // must already be durable here (idempotent by digest — planId
        // embeds it, so an `exists` hit is the same shape by construction).
        await claims.store.create(planned.plan);
        return planned;
      } catch (error) {
        if (!failWith(error, reply)) throw error;
        return reply;
      }
    });

    app.post('/api/v1/account-claims/execute', async (request, reply) => {
      try {
        if (claims.serverControlled)
          return reply.code(403).send({ error: { code: 'claim_verified_material_required' } });
        const principal = caller(request);
        const body = parse(request, reply, accountClaimExecuteRequestSchema, request.body);
        if (!body) return reply;
        // G4-1 (ruling 2026-10-18): a host with NO claim authorizer must
        // refuse control-bearing execution BEFORE any read — the old shape
        // silently skipped the identity-merge step and ran the sync-domain
        // steps anyway (fail-open). The guard sits after validation and
        // before `store.read`: zero executor calls, zero sync writes, and
        // the plan is not even read back.
        if (body.claimControl !== undefined && claims.authorizer === undefined) {
          reply.code(403).send({
            error: {
              code: 'claim_control_unsupported',
              message: 'This host has no claim authorizer; claimControl cannot be executed'
            }
          });
          return;
        }
        // Hole (e) of A03's second audit: execution runs the plan THIS
        // SERVER planned — read back from the durable plan store and verify
        // the caller's echo against it. A client-fabricated plan (any
        // shape, someone else's steps) never executes, even with a copied
        // planId: the digest is over the canonical plan body, and the
        // STORED plan is what reaches the executor.
        const stored = await claims.store.read(body.plan.planId);
        if (!stored || stored.tenantId !== principal.tenantId) {
          // Existence of another tenant's plan is never disclosed.
          reply
            .code(404)
            .send({ error: { code: 'sync_not_found', message: 'Claim plan not found' } });
          return;
        }
        if (stored.digest !== body.plan.digest) {
          throw new SyncError(
            'claim_plan_shape_mismatch',
            409,
            'Claim plan echo does not match the server-planned shape'
          );
        }
        if (!bindFrom(stored.from, principal, reply, request.id)) return;
        // The §10 chain's third call, when the host composed A02's
        // authorizer AND the caller brought control proofs: the identity
        // merge is driven FIRST over the same ledger — a refused
        // authorization never reaches the sync-domain steps.
        if (body.claimControl && claims.authorizer) {
          const outcome = await claims.authorizer.authorizeClaim({
            localToken: body.claimControl.localToken,
            remoteToken: body.claimControl.remoteToken,
            remote: body.claimControl.remote,
            survivor: body.claimControl.survivor
          });
          if (outcome.kind === 'unresolvable') {
            // G4-2: the remote proof could not be
            // resolved BEFORE authorization completed — semantically distinct
            // from a judged refusal, and never a silent pass-through to the
            // sync-domain steps.
            reply.code(403).send({
              error: {
                code: 'claim_remote_proof_unresolvable',
                message: `Claim remote proof unresolvable: ${outcome.reason ?? 'unspecified'}`,
                reason: outcome.reason ?? 'unspecified',
                requestId: request.id
              }
            });
            return;
          }
          if (outcome.kind === 'refused') {
            reply.code(403).send({
              error: {
                code: 'claim_authorization_refused',
                message: `Claim authorization refused: ${outcome.reason ?? 'unspecified'}`,
                reason: outcome.reason ?? 'unspecified',
                requestId: request.id
              }
            });
            return;
          }
        }
        return await claims.executor.execute(stored);
      } catch (error) {
        if (!failWith(error, reply)) throw error;
        return reply;
      }
    });

    app.get('/api/v1/account-claims/:planId', async (request, reply) => {
      const principal = caller(request);
      const { planId } = request.params as { planId: string };
      const plan = await claims.store.read(planId);
      if (!plan || plan.tenantId !== principal.tenantId) {
        reply
          .code(404)
          .send({ error: { code: 'sync_not_found', message: 'Claim plan not found' } });
        return;
      }
      return { plan, receipts: await claims.store.listReceipts(planId) };
    });
  }
}

/**
 * Cloud-exit plan route (EC-05/S14, interfaces.md §9.5). Mounted separately
 * from the sync transport factory because its service composition arrives on
 * its own schedule: the facts port is A01's composite over A02's identity
 * exit policy, A04's running-work counts and A03's resource listing.
 *
 * The route only READS: it computes the descriptive plan for the caller's own
 * tenant and serializes it through the frozen contracts DTO. A facts port
 * that cannot answer rejects inside the service; that refusal is surfaced as
 * `exit_facts_unreadable` — the plan never renders from partial facts.
 */
export interface CloudExitRouteOptions {
  readonly service: CloudExitService;
  readonly resolvePrincipal: (request: FastifyRequest) => SyncTransportPrincipal;
}

export function registerCloudExitPlanRoute(
  app: FastifyInstance,
  options: CloudExitRouteOptions
): void {
  app.post('/api/v1/sync/exit-plan', async (request, reply) => {
    const principal = options.resolvePrincipal(request);
    const parsed = parse(request, reply, cloudExitPlanRequestSchema, request.body);
    if (parsed === undefined) return;
    if (parsed.tenantId !== principal.tenantId) {
      reply
        .code(403)
        .send({ error: { code: 'sync_scope_mismatch', message: 'Exit tenant is not the caller' } });
      return;
    }
    try {
      return {
        plan: await options.service.plan(principal.tenantId),
        // A01 ruling 2026-10-18: name what this wave does NOT
        // enumerate instead of rendering an empty list that reads as "no
        // documents to exit". Static composition fact of this transport.
        uncovered: [
          { domain: 'document', reason: 'not_enumerated_this_wave' },
          { domain: 'memory', reason: 'not_enumerated_this_wave' }
        ],
        // The document domain's count boundary rides BESIDE the plan (A03's
        // slice, A01 wiring step ③): the service always answers — a real
        // tenant count when the host supplied the projection, unknown (null,
        // never zero) when it did not. Review must not approve a deletion
        // plan while cloud documents stay unaccounted.
        documentBoundary: await options.service.documentBoundary(principal.tenantId)
      };
    } catch (error) {
      if (failWith(error, reply)) return;
      reply.code(503).send({
        error: {
          code: 'exit_facts_unreadable',
          message: error instanceof Error ? error.message : 'Exit facts could not be read'
        }
      });
    }
  });
}
