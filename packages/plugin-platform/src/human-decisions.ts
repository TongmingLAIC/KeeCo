import {
  migrateLocalOwnerTables,
  personalDataOwnerId,
  type PersonalDataOwner
} from '@keeco/identity/portable';
import {
  StorageEngineError,
  type EngineResult,
  type SqliteDriverPort,
  type StorageEngine
} from '@keeco/storage/driver';
import type { RunStore, RunRecord } from '@keeco/agent-runtime';
import type { Agent } from '@keeco/harness/runtime/agent';
import {
  decisionRequestDigest,
  AGENT_COMPLETION_DECISION,
  AGENT_RECOVERY_DECISION,
  type HumanDecisionProvider
} from '@keeco/harness/portable';
import type { HumanDecisionView, HumanDecisionPreferences } from '@keeco/contracts';
import { sqliteRunCoordinateKey } from './run-ledger-sqlite.js';

const POINTS = [AGENT_COMPLETION_DECISION, AGENT_RECOVERY_DECISION];
const defaults: HumanDecisionPreferences = {
  completion: 'automatic',
  recovery: 'automatic',
  revision: 0
};
type Row = Record<string, unknown>;
export type HumanDecisionActor = PersonalDataOwner & {
  tenantId: string;
  userId: string;
};

/** The SQLite driver that creates and migrates the decision tables on a personal host. */
export type HumanDecisionSchema = Pick<
  SqliteDriverPort,
  'query' | 'transaction' | 'coordinate' | 'migrate'
>;

type DecisionDatabase = Pick<StorageEngine, 'query' | 'transaction' | 'coordinate'>;

/**
 * Durable human inbox and response outbox. The session journal owns
 * execution/application. A personal host keys decisions by local owner, the
 * Web host by account; the caller names the id space.
 */
export class HumanDecisions {
  readonly provider: HumanDecisionProvider;
  private readonly db: DecisionDatabase;
  constructor(
    private readonly engine: StorageEngine,
    private readonly runs: Pick<RunStore, 'getRun' | 'revalidateSessionRun'>,
    private readonly now = () => new Date(),
    private readonly ownership: 'local-owner' | 'account' = 'local-owner',
    private readonly schema?: HumanDecisionSchema
  ) {
    const column = ownership === 'local-owner' ? 'owner_id' : 'account_id';
    const translate = (sql: string) => sql.replace(/\bsubject_id\b/g, column);
    const result = (r: EngineResult) => ({
      ...r,
      rows: r.rows.map((row) => {
        if (!(column in row)) return row;
        const { [column]: id, ...rest } = row;
        return { ...rest, subject_id: id! };
      })
    });
    this.db = {
      query: async (sql, params) => result(await engine.query(translate(sql), params)),
      transaction: async (statements) =>
        (await engine.transaction(statements.map((s) => ({ ...s, sql: translate(s.sql) })))).map(
          result
        ),
      coordinate: (key, work) => engine.coordinate(key, work)
    };
    this.provider = {
      id: 'keeco.human-decisions',
      version: '1',
      kind: 'human',
      evaluate: (input) => this.evaluate(input)
    };
  }

