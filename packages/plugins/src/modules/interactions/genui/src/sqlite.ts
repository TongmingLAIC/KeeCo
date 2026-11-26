import type { SqliteDatabase } from '@keeco/storage';
import { applyDomainMigrations } from '@keeco/storage/driver';
import { newEntityId } from '@keeco/ids';
import type { SessionSurface, SurfaceActionResult } from '@keeco/contracts';
import type { SessionTenantScope } from '@keeco/session';
import { canonicalActionParams, type GenuiStore, type SurfaceActionClaim } from './surfaces.js';

/** Durable facts only; publication, visibility and effect recovery remain GenuiSurfaces' authority. */
export class SqliteGenuiStore implements GenuiStore {
  private constructor(private readonly db: SqliteDatabase) {}
  static async open(db: SqliteDatabase): Promise<SqliteGenuiStore> {
    await db.coordinate('genui:initialize', async () => {
      await applyDomainMigrations(db, 'genui', [
        {
          version: 1,
          statements: [
            {
              sql: 'CREATE TABLE session_surfaces(surface_id TEXT PRIMARY KEY,tenant_id TEXT NOT NULL,session_id TEXT NOT NULL,data_revision INTEGER NOT NULL,facts TEXT NOT NULL)'
            },
            {
              sql: 'CREATE TABLE surface_action_executions(action_token TEXT PRIMARY KEY,tenant_id TEXT NOT NULL,session_id TEXT NOT NULL,surface_id TEXT NOT NULL,fingerprint TEXT,intent TEXT,outcome TEXT NOT NULL,input_ref TEXT,executed_at INTEGER NOT NULL,projected_at INTEGER)'
            },
            { sql: 'CREATE INDEX genui_pending_actions ON surface_action_executions(executed_at)' }
          ]
        },
        {
          version: 2,
          statements: [
            {
              sql: "CREATE INDEX IF NOT EXISTS genui_pending_unprojected_actions_idx ON surface_action_executions(executed_at, action_token) WHERE (outcome='pending' OR projected_at IS NULL) AND intent IS NOT NULL"
            }
          ]
        }
      ]);
    });
    await db.migrate('genui-identities', 1, [
      {
        sql: 'CREATE TABLE genui_surface_identities(tenant_id TEXT NOT NULL,session_id TEXT NOT NULL,source_call_id TEXT NOT NULL,surface_id TEXT NOT NULL UNIQUE,PRIMARY KEY(tenant_id,session_id,source_call_id))'
      }
    ]);
    return new SqliteGenuiStore(db);
  }
  async surfaceIdFor(
    scope: SessionTenantScope,
    sessionId: string,
    sourceCallId: string
  ): Promise<string> {
    const existing = (
      await this.db.query(
        "SELECT surface_id FROM session_surfaces WHERE tenant_id=? AND session_id=? AND json_extract(facts,'$.sourceCallId')=? LIMIT 1",
        [scope.tenantId, sessionId, sourceCallId]
      )
    ).rows[0];
    if (existing) return String(existing.surface_id);
    const result = await this.db.query(
      'INSERT INTO genui_surface_identities VALUES(?,?,?,?) ON CONFLICT(tenant_id,session_id,source_call_id) DO UPDATE SET source_call_id=excluded.source_call_id RETURNING surface_id',
      [scope.tenantId, sessionId, sourceCallId, newEntityId()]
    );
    return String(result.rows[0]!.surface_id);
  }
  async insertSurface(row: Parameters<GenuiStore['insertSurface']>[0]): Promise<SessionSurface> {
    const { tenantId, now: _now, ...facts } = row;
    await this.db.query(
      'INSERT INTO session_surfaces VALUES(?,?,?,?,?) ON CONFLICT(surface_id) DO NOTHING',
      [
        row.surfaceId,
        tenantId,
        row.sessionId,
        row.dataRevision,
        JSON.stringify({ ...facts, audience: row.audience ?? 'members' })
      ]
    );
    const existing = await this.getSurface({ tenantId }, row.surfaceId);
    if (!existing || existing.sessionId !== row.sessionId)
      throw new Error('surface_identity_conflict');
    return existing;
  }
  async getSurface(scope: SessionTenantScope, surfaceId: string): Promise<SessionSurface | null> {
    const row = (
      await this.db.query(
        'SELECT facts,data_revision FROM session_surfaces WHERE surface_id=? AND tenant_id=?',
        [surfaceId, scope.tenantId]
      )
    ).rows[0];
    return row
      ? {
          ...(JSON.parse(String(row.facts)) as SessionSurface),
          dataRevision: Number(row.data_revision)
        }
      : null;
  }
  async bumpRevision(
    scope: SessionTenantScope,
    surfaceId: string,
    _now: Date
  ): Promise<SessionSurface | null> {
    await this.db.query(
      'UPDATE session_surfaces SET data_revision=data_revision+1 WHERE surface_id=? AND tenant_id=?',
      [surfaceId, scope.tenantId]
    );
    return this.getSurface(scope, surfaceId);
  }
  async claimAction(input: SurfaceActionClaim): Promise<'claimed' | 'conflict' | 'rejected'> {
    return this.db.coordinate('genui:actions', async () => {
      const surface = await this.getSurface(input, input.surfaceId);
      if (!surface || surface.sessionId !== input.sessionId) return 'rejected';
      const fingerprint = canonicalActionParams([
        input.tenantId,
        input.sessionId,
        input.surfaceId,
        input.actionKey,
        input.draftParams
      ]);
      const prior = (
        await this.db.query(
          'SELECT fingerprint,outcome FROM surface_action_executions WHERE action_token=?',
          [input.actionToken]
        )
      ).rows[0];
      if (prior)
        return prior.outcome === 'pending' && prior.fingerprint === fingerprint
          ? 'claimed'
          : 'rejected';
      if (surface.dataRevision !== input.baseDataRevision) return 'conflict';
      await this.db.transaction([
        {
          sql: 'UPDATE session_surfaces SET data_revision=data_revision+1 WHERE surface_id=? AND tenant_id=? AND data_revision=? RETURNING surface_id',
          params: [input.surfaceId, input.tenantId, input.baseDataRevision],
          expectRows: 1
        },
        {
          sql: "INSERT INTO surface_action_executions VALUES(?,?,?,?,?,?,'pending',NULL,?,NULL)",
          params: [
            input.actionToken,
            input.tenantId,
            input.sessionId,
            input.surfaceId,
            fingerprint,
            JSON.stringify(input),
            input.now.getTime()
          ]
        }
      ]);
      return 'claimed';
    });
  }
  async getActionIntent(
    scope: SessionTenantScope,
    token: string
  ): Promise<SurfaceActionClaim | null> {
    const row = (
      await this.db.query(
        'SELECT intent FROM surface_action_executions WHERE action_token=? AND tenant_id=?',
        [token, scope.tenantId]
      )
    ).rows[0];
    if (!row?.intent) return null;
    const intent = JSON.parse(String(row.intent)) as SurfaceActionClaim & { now: string };
    return { ...intent, now: new Date(intent.now) };
  }
  async claimPendingActions(now: Date, limit: number): Promise<SurfaceActionClaim[]> {
    return this.db.coordinate('genui:actions', async () => {
      const rows = (
        await this.db.query(
          "UPDATE surface_action_executions SET executed_at=? WHERE action_token IN (SELECT action_token FROM surface_action_executions WHERE (outcome='pending' OR projected_at IS NULL) AND intent IS NOT NULL AND executed_at<=? ORDER BY executed_at,action_token LIMIT ?) RETURNING intent",
          [now.getTime(), now.getTime() - 30_000, Math.max(1, Math.min(100, limit))]
        )
      ).rows;
      return rows.map((row) => ({
        ...(JSON.parse(String(row.intent)) as SurfaceActionClaim),
        now: new Date(now)
      }));
    });
  }
  async markActionProjected(scope: SessionTenantScope, token: string, now: Date): Promise<void> {
    await this.db.query(
      "UPDATE surface_action_executions SET projected_at=? WHERE action_token=? AND tenant_id=? AND outcome<>'pending'",
      [now.getTime(), token, scope.tenantId]
    );
  }
  async recordExecution(
    row: Parameters<GenuiStore['recordExecution']>[0]
  ): Promise<'inserted' | 'exists'> {
    const result = await this.db.query(
      "INSERT INTO surface_action_executions(action_token,tenant_id,session_id,surface_id,outcome,input_ref,executed_at) VALUES(?,?,?,?,?,?,?) ON CONFLICT(action_token) DO UPDATE SET outcome=excluded.outcome,input_ref=excluded.input_ref,executed_at=excluded.executed_at WHERE surface_action_executions.tenant_id=excluded.tenant_id AND surface_action_executions.session_id=excluded.session_id AND surface_action_executions.surface_id=excluded.surface_id AND surface_action_executions.outcome='pending' RETURNING action_token",
      [
        row.actionToken,
        row.tenantId,
        row.sessionId,
        row.surfaceId,
        row.outcome,
        row.inputRef ?? null,
        row.now.getTime()
      ]
    );
    return result.rows.length ? 'inserted' : 'exists';
  }
  async getExecution(
    scope: SessionTenantScope,
    token: string
  ): Promise<{ outcome: SurfaceActionResult['outcome']; inputRef?: string } | null> {
    const row = (
      await this.db.query(
        "SELECT outcome,input_ref FROM surface_action_executions WHERE action_token=? AND tenant_id=? AND outcome<>'pending'",
        [token, scope.tenantId]
      )
    ).rows[0];
    return row
      ? {
          outcome: row.outcome as SurfaceActionResult['outcome'],
          ...(row.input_ref !== null ? { inputRef: String(row.input_ref) } : {})
        }
      : null;
  }
}
