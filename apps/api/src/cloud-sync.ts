import { postgresEngine } from '@keeco/storage';
import type { FastifyInstance } from 'fastify';
import type { Pool } from 'pg';
import { createRunExitFactsPort } from '@keeco/execution-plane';
import {
  AccountClaimAuthorizer,
  AccountClaimProofs,
  AccountClaimWrites,
  AccountMergeStore,
  SqlAccountClaimMaterialStore,
  IdentityExitFacts,
  type AccountIdentityService,
  type DeviceTrustStore,
  type SqlHandoffGovernance
} from '@keeco/identity';
import { SqlClaimPreferencePort } from '@keeco/model-gateway';
import {
  AccountClaimExecutor,
  CloudExitService,
  AccountClaimStore,
  PgSessionDelegationStore,
  SqlCloudExitFacts,
  SqlSyncSelectionAuthority,
  SqlSyncStateStore,
  SyncAccountClaimPort,
  buildSyncDomains,
  cloudDocumentPresence,
  cloudModelResources,
  cloudSyncHorizon,
  createSyncRuntime,
  type SqlHandoffStore,
  type SyncDomainPort,
  type SyncResourceKind,
  type SyncSelection
} from '@keeco/plugins/sessions';
import { registerCloudExitPlanRoute, registerSyncTransportRoutes } from './sync-transport.js';

/**
 * EC-05 sync transport, cloud side (C batch, interfaces.md §9.2): the
 * PG-isomorphic stores from `@keeco/plugins/sessions` over the
 * SAME pool, mounted only when a database exists. Only domains whose PG
 * tables live here are registered (session/artifact/document);
 * model-config is NOT registered this wave — its PG projection is unruled
 * (A03 §9.3, ruling in interfaces.md §10) and the domain's table does not
 * exist here, so an unregistered kind's explicit refusal is the honest
 * answer, never an every-pull-fails registration. Memory stays unmounted —
 * no visibleScopes authority is wired yet — for the same reason. The
 * page/ack engine is a second stateless instance over the same
 * SqlSyncStateStore; every durable fact stays single-writer in that store.
 * Schema comes from migration 0274_sync_authority.sql only — these stores
 * never create it.
 */