  /** Creates the personal host's tables; the Web host's come from its migrations. */
  async initialize(): Promise<void> {
    const schema = this.schema;
    if (!schema) {
      if (this.ownership === 'local-owner') throw new Error('decision_owner_migration_unavailable');
      return;
    }
    const expiryIndex = {
      sql: 'CREATE INDEX IF NOT EXISTS human_decision_status_expiry ON human_decision_requests(status, expires_at)'
    };
    await schema.coordinate('human-decisions:initialize', async () => {
      await schema.transaction([
        {
          sql: `CREATE TABLE IF NOT EXISTS automatic_decision_history (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, account_id TEXT NOT NULL, point TEXT NOT NULL, choice TEXT, status TEXT NOT NULL, requested_at TEXT NOT NULL)`
        },
        {
          sql: `CREATE INDEX IF NOT EXISTS automatic_decision_session ON automatic_decision_history(session_id, account_id, requested_at)`
        },
        {
          sql: `CREATE TABLE IF NOT EXISTS account_decision_preferences (account_id TEXT PRIMARY KEY, completion TEXT NOT NULL, recovery TEXT NOT NULL, revision INTEGER NOT NULL)`
        },
        {
          sql: `CREATE TABLE IF NOT EXISTS human_decision_preferences (
        session_id TEXT PRIMARY KEY, completion TEXT NOT NULL, recovery TEXT NOT NULL, revision INTEGER NOT NULL)`
        },
        {
          sql: `CREATE TABLE IF NOT EXISTS human_decision_requests (
        id TEXT PRIMARY KEY, run_id TEXT NOT NULL, runtime_session_id TEXT NOT NULL, session_id TEXT,
        account_id TEXT NOT NULL, point TEXT NOT NULL, digest TEXT NOT NULL, request_json TEXT NOT NULL,
        candidates TEXT NOT NULL, input_seq INTEGER NOT NULL, status TEXT NOT NULL,
        requested_at TEXT NOT NULL, expires_at TEXT NOT NULL, choice TEXT, answered_at TEXT, answered_by TEXT)`
        },
        {
          sql: 'CREATE INDEX IF NOT EXISTS human_decision_run ON human_decision_requests(run_id,status)'
        },
        {
          sql: 'CREATE INDEX IF NOT EXISTS human_decision_session ON human_decision_requests(session_id,requested_at)'
        }
      ]);
      await migrateLocalOwnerTables(
        {
          query: schema.query.bind(schema),
          coordinate: schema.coordinate.bind(schema),
          migrate: schema.migrate.bind(schema)
        },
        'human_decisions',
        [
          {
            table: 'automatic_decision_history',
            legacyColumn: 'account_id',
            ownerColumn: 'owner_id'
          },
          {
            table: 'account_decision_preferences',
            legacyColumn: 'account_id',
            ownerColumn: 'owner_id'
          },
          { table: 'human_decision_requests', legacyColumn: 'account_id', ownerColumn: 'owner_id' }
        ]
      );
      await schema.migrate('human-decision-owner-answers', 1, [
        {
          sql: `UPDATE human_decision_requests SET answered_by=(SELECT owner_id FROM host_owner_legacy_accounts WHERE account_id=answered_by) WHERE answered_by IN (SELECT account_id FROM host_owner_legacy_accounts)`
        }
      ]);
      await schema.migrate('human-decisions', 1, [expiryIndex]);
    });
  }

  private async subjectFor(tenantId: string, userId: string): Promise<string> {
    if (this.ownership === 'local-owner') {
      const row = (
        await this.engine.query(
          `SELECT h.owner_id FROM host_owners h
        JOIN identity_users u ON u.id=h.owner_user_id AND u.status='active'
        JOIN identity_tenants t ON t.id=h.tenant_id AND t.status='active'
        WHERE h.tenant_id=? AND h.owner_user_id=?`,
          [tenantId, userId]
        )
      ).rows[0];
      if (!row) throw new Error('decision_owner_unavailable');
      return String(row.owner_id);
    }
    const rows = (
      await this.db.query(
        `SELECT DISTINCT a.id FROM identity_accounts a
      JOIN identity_users u ON u.id=? AND u.tenant_id=? AND u.status='active'
      WHERE a.status='active' AND (a.owner_user_id=u.id OR EXISTS
        (SELECT 1 FROM identity_account_memberships m WHERE m.subject_id=a.id AND m.user_id=u.id AND m.tenant_id=u.tenant_id AND m.status='linked'))`,
        [userId, tenantId]
      )
    ).rows;
    if (rows.length !== 1) throw new Error('decision_owner_unavailable');
    return String(rows[0]!.id);
  }

  private async activeRun(runId: string, subjectId?: string): Promise<RunRecord> {
    const run = await this.runs.getRun(runId);
    if (
      !run ||
      !['running', 'pending'].includes(run.status) ||
      run.input.principal?.subject.kind !== 'user'
    )
      throw new Error('decision_run_unavailable');
    const owner = await this.subjectFor(run.tenantId, run.input.principal.subject.id);
    if (subjectId && owner !== subjectId) throw new Error('decision_not_found');
    if (run.input.sessionContext && !(await this.runs.revalidateSessionRun?.(runId))?.ok)
      throw new Error('decision_authorization_revoked');
    return run;
  }

