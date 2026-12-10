/**
 * EC-05/S14 exit resource enumeration (A03's half of `CloudExitFactsPort`).
 *
 * The cloud-exit planner asks three authorities for facts, and each owns only
 * its own:
 *
 *   - A03 (this file): which resources exist for the tenant, and where their
 *     AUTHORITY currently lives — derived from the EC-05c handoff records,
 *     never from a cursor, a cached copy or a caller claim;
 *   - A02: the governance class (personal vs organization, external
 *     authority), derived from tenant kind;
 *   - A04: running work per resource.
 *
 * `SqlCloudExitFacts` is that join, built from the three ports without
 * inventing any authority value; the composition root constructs it and the
 * CloudExitService consumes it. Neither class produces a governance value of
 * its own, because defaulting governance anywhere would widen an enterprise
 * policy.
 *
 * Authority rule:
 *
 *   - a live (non-aborted, non-superseded) handoff in a SEALED phase
 *     (`target-active`, `completed`) means authority already left this
 *     authority → `local`;
 *   - a live handoff before the seal means it is in transit → `shared`;
 *   - NO handoff record falls back to `defaultAuthority`, which the
 *     composition sets to `local` ONLY when the identity authority reports
 *     that this host has no cloud link at all (an unpaired host: its local
 *     copy is by definition the only authority). Without that fact the
 *     default is `cloud`, fail-closed: absence of a handoff record says
 *     nothing about where a synced resource's authority lives, and sync
 *     bookkeeping cannot prove it either — cursors are deliberately DROPPED
 *     by the account-claim steps, so "no cursor" is not "never synced".
 *
 * The planner then blocks a cloud-authoritative resource with
 * `handoff_not_started`, which is the honest answer and the only safe order:
 * hand authority over before the cloud copy is treated as deletable.
 *
 * Enumeration never silently truncates: a scan that reaches the bound throws,
 * because a short list would under-report the plan's scope and could let a
 * deletion plan pass review while resources are still unaccounted for.
 */

import type { HandoffRecord, HandoffStore } from './handoff.js';
import type { ExitAuthority, ExitResourceInput } from './exit-plan.js';
import type { SyncResourceKind } from './types.js';

export type ExitEnumerationRow = Record<string, unknown>;
export type ExitEnumerationQueryFn = (
  sql: string,
  params: readonly (string | number | null)[]
) => Promise<ExitEnumerationRow[]>;

export class ExitFactsError extends Error {
  constructor(
    readonly code: 'exit_enumeration_truncated' | 'exit_enumeration_unreadable',
    message: string
  ) {
    super(message);
    this.name = 'ExitFactsError';
  }
}

/** One enumerated resource with its authority; governance is A02's fact. */
export interface ExitResourceAuthorityFact {
  readonly resourceKind: SyncResourceKind;
  readonly resourceId: string;
  readonly authority: ExitAuthority;
  /** Present for domains that carry a byte size (artifacts). */
  readonly sizeBytes?: number;
}

export interface ExitResourceAuthorityFacts {
  listResources(tenantId: string): Promise<readonly ExitResourceAuthorityFact[]>;
  /**
   * A domain the plan does not enumerate, reported as a boundary fact beside
   * the resource list. Optional so existing hosts/fakes stay valid; an
   * absent method is treated as the unknown boundary, never as zero.
   */
  documentBoundary?(tenantId: string): Promise<ExitDocumentBoundary>;
}

export interface SqlExitResourceAuthorityOptions {
  /** $1-style for PG, ? for SQLite. */
  readonly placeholder?: (index: number) => string;
  /** Per-domain scan bound. Reaching it throws instead of truncating. */
  readonly limit?: number;
  /**
   * Authority for a resource with no live handoff record. `cloud` unless the
   * composition supplies `local` from an explicit "this host has no cloud
   * link" fact (see the header rule); never guessed from cursors.
   */
  readonly defaultAuthority?: ExitAuthority;
  /**
   * SQL for the model-config enumeration, or `false` when this host does not
   * register model-config as a sync domain at all. The default enumerates
   * every syncable catalog row with one placeholder per position; a cloud
   * composition passes `cloudModelResources`. `at(1)` is the tenant and
   * `at(2)` the scan bound (limit + 1).
   */
  readonly modelResources?: ((at: (index: number) => string) => string) | false;
  /**
   * COUNT projection for the cloud document domain, or `false`/absent when
   * this host supplies none. The default is ABSENT, which `documentBoundary()`
   * reports as unknown — never as zero. A cloud composition passes
   * `cloudDocumentPresence`; a host with no cloud document link leaves it out.
   * `at(1)` is the tenant; the statement returns one `document_count` row.
   */
  readonly documentPresence?: ((at: (index: number) => string) => string) | false;
}

