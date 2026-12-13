import { newEntityId } from '@keeco/ids';
import {
  StorageEngineError,
  defineTable,
  sqliteEngine,
  type EngineStatement,
  type EngineValue,
  type StorageEngine,
  type StorageTransaction
} from '@keeco/storage/driver';
import {
  ACCOUNT_MERGE_STEPS,
  AccountMergeError,
  type AccountMergeExecution,
  type AccountMergePlanView,
  type AccountMergePort,
  type AccountMergeProof,
  type AccountMergeResolution,
  type AccountMergeStep,
  type AccountMergeStatus
} from './account-merge.js';
import type { SqliteOwnerDatabase } from './account-store-sqlite.js';
import { applyIdentitySqliteMigrations } from './sqlite-schema.js';

/** Resolves a presented session token to its account through the account authority. */
export type AccountMergeTokenResolver = (token: string) => Promise<{ accountId: string } | null>;

export const accountMergePlansTable = defineTable({
  name: 'identity_account_merge_plans',
  columns: {
    id: { type: 'text', primaryKey: true },
    source_account_id: { type: 'text' },
    target_account_id: { type: 'text' },
    status: { type: 'text' },
    note: { type: 'text', nullable: true },
    proposed_at: { type: 'timestamp' },
    confirmed_at: { type: 'timestamp', nullable: true },
    cancelled_at: { type: 'timestamp', nullable: true },
    completed_at: { type: 'timestamp', nullable: true }
  }
});

export const accountMergeReceiptsTable = defineTable({
  name: 'identity_account_merge_receipts',
  columns: {
    plan_id: { type: 'text' },
    step: { type: 'text' },
    status: { type: 'text' },
    at: { type: 'timestamp' },
    detail: { type: 'json' }
  }
});

export const accountIdHistoryTable = defineTable({
  name: 'identity_account_id_history',
  columns: {
    old_account_id: { type: 'text', primaryKey: true },
    new_account_id: { type: 'text' },
    plan_id: { type: 'text' },
    merged_at: { type: 'timestamp' }
  }
});

type Row = Record<string, EngineValue>;
type Reader = Pick<StorageEngine, 'query'>;

interface PlanRow {
  id: string;
  source_account_id: string;
  target_account_id: string;
  status: string;
  note: string | null;
  proposed_at: string;
  confirmed_at: string | null;
  cancelled_at: string | null;
  completed_at: string | null;
}

const VIEW_COLUMNS =
  'id, source_account_id, target_account_id, status, note, proposed_at, confirmed_at, cancelled_at, completed_at';

/** Every merge write serializes on this key; the CAS guards hold against writers that do not take it. */
const MERGE_KEY = 'identity-merge';

const text = (value: EngineValue | undefined): string | null =>
  value === null || value === undefined ? null : String(value);

function planOf(row: Row): PlanRow {
  return {
    id: String(row['id']),
    source_account_id: String(row['source_account_id']),
    target_account_id: String(row['target_account_id']),
    status: String(row['status']),
    note: text(row['note']),
    proposed_at: String(row['proposed_at']),
    confirmed_at: text(row['confirmed_at']),
    cancelled_at: text(row['cancelled_at']),
    completed_at: text(row['completed_at'])
  };
}

/**
 * Plans change nothing until confirmed. Execution is receipt-per-step: each
 * receipt commits with its step, so an interrupted execution resumes from the
 * first missing receipt. Merging never combines permissions: the survivor
 * keeps exactly its own bindings.
 */
export class AccountMergeStore implements AccountMergePort {
  private readonly now: () => Date;

  constructor(
    private readonly engine: StorageEngine,
    private readonly resolveToken: AccountMergeTokenResolver,
    options: { now?: () => Date } = {}
  ) {
    this.now = options.now ?? (() => new Date());
  }

  private async accountOf(proof: AccountMergeProof): Promise<string> {
    const resolved = await this.resolveToken(proof.token);
    if (!resolved) throw new AccountMergeError('MERGE_PROOF_REQUIRED', 401);
    return resolved.accountId;
  }

  private async readPlan(planId: string, reader: Reader = this.engine): Promise<PlanRow> {
    const row = (
      await reader.query(`SELECT ${VIEW_COLUMNS} FROM identity_account_merge_plans WHERE id = ?`, [
        planId
      ])
    ).rows[0];
    if (!row) throw new AccountMergeError('MERGE_PLAN_NOT_FOUND', 404);
    return planOf(row);
  }

  private async view(plan: PlanRow): Promise<AccountMergePlanView> {
    const rows = (
      await this.engine.query(
        'SELECT step, at, detail FROM identity_account_merge_receipts WHERE plan_id = ?',
        [plan.id]
      )
    ).rows;
    const byStep = new Map(rows.map((row) => [String(row['step']), row]));
    const receipts = ACCOUNT_MERGE_STEPS.flatMap((step) => {
      const row = byStep.get(step);
      return row
        ? [
            {
              step,
              at: String(row['at']),
              detail: JSON.parse(String(row['detail'] ?? '{}')) as Record<string, unknown>
            }
          ]
        : [];
    });
    return {
      planId: plan.id,
      sourceAccountId: plan.source_account_id,
      targetAccountId: plan.target_account_id,
      status: plan.status as AccountMergeStatus,
      note: plan.note,
      proposedAt: plan.proposed_at,
      confirmedAt: plan.confirmed_at,
      cancelledAt: plan.cancelled_at,
      completedAt: plan.completed_at,
      receipts
    };
  }