  /**
   * Serializes with the run's other writers: those on the run coordinate key,
   * and those that hold the run row before changing its inputs or stopping it.
   */
  private holdRun<T>(runId: string, work: () => Promise<T>): Promise<T> {
    return this.engine.coordinate(sqliteRunCoordinateKey(runId), async () => {
      await this.engine
        .transact((tx) =>
          tx.guard([
            { sql: 'SELECT id FROM agent_runs WHERE id = ?', params: [runId], expectRows: 1 }
          ])
        )
        .catch((error: unknown) => {
          if (!(error instanceof StorageEngineError && error.code === 'engine_expectation_failed'))
            throw error;
        });
      return work();
    });
  }

  async authorizeSession(
    sessionId: string,
    actor: HumanDecisionActor,
    ownerOnly = false
  ): Promise<void> {
    if ((await this.subjectFor(actor.tenantId, actor.userId)) !== personalDataOwnerId(actor))
      throw new Error('decision_not_found');
    const row = (
      await this.db.query(
        `SELECT s.id FROM sessions s WHERE s.id=? AND s.tenant_id=? AND s.lifecycle='open'
      AND ((s.owner_type='human' AND s.owner_id=?) OR (?=0 AND EXISTS (SELECT 1 FROM session_memberships m
        WHERE m.session_id=s.id AND m.tenant_id=s.tenant_id AND m.principal_type='human' AND m.principal_id=? AND m.status='active')))`,
        [sessionId, actor.tenantId, actor.userId, ownerOnly ? 1 : 0, actor.userId]
      )
    ).rows[0];
    if (!row) throw new Error('decision_not_found');
  }

  async preferences(sessionId: string): Promise<HumanDecisionPreferences> {
    const row = (
      await this.db.query('SELECT * FROM human_decision_preferences WHERE session_id=?', [
        sessionId
      ])
    ).rows[0];
    const session = // Session owner_id is the human user reference, not a decision subject column.
      (
        await this.engine.query(
          "SELECT tenant_id, owner_id FROM sessions WHERE id=? AND owner_type='human'",
          [sessionId]
        )
      ).rows[0];
    if (session) {
      const subjectId = await this.subjectFor(String(session.tenant_id), String(session.owner_id));
      const saved = (
        await this.db.query(
          'SELECT subject_id FROM account_decision_preferences WHERE subject_id=?',
          [subjectId]
        )
      ).rows[0];
      // An explicit account setting governs future tasks in existing sessions too.
      // Historical per-session rows remain intact; already sealed runs keep their binding.
      if (saved || !row) return this.accountPreferences(subjectId);
    }
    return row
      ? {
          completion: row.completion as 'human' | 'automatic',
          recovery: row.recovery as 'human' | 'automatic',
          revision: Number(row.revision)
        }
      : { ...defaults };
  }

  async accountPreferences(subjectId: string): Promise<HumanDecisionPreferences> {
    const row = (
      await this.db.query('SELECT * FROM account_decision_preferences WHERE subject_id=?', [
        subjectId
      ])
    ).rows[0];
    return row
      ? {
          completion: row.completion as 'automatic' | 'human',
          recovery: row.recovery as 'automatic' | 'human',
          revision: Number(row.revision)
        }
      : { ...defaults };
  }

  async readAccountPreferences(actor: HumanDecisionActor): Promise<HumanDecisionPreferences> {
    if ((await this.subjectFor(actor.tenantId, actor.userId)) !== personalDataOwnerId(actor))
      throw new Error('decision_not_found');
    return this.accountPreferences(personalDataOwnerId(actor));
  }

  async setAccountPreferences(
    actor: HumanDecisionActor,
    input: HumanDecisionPreferences
  ): Promise<HumanDecisionPreferences> {
    return this.db.coordinate(
      `account-decision-preferences:${personalDataOwnerId(actor)}`,
      async () => {
        const current = await this.readAccountPreferences(actor);
        if (current.revision !== input.revision) throw new Error('decision_revision_conflict');
        if (
          ![input.completion, input.recovery].every(
            (mode) => mode === 'automatic' || mode === 'human'
          )
        )
          throw new Error('decision_invalid_policy');
        const next = { ...input, revision: current.revision + 1 };
        await this.db.query(
          'INSERT INTO account_decision_preferences VALUES (?,?,?,?) ON CONFLICT(subject_id) DO UPDATE SET completion=excluded.completion,recovery=excluded.recovery,revision=excluded.revision',
          [personalDataOwnerId(actor), next.completion, next.recovery, next.revision]
        );
        return next;
      }
    );
  }