const SEALED: ReadonlySet<HandoffRecord['phase']> = new Set(['target-active', 'completed']);

/** Desktop catalog projection: one row per non-deleted catalog row. */
const defaultModelResources = (at: (index: number) => string): string =>
  `SELECT id FROM (
    SELECT id, tenant_id, updated_at FROM model_providers WHERE NOT deleted
    UNION ALL
    SELECT id, tenant_id, updated_at FROM models WHERE NOT deleted
    UNION ALL
    SELECT id, tenant_id, updated_at FROM model_routes WHERE NOT deleted
    UNION ALL
    SELECT id, tenant_id, updated_at FROM model_grants WHERE NOT deleted
    UNION ALL
    SELECT id, tenant_id, created_at FROM provider_protocol_checks
  ) model_resources WHERE tenant_id=${at(1)} ORDER BY updated_at, id LIMIT ${at(2)}`;

/**
 * Cloud catalog projection. Providers, models
 * and routes are three independent tenant-owned entities and the exit PLAN is
 * not a watermark read — it needs every non-deleted row, not an `updated_at`
 * order. Hence a plain tenant-scoped UNION ALL, deterministically ordered and
 * bounded by the authority's scan limit; reaching that bound still throws
 * (never a silent short list).
 *
 * PG placeholder form (`$n`) is REQUIRED: `$1` appears once per branch, which
 * only binds correctly where an index is a name rather than a position. A
 * SQLite host (`?`) must not pass this projection; the desktop keeps the
 * default (or `false` when it registers no model domain at all).
 */
export const cloudModelResources = (at: (index: number) => string): string =>
  `SELECT id FROM (
    SELECT id FROM model_providers WHERE tenant_id=${at(1)} AND NOT deleted
    UNION ALL
    SELECT id FROM models WHERE tenant_id=${at(1)} AND NOT deleted
    UNION ALL
    SELECT id FROM model_routes WHERE tenant_id=${at(1)} AND NOT deleted
  ) AS model_resources ORDER BY id LIMIT ${at(2)}`;

/**
 * Tenant-level existence of the cloud document domain. The plan never
 * enumerates documents (see the `SqlExitResourceAuthority` header), so a
 * deletion plan would otherwise read as complete while cloud documents stay
 * unaccounted. One projection, counting DOCUMENTS (distinct owner + id), not
 * revisions: `at(1)` is the tenant. The subquery is portable across PG and
 * SQLite, so the same statement serves both hosts.
 */
export const cloudDocumentPresence = (at: (index: number) => string): string =>
  `SELECT COUNT(*) AS document_count FROM (
    SELECT DISTINCT owner_user_id, document_id FROM document_revisions
    WHERE tenant_id=${at(1)}
  ) AS documents`;

/**
 * Boundary fact for a domain the plan deliberately does not enumerate.
 * `count === null` means no projection was supplied: UNKNOWN, never zero —
 * a zero here would let an unaccounted deletion plan pass review.
 */
export interface ExitDocumentBoundary {
  readonly domain: 'document';
  readonly enumerated: false;
  readonly authority: 'cloud';
  readonly count: number | null;
  /** Renders the "not enumerated / do not approve deletion" rule for review. */
  readonly detail: string;
}

const documentDetail = (count: number | null): string => {
  if (count === null)
    return 'The document domain is not enumerated and no cloud count projection was supplied: its size is unknown, not zero. A deletion plan must not be approved until the document owner supplies its facts.';
  if (count === 0)
    return 'The document domain is not enumerated (cloud-authoritative); the cloud holds 0 documents for this tenant.';
  return `The document domain is not enumerated (cloud-authoritative); ${count} cloud document(s) exist and are not part of this plan. A deletion plan must not be approved until the document owner supplies its facts.`;
};

/** The absent-projection fact: unknown, not zero. */
export const unknownDocumentBoundary = (): ExitDocumentBoundary => ({
  domain: 'document',
  enumerated: false,
  authority: 'cloud',
  count: null,
  detail: documentDetail(null)
});

/**
 * Pure authority derivation for one resource. Records must already belong to
 * that (tenant, kind, id); aborted/superseded chains are ignored — an aborted
 * chain moved nothing, and a superseded one was replaced by its successor.
 */