  /** A state transition that lost its guard is a plan no longer in the state it was read in. */
  private async guarded(
    run: (statements: readonly EngineStatement[]) => Promise<unknown>,
    statements: readonly EngineStatement[]
  ): Promise<void> {
    try {
      await run(statements);
    } catch (error) {
      if (error instanceof StorageEngineError && error.code === 'engine_expectation_failed')
        throw new AccountMergeError('MERGE_INVALID_STATE', 409);
      throw error;
    }
  }

  private receipt(planId: string, step: AccountMergeStep, now: string, detail: unknown) {
    return {
      sql: "INSERT INTO identity_account_merge_receipts (plan_id, step, status, at, detail) VALUES (?, ?, 'done', ?, ?)",
      params: [planId, step, now, JSON.stringify(detail ?? {})]
    };
  }

  private executing(planId: string): EngineStatement {
    return {
      sql: "UPDATE identity_account_merge_plans SET status = 'executing' WHERE id = ? AND status IN ('confirmed', 'executing')",
      params: [planId],
      expectRows: 1
    };
  }

  async propose(input: {
    sourceProof: AccountMergeProof;
    targetProof: AccountMergeProof;
    note?: string;
  }): Promise<AccountMergePlanView> {
    const sourceAccountId = await this.accountOf(input.sourceProof);
    const targetAccountId = await this.accountOf(input.targetProof);
    if (sourceAccountId === targetAccountId) throw new AccountMergeError('MERGE_SAME_ACCOUNT');
    const planId = newEntityId();
    const now = this.now().toISOString();
    await this.engine.transaction([
      {
        sql: "INSERT INTO identity_account_merge_plans (id, source_account_id, target_account_id, status, note, proposed_at) VALUES (?, ?, ?, 'proposed', ?, ?)",
        params: [planId, sourceAccountId, targetAccountId, input.note ?? null, now]
      },
      {
        sql: "INSERT INTO identity_audit_log (tenant_id, actor_user_id, actor_kind, actor_subject_id, action, resource_type, resource_id, payload, created_at) VALUES ('', NULL, 'account', ?, 'account.merge.propose', 'account_merge_plan', ?, '{}', ?)",
        params: [targetAccountId, planId, now]
      }
    ]);
    return this.view(await this.readPlan(planId));
  }

  async confirm(input: {
    planId: string;
    sourceProof: AccountMergeProof;
    targetProof: AccountMergeProof;
  }): Promise<AccountMergePlanView> {
    return this.engine.coordinate(MERGE_KEY, async () => {
      const plan = await this.readPlan(input.planId);
      if (plan.status !== 'proposed') throw new AccountMergeError('MERGE_INVALID_STATE', 409);
      const sourceAccountId = await this.accountOf(input.sourceProof);
      const targetAccountId = await this.accountOf(input.targetProof);
      if (sourceAccountId !== plan.source_account_id || targetAccountId !== plan.target_account_id)
        throw new AccountMergeError('MERGE_PROOF_MISMATCH');
      await this.guarded(
        (statements) => this.engine.transaction(statements),
        [
          {
            sql: "UPDATE identity_account_merge_plans SET status = 'confirmed', confirmed_at = ? WHERE id = ? AND status = 'proposed'",
            params: [this.now().toISOString(), plan.id],
            expectRows: 1
          }
        ]
      );
      return this.view(await this.readPlan(plan.id));
    });
  }

  async cancel(input: { planId: string; proof: AccountMergeProof }): Promise<AccountMergePlanView> {
    return this.engine.coordinate(MERGE_KEY, async () => {
      const plan = await this.readPlan(input.planId);
      // An execution already moved rows: recovery is the receipt log, not a rollback.
      if (plan.status !== 'proposed' && plan.status !== 'confirmed')
        throw new AccountMergeError('MERGE_INVALID_STATE', 409);
      const accountId = await this.accountOf(input.proof);
      if (accountId !== plan.source_account_id && accountId !== plan.target_account_id)
        throw new AccountMergeError('MERGE_PROOF_MISMATCH');
      await this.guarded(
        (statements) => this.engine.transaction(statements),
        [
          {
            sql: "UPDATE identity_account_merge_plans SET status = 'cancelled', cancelled_at = ? WHERE id = ? AND status IN ('proposed', 'confirmed')",
            params: [this.now().toISOString(), plan.id],
            expectRows: 1
          }
        ]
      );
      return this.view(await this.readPlan(plan.id));
    });
  }

  async execute(input: { planId: string }): Promise<AccountMergeExecution> {
    return this.engine.coordinate(MERGE_KEY, async () => {
      for (const step of ACCOUNT_MERGE_STEPS)
        await this.engine.transact((tx) => this.runStep(tx, input.planId, step));
      return {
        ...(await this.view(await this.readPlan(input.planId))),
        executed: [...ACCOUNT_MERGE_STEPS]
      };
    });
  }

