import { defineTable, type EngineValue, type StorageEngine } from '@keeco/storage/driver';
import type { AkoCandidate, AkoReport, AkoSuite, SkillUpgradeRequest } from './types.js';

export interface AkoStore {
  saveSuite(suite: AkoSuite): Promise<void>;
  getSuite(tenantId: string, id: string): Promise<AkoSuite | null>;
  saveCandidate(candidate: AkoCandidate): Promise<void>;
  getCandidate(tenantId: string, id: string): Promise<AkoCandidate | null>;
  saveReport(report: AkoReport): Promise<void>;
  getReport(tenantId: string, id: string): Promise<AkoReport | null>;
  listReports(tenantId: string, candidateId: string): Promise<AkoReport[]>;
  saveUpgrade(request: SkillUpgradeRequest): Promise<SkillUpgradeRequest>;
  getUpgrade(tenantId: string, id: string): Promise<SkillUpgradeRequest | null>;
  decideUpgrade(input: UpgradeDecision): Promise<SkillUpgradeRequest | null>;
  claimUpgrade(input: UpgradeClaim): Promise<SkillUpgradeRequest | null>;
  finishUpgrade(input: UpgradeFinish): Promise<SkillUpgradeRequest | null>;
}

interface UpgradeDecision {
  tenantId: string;
  id: string;
  decidedBy: string;
  status: 'approved' | 'rejected';
  decidedAt: string;
}
interface UpgradeClaim {
  tenantId: string;
  id: string;
  now: string;
  leaseUntil: string;
  claimId: string;
}
interface UpgradeFinish {
  tenantId: string;
  id: string;
  claimId: string;
  status: 'published' | 'failed';
  revisionId?: string;
}

/** Each transition returns the next request, or null when the current one does not admit it. */
function decided(current: SkillUpgradeRequest, input: UpgradeDecision): SkillUpgradeRequest | null {
  return current.status === 'pending'
    ? {
        ...current,
        status: input.status,
        decidedBy: input.decidedBy,
        decidedAt: input.decidedAt
      }
    : null;
}

function claimed(current: SkillUpgradeRequest, input: UpgradeClaim): SkillUpgradeRequest | null {
  const expired =
    current.status === 'publishing' &&
    current.promotionLeaseUntil !== null &&
    Date.parse(current.promotionLeaseUntil) <= Date.parse(input.now);
  return current.status === 'approved' || expired
    ? {
        ...current,
        status: 'publishing',
        promotionLeaseUntil: input.leaseUntil,
        promotionClaimId: input.claimId
      }
    : null;
}

function finished(current: SkillUpgradeRequest, input: UpgradeFinish): SkillUpgradeRequest | null {
  return current.status === 'publishing' && current.promotionClaimId === input.claimId
    ? {
        ...current,
        status: input.status,
        promotionLeaseUntil: null,
        promotionClaimId: null,
        revisionId: input.revisionId ?? null
      }
    : null;
}

export class InMemoryAkoStore implements AkoStore {
  private readonly suites = new Map<string, AkoSuite>();
  private readonly candidates = new Map<string, AkoCandidate>();
  private readonly reports = new Map<string, AkoReport>();
  private readonly upgrades = new Map<string, SkillUpgradeRequest>();
  private key(tenantId: string, id: string): string {
    return `${tenantId}:${id}`;
  }
  async saveSuite(suite: AkoSuite): Promise<void> {
    this.suites.set(this.key(suite.tenantId, suite.id), structuredClone(suite));
  }
  async getSuite(tenantId: string, id: string): Promise<AkoSuite | null> {
    return structuredClone(this.suites.get(this.key(tenantId, id)) ?? null);
  }
  async saveCandidate(candidate: AkoCandidate): Promise<void> {
    this.candidates.set(this.key(candidate.tenantId, candidate.id), structuredClone(candidate));
  }
  async getCandidate(tenantId: string, id: string): Promise<AkoCandidate | null> {
    return structuredClone(this.candidates.get(this.key(tenantId, id)) ?? null);
  }
  async saveReport(report: AkoReport): Promise<void> {
    this.reports.set(this.key(report.tenantId, report.id), structuredClone(report));
  }
  async getReport(tenantId: string, id: string): Promise<AkoReport | null> {
    return structuredClone(this.reports.get(this.key(tenantId, id)) ?? null);
  }
  async listReports(tenantId: string, candidateId: string): Promise<AkoReport[]> {
    return [...this.reports.values()]
      .filter((row) => row.tenantId === tenantId && row.candidateId === candidateId)
      .sort(
        (left, right) =>
          right.createdAt.localeCompare(left.createdAt) || right.id.localeCompare(left.id)
      )
      .map((row) => structuredClone(row));
  }
  async saveUpgrade(request: SkillUpgradeRequest): Promise<SkillUpgradeRequest> {
    const key = this.key(request.tenantId, request.id);
    const existing = this.upgrades.get(key);
    if (existing) return structuredClone(existing);
    this.upgrades.set(key, structuredClone(request));
    return structuredClone(request);
  }
  async getUpgrade(tenantId: string, id: string): Promise<SkillUpgradeRequest | null> {
    return structuredClone(this.upgrades.get(this.key(tenantId, id)) ?? null);
  }
  async decideUpgrade(input: UpgradeDecision): Promise<SkillUpgradeRequest | null> {
    return this.transition(input, (current) => decided(current, input));
  }
  async finishUpgrade(input: UpgradeFinish): Promise<SkillUpgradeRequest | null> {
    return this.transition(input, (current) => finished(current, input));
  }
  async claimUpgrade(input: UpgradeClaim): Promise<SkillUpgradeRequest | null> {
    return this.transition(input, (current) => claimed(current, input));
  }
  private transition(
    input: { tenantId: string; id: string },
    apply: (current: SkillUpgradeRequest) => SkillUpgradeRequest | null
  ): SkillUpgradeRequest | null {
    const key = this.key(input.tenantId, input.id);
    const current = this.upgrades.get(key);
    if (!current) return null;
    const next = apply(current);
    if (next) this.upgrades.set(key, next);
    return structuredClone(next ?? current);
  }
}