  async setPreferences(
    sessionId: string,
    actor: HumanDecisionActor,
    input: HumanDecisionPreferences
  ): Promise<HumanDecisionPreferences> {
    return this.db.coordinate(
      `account-decision-preferences:${personalDataOwnerId(actor)}`,
      async () => {
        await this.authorizeSession(sessionId, actor, true);
        if (
          (
            await this.db.query(
              'SELECT subject_id FROM account_decision_preferences WHERE subject_id=?',
              [personalDataOwnerId(actor)]
            )
          ).rows.length
        ) {
          throw new Error('decision_account_policy_active');
        }
        const current = await this.preferences(sessionId);
        if (current.revision !== input.revision) throw new Error('decision_revision_conflict');
        if (
          ![input.completion, input.recovery].every(
            (mode) => mode === 'human' || mode === 'automatic'
          )
        )
          throw new Error('decision_invalid_policy');
        await this.db.query(
          `INSERT INTO human_decision_preferences VALUES (?,?,?,?) ON CONFLICT(session_id) DO UPDATE SET completion=excluded.completion,recovery=excluded.recovery,revision=excluded.revision`,
          [sessionId, input.completion, input.recovery, current.revision + 1]
        );
        return { ...input, revision: current.revision + 1 };
      }
    );
  }

  /** Retired preferences never configure new runs. Historical waits remain recoverable. */
  async setup(_agent: Agent, _runId: string): Promise<void> {}

  private async inputSeq(runId: string): Promise<number> {
    return Number(
      (
        await this.db.query(
          'SELECT COALESCE(MAX(input_seq),0) AS seq FROM agent_run_inputs WHERE run_id=?',
          [runId]
        )
      ).rows[0]?.seq ?? 0
    );
  }

  private async evaluate(
    input: Parameters<HumanDecisionProvider['evaluate']>[0]
  ): ReturnType<HumanDecisionProvider['evaluate']> {
    input.signal.throwIfAborted();
    const mapping = (
      await this.db.query('SELECT run_id FROM agent_session_mappings WHERE runtime_session_id=?', [
        input.sessionId
      ])
    ).rows[0];
    if (!mapping || !POINTS.includes(input.request.point))
      throw new Error('decision_run_unavailable');
    const runId = String(mapping.run_id);
    return this.holdRun(runId, async () => {
      const run = await this.activeRun(runId);
      const subjectId = await this.subjectFor(run.tenantId, run.input.principal!.subject.id);
      const digest = decisionRequestDigest(input.request, input.binding);
      let row = (
        await this.db.query('SELECT * FROM human_decision_requests WHERE id=?', [input.decisionId])
      ).rows[0];
      if (!row) {
        const now = this.now();
        input.signal.throwIfAborted();
        await this.db.query(
          `INSERT INTO human_decision_requests
          (id,run_id,runtime_session_id,session_id,subject_id,point,digest,request_json,candidates,input_seq,status,requested_at,expires_at)
          VALUES (?,?,?,?,?,?,?,?,?,?,'pending',?,?)`,
          [
            input.decisionId,
            runId,
            input.sessionId,
            run.input.sessionContext?.sessionId ?? null,
            subjectId,
            input.request.point,
            digest,
            JSON.stringify(input.request),
            JSON.stringify(input.request.candidates),
            await this.inputSeq(runId),
            now.toISOString(),
            new Date(now.getTime() + 86400_000).toISOString()
          ]
        );
        row = (
          await this.db.query('SELECT * FROM human_decision_requests WHERE id=?', [
            input.decisionId
          ])
        ).rows[0]!;
      }
      if (
        row.digest !== digest ||
        row.subject_id !== subjectId ||
        row.runtime_session_id !== input.sessionId
      )
        throw new Error('decision_request_conflict');
      if (Number(row.input_seq) !== (await this.inputSeq(runId)) || row.status === 'cancelled')
        return {
          status: 'pending',
          reason: 'decision_input_changed',
          expiresAt: this.now().toISOString()
        };
      if (row.status === 'answered' || row.status === 'consumed')
        return {
          status: 'resolved',
          choice: String(row.choice),
          respondent: {
            ...(this.ownership === 'local-owner'
              ? { ownerId: String(row.answered_by) }
              : { accountId: String(row.answered_by) }),
            answeredAt: String(row.answered_at)
          }
        };
      // The core converts an elapsed pending deadline into an expired outcome.
      return { status: 'pending', reason: 'human_review', expiresAt: String(row.expires_at) };
    });
  }