  /** A step whose receipt exists is skipped; a proposed or cancelled plan never executes. */
  private async runStep(
    tx: StorageTransaction,
    planId: string,
    step: AccountMergeStep
  ): Promise<void> {
    const plan = await this.readPlan(planId, tx);
    if (plan.status === 'proposed' || plan.status === 'cancelled')
      throw new AccountMergeError('MERGE_INVALID_STATE', 409);
    const existing = await tx.query(
      'SELECT step FROM identity_account_merge_receipts WHERE plan_id = ? AND step = ?',
      [planId, step]
    );
    if (existing.rows.length > 0) return;
    const now = this.now().toISOString();
    const write = (statements: readonly EngineStatement[]) =>
      this.guarded((batch) => tx.transaction(batch), statements);

    if (step === 'history') {
      // A source id is merged once, and only into a live endpoint: no chained merges.
      for (const accountId of [plan.source_account_id, plan.target_account_id]) {
        const history = await tx.query(
          'SELECT new_account_id FROM identity_account_id_history WHERE old_account_id = ?',
          [accountId]
        );
        if (history.rows.length > 0) throw new AccountMergeError('MERGE_HISTORY_CONFLICT', 409);
      }
      await write([
        {
          sql: 'INSERT INTO identity_account_id_history (old_account_id, new_account_id, plan_id, merged_at) VALUES (?, ?, ?, ?)',
          params: [plan.source_account_id, plan.target_account_id, plan.id, now]
        },
        this.executing(plan.id),
        this.receipt(plan.id, 'history', now, {
          sourceAccountId: plan.source_account_id,
          targetAccountId: plan.target_account_id
        })
      ]);
      return;
    }

    if (step === 'retire-source') {
      await write([
        {
          // The replaced entry stops being an account; its rows stay for audit.
          sql: "UPDATE identity_accounts SET status = 'merged' WHERE id = ? AND status = 'active'",
          params: [plan.source_account_id],
          expectRows: 1
        },
        {
          sql: "UPDATE identity_account_credentials SET password_hash = 'unusable:merged', updated_at = ? WHERE account_id = ?",
          params: [now, plan.source_account_id]
        },
        {
          sql: 'UPDATE identity_account_sessions SET revoked_at = ? WHERE account_id = ? AND revoked_at IS NULL',
          params: [now, plan.source_account_id]
        },
        {
          // No old device eligibility survives into the survivor.
          sql: 'UPDATE identity_device_credential_generations SET retired_at = ? WHERE retired_at IS NULL AND device_id IN (SELECT id FROM identity_login_devices WHERE account_id = ?)',
          params: [now, plan.source_account_id]
        },
        this.executing(plan.id),
        this.receipt(plan.id, 'retire-source', now, {
          sessionsRevoked: true,
          credentialsRetired: true
        })
      ]);
      return;
    }

    await write([
      {
        sql: "INSERT INTO identity_audit_log (tenant_id, actor_user_id, actor_kind, actor_subject_id, action, resource_type, resource_id, payload, created_at) VALUES ('', NULL, 'account', ?, 'account.merge.complete', 'account', ?, '{}', ?)",
        params: [plan.target_account_id, plan.target_account_id, now]
      },
      {
        sql: "UPDATE identity_account_merge_plans SET status = 'completed', completed_at = ? WHERE id = ? AND status IN ('confirmed', 'executing')",
        params: [now, plan.id],
        expectRows: 1
      },
      this.receipt(plan.id, 'audit', now, {
        planId: plan.id,
        sourceAccountId: plan.source_account_id,
        targetAccountId: plan.target_account_id
      })
    ]);
  }

  async plan(planId: string): Promise<AccountMergePlanView | null> {
    const row = (
      await this.engine.query(
        `SELECT ${VIEW_COLUMNS} FROM identity_account_merge_plans WHERE id = ?`,
        [planId]
      )
    ).rows[0];
    return row ? this.view(planOf(row)) : null;
  }

  async resolveAccountId(accountId: string): Promise<AccountMergeResolution | null> {
    let current = accountId;
    let mergedAt: string | null = null;
    for (let hop = 0; hop < 16; hop += 1) {
      const row = (
        await this.engine.query(
          'SELECT new_account_id, merged_at FROM identity_account_id_history WHERE old_account_id = ?',
          [current]
        )
      ).rows[0];
      if (!row) break;
      if (!mergedAt) mergedAt = String(row['merged_at']);
      current = String(row['new_account_id']);
    }
    if (current === accountId) return null;
    return { accountId: current, mergedAt: mergedAt! };
  }
}

/** A SQLite host applies the identity migrations before the store opens. */
export async function openSqliteAccountMergeStore(
  db: SqliteOwnerDatabase,
  resolveToken: AccountMergeTokenResolver,
  options: { now?: () => Date } = {}
): Promise<AccountMergeStore> {
  await applyIdentitySqliteMigrations(db);
  return new AccountMergeStore(sqliteEngine(db), resolveToken, options);
}