const record = {
  tenant_id: { type: 'text' },
  id: { type: 'text' },
  body: { type: 'json' },
  created_at: { type: 'timestamp' }
} as const;

export const akoSuitesTable = defineTable({
  name: 'ako_suites',
  columns: { ...record, created_by: { type: 'text', nullable: true } },
  unique: [['tenant_id', 'id']],
  indexes: [{ name: 'ako_suites_creator', columns: ['tenant_id', 'created_by', 'created_at'] }]
});

export const akoCandidatesTable = defineTable({
  name: 'ako_candidates',
  columns: record,
  unique: [['tenant_id', 'id']]
});

export const akoReportsTable = defineTable({
  name: 'ako_reports',
  columns: { ...record, candidate_id: { type: 'text' } },
  unique: [['tenant_id', 'id']],
  indexes: [{ name: 'ako_reports_candidate', columns: ['tenant_id', 'candidate_id', 'created_at'] }]
});

export const skillUpgradeRequestsTable = defineTable({
  name: 'skill_upgrade_requests',
  columns: {
    ...record,
    session_id: { type: 'text', nullable: true },
    requested_by: { type: 'text' },
    report_id: { type: 'text' },
    status: { type: 'text' },
    promotion_lease_until: { type: 'timestamp', nullable: true },
    promotion_claim_id: { type: 'text', nullable: true }
  },
  unique: [['tenant_id', 'id']]
});

const decode = <T>(row: Record<string, EngineValue> | undefined): T | null =>
  row ? (JSON.parse(String(row['body'])) as T) : null;

/**
 * Every read is scoped by tenant. An upgrade moves between states only by a
 * compare-and-swap on the `status` and `promotion_claim_id` it was decided
 * from, so a concurrent decision, claim or finish is never overwritten: every
 * claim mints a new claim id, so that pair names one state of the request.
 */
export class SqlAkoStore implements AkoStore {
  constructor(private readonly engine: StorageEngine) {}

  private async get<T>(table: string, tenantId: string, id: string): Promise<T | null> {
    const { rows } = await this.engine.query(
      `SELECT body FROM ${table} WHERE tenant_id=? AND id=?`,
      [tenantId, id]
    );
    return decode<T>(rows[0]);
  }