  async list(sessionId: string, actor: HumanDecisionActor): Promise<HumanDecisionView[]> {
    await this.authorizeSession(sessionId, actor);
    await this.expire();
    const rows = (
      await this.db.query(
        'SELECT * FROM human_decision_requests WHERE session_id=? AND subject_id=? ORDER BY requested_at DESC LIMIT 50',
        [sessionId, personalDataOwnerId(actor)]
      )
    ).rows;
    return rows.map((row) => this.view(row));
  }

  private view(row: Row): HumanDecisionView {
    const request = JSON.parse(String(row.request_json)) as {
      state?: {
        facts?: {
          evidence?: {
            type: string;
            data?: {
              message?: { content?: { type: string; text?: string }[] };
              error?: { message?: string };
            };
          }[];
          failure?: { message?: string };
        };
      };
    };
    const facts = request.state?.facts;
    const context =
      facts?.failure?.message ??
      facts?.evidence
        ?.filter((event) => event.type !== 'user/message')
        .slice(-3)
        .flatMap(
          (event) =>
            event.data?.message?.content
              ?.filter((block) => block.type === 'text')
              .map((block) => block.text ?? '') ?? []
        )
        .join('\n') ??
      '';
    return {
      id: String(row.id),
      runId: String(row.run_id),
      point: row.point as HumanDecisionView['point'],
      digest: String(row.digest),
      candidates: JSON.parse(String(row.candidates)) as string[],
      status: row.status as HumanDecisionView['status'],
      requestedAt: String(row.requested_at),
      expiresAt: String(row.expires_at),
      choice: row.choice === null ? null : String(row.choice),
      answeredAt: row.answered_at === null ? null : String(row.answered_at),
      answeredBy: row.answered_by === null ? null : String(row.answered_by),
      context:
        context.length > 4000
          ? `${context.slice(0, 4000)}\n（摘要已截断，请查看会话中的完整结果）`
          : context
    };
  }

  async answer(
    sessionId: string,
    id: string,
    actor: HumanDecisionActor,
    input: { digest: string; choice: string }
  ): Promise<{ runId: string; duplicate: boolean }> {
    await this.authorizeSession(sessionId, actor);
    const found = (
      await this.db.query(
        'SELECT run_id FROM human_decision_requests WHERE id=? AND session_id=? AND subject_id=?',
        [id, sessionId, personalDataOwnerId(actor)]
      )
    ).rows[0];
    if (!found) throw new Error('decision_not_found');
    const runId = String(found.run_id);
    return this.holdRun(runId, async () => {
      const row = (await this.db.query('SELECT * FROM human_decision_requests WHERE id=?', [id]))
        .rows[0]!;
      if (
        row.digest !== input.digest ||
        !(JSON.parse(String(row.candidates)) as string[]).includes(input.choice)
      )
        throw new Error('decision_request_conflict');
      if (['answered', 'consumed'].includes(String(row.status))) {
        if (row.choice === input.choice && row.answered_by === personalDataOwnerId(actor))
          return { runId, duplicate: true };
        throw new Error('decision_answer_conflict');
      }
      await this.activeRun(runId, personalDataOwnerId(actor));
      if (row.status !== 'pending' || String(row.expires_at) <= this.now().toISOString())
        throw new Error('decision_expired');
      if (Number(row.input_seq) !== (await this.inputSeq(runId)))
        throw new Error('decision_input_changed');
      const updated = await this.db.query(
        `UPDATE human_decision_requests SET status='answered',choice=?,answered_by=?,answered_at=?
        WHERE id=? AND status='pending' AND expires_at>? AND input_seq=(SELECT COALESCE(MAX(input_seq),0) FROM agent_run_inputs WHERE run_id=human_decision_requests.run_id)
        AND EXISTS (${this.ownership === 'local-owner' ? `SELECT 1 FROM host_owners h JOIN identity_users u ON u.id=h.owner_user_id AND u.status='active' JOIN identity_tenants t ON t.id=h.tenant_id AND t.status='active' WHERE h.owner_id=?` : `SELECT 1 FROM identity_accounts WHERE id=? AND status='active'`})
        AND EXISTS (SELECT 1 FROM agent_runs r JOIN sessions s ON s.id=r.session_id WHERE r.id=human_decision_requests.run_id
          AND r.status='running' AND s.lifecycle='open' AND s.stop_epoch=r.session_stop_epoch)`,
        [
          input.choice,
          personalDataOwnerId(actor),
          this.now().toISOString(),
          id,
          this.now().toISOString(),
          personalDataOwnerId(actor)
        ]
      );
      if (updated.changes !== 1) throw new Error('decision_revision_conflict');
      return { runId, duplicate: false };
    });
  }