export function deriveExitAuthority(
  records: readonly Pick<HandoffRecord, 'phase' | 'aborted' | 'supersededBy'>[],
  defaultAuthority: ExitAuthority = 'cloud'
): ExitAuthority {
  const live = records.filter((record) => record.aborted === null && record.supersededBy === null);
  if (live.some((record) => SEALED.has(record.phase))) return 'local';
  return live.length > 0 ? 'shared' : defaultAuthority;
}

/**
 * Enumerates the A03-owned sync domains for a tenant. `document` and `memory`
 * are deliberately not enumerated this wave (interfaces.md §9.10 b) — NOT
 * because no cloud rows could exist (the cloud document domain IS registered,
 * `document_revisions`, migration 0026), but because this host receives no
 * document authority locally, the resource identity is composite
 * `(owner_user_id, document_id)`, and the exit key is a single resourceId: a
 * tenant-wide bare-id scan would merge same-named documents from different
 * owners into a false count. Enumerating would therefore invent resources.
 * The cloud-side document domain stays cloud-authoritative; its tenant-level
 * existence is reported by `documentBoundary()` as a boundary fact so that a
 * deletion plan is never read as a complete inventory.
 */
export class SqlExitResourceAuthority implements ExitResourceAuthorityFacts {
  private readonly at: (index: number) => string;
  private readonly limit: number;
  private readonly defaultAuthority: ExitAuthority;
  private readonly modelSql: string | null;
  private readonly documentSql: string | null;

  constructor(
    private readonly query: ExitEnumerationQueryFn,
    private readonly handoffs: Pick<HandoffStore, 'listByResource'>,
    options: SqlExitResourceAuthorityOptions = {}
  ) {
    this.at = options.placeholder ?? ((index) => `$${index}`);
    this.limit = options.limit ?? 10_000;
    this.defaultAuthority = options.defaultAuthority ?? 'cloud';
    const modelResources = options.modelResources ?? defaultModelResources;
    this.modelSql = modelResources === false ? null : modelResources(this.at);
    // Unlike models there is NO host default: only a composition that can
    // actually count cloud documents passes a projection. Everything else
    // reports unknown, never zero.
    this.documentSql =
      options.documentPresence === undefined || options.documentPresence === false
        ? null
        : options.documentPresence(this.at);
  }

  async listResources(tenantId: string): Promise<readonly ExitResourceAuthorityFact[]> {
    const sessions = await this.scan(
      'session',
      `SELECT id FROM sessions
        WHERE tenant_id=${this.at(1)} AND lifecycle<>'tombstoned'
        ORDER BY updated_at, id LIMIT ${this.at(2)}`,
      tenantId
    );
    const artifacts = await this.scan(
      'artifact',
      `SELECT id,size_bytes FROM artifacts
        WHERE tenant_id=${this.at(1)} AND status<>'deleted'
        ORDER BY updated_at, id LIMIT ${this.at(2)}`,
      tenantId
    );
    const models =
      this.modelSql === null ? [] : await this.scan('model-config', this.modelSql, tenantId);

    const facts: ExitResourceAuthorityFact[] = [];
    for (const row of sessions) facts.push(await this.fact(tenantId, 'session', String(row['id'])));
    for (const row of artifacts)
      facts.push(
        await this.fact(tenantId, 'artifact', String(row['id']), sizeOf(row['size_bytes']))
      );
    for (const row of models)
      facts.push(await this.fact(tenantId, 'model-config', String(row['id'])));
    return facts;
  }

  /**
   * Reports the cloud document domain as a tenant-level boundary fact — never
   * as a resource list and never as an invented key. Without a projection the
   * size is unknown; a malformed projection is unreadable (fail-closed), so
   * the plan cannot mistake a broken count for an empty domain.
   */
  async documentBoundary(tenantId: string): Promise<ExitDocumentBoundary> {
    if (this.documentSql === null) return unknownDocumentBoundary();
    const rows = await this.query(this.documentSql, [tenantId]);
    const raw = rows[0]?.['document_count'];
    if (raw === null || raw === undefined)
      throw new ExitFactsError(
        'exit_enumeration_unreadable',
        'The document count projection returned no document_count row'
      );
    const count = Number(raw);
    if (!Number.isSafeInteger(count) || count < 0)
      throw new ExitFactsError(
        'exit_enumeration_unreadable',
        `The document count projection returned a non-count value: ${String(raw)}`
      );
    return {
      domain: 'document',
      enumerated: false,
      authority: 'cloud',
      count,
      detail: documentDetail(count)
    };
  }