export async function mountCloudSync(
  app: FastifyInstance,
  deps: {
    pool: Pool;
    handoffs: SqlHandoffStore;
    governance: SqlHandoffGovernance;
    deviceTrust: DeviceTrustStore | null;
    accountIdentity: AccountIdentityService | null;
    runs: Parameters<typeof createRunExitFactsPort>[0]['runs'];
  }
): Promise<void> {
  const { pool, deviceTrust, accountIdentity } = deps;
  const pgSyncState = new SqlSyncStateStore(postgresEngine(pool, { detached: true }));
  const pgHandoffs = deps.handoffs;
  const pgClaims = new AccountClaimStore(postgresEngine(pool, { detached: true }));
  const syncQuery = async (sql: string, params: readonly (string | number | null)[]) =>
    (await pool.query(sql, [...params])).rows;
  // S16 cloud proof (A03 §8 premise 2 wiring): prove the horizon at boot —
  // PostgreSQL 17+ with a finite transaction_timeout no larger than the
  // declared D (default 60s; both compose topologies run postgres:17 with
  // -c transaction_timeout=60s) — then serve the sync face with the
  // database's own clock and ISO-8601 binds. The assert is deliberately
  // NOT caught: a server that cannot bound its transactions must not boot
  // a sync face that silently claims S16.
  const horizon = await cloudSyncHorizon(syncQuery);
  // N5 (ruling 2026-10-18 §四): the cloud selection belongs to the
  // AUTHENTICATED principal, so it is stored per (tenant, principal,
  // kind) and re-read on EVERY request. Domains are rebuilt per request
  // from that answer — never reused across requests, never widened back
  // to default_all on a read failure (`sync_selection_corrupt` surfaces).
  const selectionAuthority = new SqlSyncSelectionAuthority(
    postgresEngine(pool, { detached: true })
  );
  const buildDomains = (scoped?: {
    resourceKind: SyncResourceKind;
    selection: SyncSelection | undefined;
  }): Partial<Record<SyncResourceKind, SyncDomainPort>> =>
    buildSyncDomains({
      query: syncQuery,
      placeholder: (index: number): string => `$${index}`,
      kinds: ['session', 'artifact', 'document'],
      ...(scoped === undefined || scoped.selection === undefined
        ? {}
        : { selection: { [scoped.resourceKind]: scoped.selection } }),
      ...horizon
    });
  const syncDomains = buildDomains();
  // Cloud activation governance (§10 ruling):
  // the same personal-allows / org-denies / unknown-fail-closed gate the
  // local runtime gets from its own SqlHandoffGovernance — PG identity facts
  // + the tenant's audit-row policy revision, re-verified per
  // activation, never cached. The pool structurally satisfies the
  // executor; business SQL stays in the identity adapter (S25). One
  // instance serves every request-scoped runtime: it holds no state.
  const syncGovernance = deps.governance;
  const syncRuntime = createSyncRuntime({
    state: pgSyncState,
    handoff: pgHandoffs,
    domains: syncDomains,
    governance: syncGovernance
  });
  registerSyncTransportRoutes(app, {
    service: syncRuntime.service,
    handoffStore: pgHandoffs,
    status: syncRuntime.status,
    // N5: every scope route now resolves its service through the
    // principal's stored selection. The single-tenant desktop entry does
    // NOT pass this option and keeps its constructor-time selection.
    selection: {
      authority: selectionAuthority,
      serviceFor: async (_caller, resourceKind, selection) =>
        createSyncRuntime({
          state: pgSyncState,
          handoff: pgHandoffs,
          domains: buildDomains({ resourceKind, selection }),
          governance: syncGovernance
        }).service
    },
    // G4: claim material issue (bound to the caller's own account) and
    // consume (bound to the presented device credential).
    ...(deviceTrust
      ? {
          claimMaterials: {
            store: new SqlAccountClaimMaterialStore(postgresEngine(pool, { detached: true })),
            devices: deviceTrust
          }
        }
      : {}),
    claims: {
      serverControlled: true,
      store: pgClaims,
      // §10 chain, cloud half: A02's principal-bound proof face (PG twin,
      // read-then-audit only) gates /plan server-side — the body's
      // provenSameHuman flag is overwritten by its verdict, and without
      // this face planning refuses `account_claim_unproven`.
      proofs: new AccountClaimProofs(postgresEngine(pool, { detached: true })),
      // Server-side supersede-intent enumeration (A03 second audit): the
      // same SqlSyncStateStore the service reads, principal filter
      // included — a client-under-reported intent list never plans.
      intents: pgSyncState,
      // §10 chain's third call (ruling §二.3): A02's ONE identity-side
      // claim decision over the PG twins (merge ledger 0280, claim writes,
      // proofs). Present ⇒ `/execute` drives the merge BEFORE any
      // sync-domain step; absent ⇒ the G4-1 guard refuses claimControl
      // instead of silently skipping the merge.
      ...(accountIdentity
        ? {
            authorizer: AccountClaimAuthorizer.openWith(
              new AccountClaimWrites(postgresEngine(pool, { detached: true })),
              {
                accounts: accountIdentity,
                // Live-token entry: the PG twin resolves the local token to
                // an account through the session authority (A02 2026-10-18);
                // without it every claimControl is denied before authorization.
                proofs: new AccountClaimProofs(postgresEngine(pool, { detached: true }), {
                  accounts: accountIdentity
                }),
                merge: new AccountMergeStore(
                  postgresEngine(pool, { detached: true }),
                  async (token) => {
                    const principal = await accountIdentity!.resolve(token);
                    return principal ? { accountId: principal.authentication.accountId } : null;
                  }
                )
              }
            )
          }
        : {}),
      // Claim preference port (A03 §9, wired 2026-10-18): the same pool's
      // account_model_preferences row (migration 0254) — move-preference
      // steps execute for real, same-shape rows only, never overwritten.
      executor: new AccountClaimExecutor(
        pgClaims,
        new SyncAccountClaimPort(
          pgSyncState,
          new SqlClaimPreferencePort(postgresEngine(pool, { detached: true }))
        )
      )
    },
    resolvePrincipal: (request) => {
      const principal = request.sessionPrincipal;
      if (!principal) throw new Error('Sync transport route reached without a session principal');
      return {
        tenantId: principal.user.tenantId,
        principal: { type: 'user', id: principal.user.id },
        // Claim binding (A03 static audit hole a): when the caller holds
        // an account, `from` must be it — a same-tenant principal never
        // plans or executes a claim over someone else's account.
        ...(principal.accountId === undefined ? {} : { accountId: principal.accountId })
      };
    }
  });
  // Cloud exit plan (EC-05/S14, A03 §9.5 + §9.12 recipe): the composite
  // facts over the three authorities that own them — A03's enumeration
  // (cloud model projection EXPLICIT: `cloudModelResources` over the
  // normalized `models` table, never the desktop's
  // default), A02's IdentityExitFacts policy (read-only), A04's
  // run-exit port over the REAL delegation base (PgSessionDelegationStore's own
  // countActiveResourceClaims — a null there would assert "no delegation
  // base", which is false on this host). resourceKeyOf is deliberately
  // NOT passed: mint-side resourceKeys are free-form strings
  // (sessions/tools.ts), so a `<kind>:<id>` guess would fold live claims
  // into a false zero — non-session resources answer null=unreadable and
  // the plan blocks `running_work_unverified` (A04's 2026-10-18
  // vocabulary ruling: honest block, never a guessed count) until the
  // minting side enforces the vocabulary.
  const exitFacts = new SqlCloudExitFacts(syncQuery, pgHandoffs, {
    placeholder: (index: number): string => `$${index}`,
    modelResources: cloudModelResources,
    // Document boundary count projection (A01 ruling upgrade on the (b)
    // base, A03's slice): this cloud host OWNS document_revisions
    // (migration 0026), so the tenant-level document presence is a real
    // COUNT — never an invented zero, never an enumeration (composite
    // (owner_user_id, document_id) identity keeps documents out of the
    // plan's single-string resource keys this wave).
    documentPresence: cloudDocumentPresence,
    policy: new IdentityExitFacts(postgresEngine(pool, { detached: true })),
    runningWork: createRunExitFactsPort({
      runs: deps.runs,
      delegations: new PgSessionDelegationStore(pool)
    })
  });
  registerCloudExitPlanRoute(app, {
    service: new CloudExitService({
      state: pgSyncState,
      handoffs: pgHandoffs,
      facts: exitFacts
    }),
    resolvePrincipal: (request) => {
      const principal = request.sessionPrincipal;
      if (!principal) throw new Error('Exit plan route reached without a session principal');
      return {
        tenantId: principal.user.tenantId,
        principal: { type: 'user', id: principal.user.id }
      };
    }
  });
}