  async automaticHistory(
    sessionId: string,
    actor: HumanDecisionActor
  ): Promise<import('@keeco/contracts').AutomaticDecisionView[]> {
    await this.authorizeSession(sessionId, actor);
    const rows = (
      await this.db.query(
        'SELECT * FROM automatic_decision_history WHERE session_id=? AND subject_id=? ORDER BY requested_at DESC LIMIT 50',
        [sessionId, personalDataOwnerId(actor)]
      )
    ).rows;
    return rows.map((row) => ({
      id: String(row.id),
      point: String(row.point),
      choice: row.choice === null ? null : String(row.choice),
      status: String(row.status),
      requestedAt: String(row.requested_at)
    }));
  }

  async sync(agent: Agent): Promise<void> {
    const automatic = (agent.ctx.get('decision')?.records(agent.session) ?? []).filter(
      (record) => record.providerKind !== 'human' && record.outcome
    );
    if (automatic.length) {
      const mapping = (
        await this.db.query(
          'SELECT run_id FROM agent_session_mappings WHERE runtime_session_id=?',
          [agent.session.id]
        )
      ).rows[0];
      const run = mapping ? await this.runs.getRun(String(mapping.run_id)) : null;
      if (run?.input.sessionContext && run.input.principal?.subject.kind === 'user') {
        const subjectId = await this.subjectFor(run.tenantId, run.input.principal.subject.id);
        await this.db.transaction(
          automatic.map((record) => ({
            sql: 'INSERT INTO automatic_decision_history VALUES (?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET choice=excluded.choice,status=excluded.status',
            params: [
              record.id,
              run.input.sessionContext!.sessionId,
              subjectId,
              record.request.point,
              record.applied?.choice ??
                (record.outcome?.status === 'resolved' ? record.outcome.choice : null),
              record.applied ? 'applied' : record.outcome!.status,
              record.requestedAt
            ]
          }))
        );
      }
    }
    for (const record of agent.ctx.get('decision')?.records(agent.session) ?? [])
      if (record.providerKind === 'human') {
        if (record.applied)
          await this.db.query(
            "UPDATE human_decision_requests SET status='consumed' WHERE id=? AND status='answered'",
            [record.id]
          );
      }
  }
  async waiting(runId: string): Promise<boolean> {
    await this.expire();
    return !!(
      await this.db.query(
        "SELECT id FROM human_decision_requests WHERE run_id=? AND status='pending' LIMIT 1",
        [runId]
      )
    ).rows[0];
  }
  async expire(): Promise<void> {
    await this.db.query(
      "UPDATE human_decision_requests SET status='expired' WHERE status='pending' AND expires_at<=?",
      [this.now().toISOString()]
    );
    await this.db.query(
      "UPDATE human_decision_requests SET status='cancelled' WHERE status IN ('pending','answered') AND run_id IN (SELECT id FROM agent_runs WHERE status NOT IN ('pending','running'))"
    );
    await this.db.query(
      "UPDATE human_decision_requests SET status='cancelled' WHERE status IN ('pending','answered') AND input_seq<>(SELECT COALESCE(MAX(i.input_seq),0) FROM agent_run_inputs i WHERE i.run_id=human_decision_requests.run_id)"
    );
  }
  async nextExpiryAt(): Promise<number | null> {
    const row = (
      await this.db.query(
        "SELECT expires_at FROM human_decision_requests WHERE status='pending' ORDER BY expires_at ASC LIMIT 1"
      )
    ).rows[0];
    if (!row) return null;
    const ms = Date.parse(String(row.expires_at));
    return Number.isFinite(ms) ? ms : this.now().getTime();
  }
  async readyRunIds(): Promise<string[]> {
    await this.expire();
    return (
      await this.db.query(
        "SELECT DISTINCT h.run_id FROM human_decision_requests h JOIN agent_runs r ON r.id=h.run_id WHERE h.status IN ('answered','expired','cancelled') AND r.status='running' LIMIT 100"
      )
    ).rows.map((row) => String(row.run_id));
  }
}