  private async scan(
    kind: Exclude<SyncResourceKind, 'document' | 'memory'>,
    sql: string,
    tenantId: string
  ): Promise<ExitEnumerationRow[]> {
    const rows = await this.query(sql, [tenantId, this.limit + 1]);
    if (rows.length > this.limit)
      throw new ExitFactsError(
        'exit_enumeration_truncated',
        `More than ${this.limit} ${kind} resources; the exit plan cannot be complete`
      );
    return rows;
  }

  private async fact(
    tenantId: string,
    resourceKind: SyncResourceKind,
    resourceId: string,
    sizeBytes?: number
  ): Promise<ExitResourceAuthorityFact> {
    // Only session/artifact/document chains exist in the EC-05c store; a
    // model-config row can never have a handoff record, so it takes the
    // default directly instead of asking a store that cannot answer.
    const records =
      resourceKind === 'session' || resourceKind === 'artifact'
        ? await this.handoffs.listByResource(tenantId, resourceKind, resourceId)
        : [];
    return {
      resourceKind,
      resourceId,
      authority: deriveExitAuthority(records, this.defaultAuthority),
      ...(sizeBytes === undefined ? {} : { sizeBytes })
    };
  }
}

const sizeOf = (value: unknown): number | undefined => {
  if (value === null || value === undefined) return undefined;
  const size = Number(value);
  return Number.isFinite(size) && size >= 0 ? size : undefined;
};

/**
 * The governance class the identity authority derives for one tenant. This is
 * a STRUCTURAL mirror of A02 `TenantExitPolicy` (zero import): the policy
 * vocabulary belongs to identity, and the sync package must not depend on it.
 * Only the resulting class is consumed here — never `tenantKind`, `status` or
 * the membership list, because the exit planner classifies resources, not
 * accounts.
 */
export interface ExitGovernancePolicyFact {
  readonly governance: 'none' | 'restricted';
}

export interface ExitGovernancePolicyPort {
  /** `null` for an unknown/unreadable tenant, which blocks the plan. */
  tenantExitPolicy(tenantId: string): Promise<ExitGovernancePolicyFact | null>;
}

/** A04's running-work ledger, mirrored structurally (zero import). */
export interface RunningWorkFactsPort {
  runningWork(
    tenantId: string,
    resourceKind: SyncResourceKind,
    resourceId: string
  ): Promise<number | null>;
}

export interface SqlCloudExitFactsOptions extends SqlExitResourceAuthorityOptions {
  /** A02's identity exit policy; governance is never defaulted here. */
  readonly policy: ExitGovernancePolicyPort;
  /** A04's execution ledger; `null` counts stay `null` (unreadable ≠ zero). */
  readonly runningWork: RunningWorkFactsPort;
}

/**
 * The composite `CloudExitFactsPort` (sync/exit-service.ts) over the three
 * authorities that own its facts:
 *
 *   - resources + authority: this package's enumeration;
 *   - governance: the identity exit policy, read once per tenant and
 *     applied to every resource — the planner restricts by the TENANT's
 *     policy, so an unreadable policy blocks the whole plan;
 *   - running work: the execution ledger, passed straight through.
 *
 * The composition root constructs this one object and nothing else; no
 * authority value is invented here. `listResources` deliberately leaves
 * `runningWork` undefined so the host facade fills it per resource (a `null`
 * from the ledger then blocks, exactly as the ledger intends).
 */
export class SqlCloudExitFacts {
  private readonly authority: SqlExitResourceAuthority;

  constructor(
    query: ExitEnumerationQueryFn,
    handoffs: Pick<HandoffStore, 'listByResource'>,
    private readonly options: SqlCloudExitFactsOptions
  ) {
    this.authority = new SqlExitResourceAuthority(query, handoffs, options);
  }

  async listResources(tenantId: string): Promise<readonly ExitResourceInput[]> {
    const policy = await this.options.policy.tenantExitPolicy(tenantId);
    if (policy === null)
      throw new ExitFactsError(
        'exit_enumeration_unreadable',
        `The identity authority has no exit policy for tenant ${tenantId}`
      );
    const facts = await this.authority.listResources(tenantId);
    return facts.map((fact) => ({ ...fact, governance: policy.governance }));
  }

  runningWork(
    tenantId: string,
    resourceKind: SyncResourceKind,
    resourceId: string
  ): Promise<number | null> {
    return this.options.runningWork.runningWork(tenantId, resourceKind, resourceId);
  }

  /** The document boundary fact travels beside the plan, never inside it. */
  documentBoundary(tenantId: string): Promise<ExitDocumentBoundary> {
    return this.authority.documentBoundary(tenantId);
  }
}