  async saveSuite(suite: AkoSuite): Promise<void> {
    await this.engine.query(
      'INSERT INTO ako_suites (tenant_id,id,body,created_at,created_by) VALUES (?,?,?,?,?)',
      [suite.tenantId, suite.id, JSON.stringify(suite), suite.createdAt, suite.createdBy]
    );
  }
  getSuite(tenantId: string, id: string): Promise<AkoSuite | null> {
    return this.get('ako_suites', tenantId, id);
  }
  async listSuites(tenantId: string, userId: string): Promise<AkoSuite[]> {
    const { rows } = await this.engine.query(
      'SELECT body FROM ako_suites WHERE tenant_id=? AND created_by=? ORDER BY created_at DESC,id DESC LIMIT 100',
      [tenantId, userId]
    );
    return rows.map((row) => decode<AkoSuite>(row)!);
  }
  async saveCandidate(candidate: AkoCandidate): Promise<void> {
    await this.engine.query(
      'INSERT INTO ako_candidates (tenant_id,id,body,created_at) VALUES (?,?,?,?)',
      [candidate.tenantId, candidate.id, JSON.stringify(candidate), candidate.createdAt]
    );
  }
  getCandidate(tenantId: string, id: string): Promise<AkoCandidate | null> {
    return this.get('ako_candidates', tenantId, id);
  }
  async saveReport(report: AkoReport): Promise<void> {
    await this.engine.query(
      'INSERT INTO ako_reports (tenant_id,id,candidate_id,body,created_at) VALUES (?,?,?,?,?)',
      [report.tenantId, report.id, report.candidateId, JSON.stringify(report), report.createdAt]
    );
  }
  getReport(tenantId: string, id: string): Promise<AkoReport | null> {
    return this.get('ako_reports', tenantId, id);
  }
  async listReports(tenantId: string, candidateId: string): Promise<AkoReport[]> {
    const { rows } = await this.engine.query(
      'SELECT body FROM ako_reports WHERE tenant_id=? AND candidate_id=? ORDER BY created_at DESC,id DESC LIMIT 100',
      [tenantId, candidateId]
    );
    return rows.map((row) => decode<AkoReport>(row)!);
  }

  async saveUpgrade(request: SkillUpgradeRequest): Promise<SkillUpgradeRequest> {
    const [, saved] = await this.engine.transaction([
      {
        sql: `INSERT INTO skill_upgrade_requests
                (tenant_id,id,session_id,requested_by,report_id,status,promotion_lease_until,promotion_claim_id,body,created_at)
              VALUES (?,?,?,?,?,?,?,?,?,?) ON CONFLICT (tenant_id,id) DO NOTHING`,
        params: [
          request.tenantId,
          request.id,
          request.sessionId,
          request.requestedBy,
          request.reportId,
          request.status,
          request.promotionLeaseUntil,
          request.promotionClaimId,
          JSON.stringify(request),
          request.createdAt
        ]
      },
      {
        sql: 'SELECT body FROM skill_upgrade_requests WHERE tenant_id=? AND id=?',
        params: [request.tenantId, request.id]
      }
    ]);
    return decode<SkillUpgradeRequest>(saved!.rows[0])!;
  }
  getUpgrade(tenantId: string, id: string): Promise<SkillUpgradeRequest | null> {
    return this.get('skill_upgrade_requests', tenantId, id);
  }
  decideUpgrade(input: UpgradeDecision): Promise<SkillUpgradeRequest | null> {
    return this.transition(input, (current) => decided(current, input));
  }
  claimUpgrade(input: UpgradeClaim): Promise<SkillUpgradeRequest | null> {
    return this.transition(input, (current) => claimed(current, input));
  }
  finishUpgrade(input: UpgradeFinish): Promise<SkillUpgradeRequest | null> {
    return this.transition(input, (current) => finished(current, input));
  }

  private async transition(
    input: { tenantId: string; id: string },
    apply: (current: SkillUpgradeRequest) => SkillUpgradeRequest | null
  ): Promise<SkillUpgradeRequest | null> {
    for (let seen: string | undefined; ;) {
      const row = (
        await this.engine.query(
          'SELECT body,status,promotion_claim_id FROM skill_upgrade_requests WHERE tenant_id=? AND id=?',
          [input.tenantId, input.id]
        )
      ).rows[0];
      const current = decode<SkillUpgradeRequest>(row);
      if (!row || !current) return null;
      const next = apply(current);
      const status = row['status'] as string;
      const claim = row['promotion_claim_id'] as string | null;
      const state = JSON.stringify([status, claim]);
      // A swap that failed on an unchanged state cannot succeed by retrying.
      if (!next || state === seen) return current;
      seen = state;
      const { changes } = await this.engine.query(
        `UPDATE skill_upgrade_requests
            SET status=?,promotion_lease_until=?,promotion_claim_id=?,body=?
          WHERE tenant_id=? AND id=? AND status=?
            AND (promotion_claim_id=? OR (promotion_claim_id IS NULL AND CAST(? AS TEXT) IS NULL))`,
        [
          next.status,
          next.promotionLeaseUntil,
          next.promotionClaimId,
          JSON.stringify(next),
          input.tenantId,
          input.id,
          status,
          claim,
          claim
        ]
      );
      if (changes === 1) return next;
    }
  }
}
