import {
  StorageEngineError,
  defineTable,
  ownsExecution,
  type EngineValue,
  type StorageEngine
} from '@keeco/storage/driver';
import { newEntityId } from '@keeco/ids';
import type { SessionSurface, SurfaceActionResult } from '@keeco/contracts';
import type { SessionTenantScope } from '@keeco/session';
import { canonicalActionParams, type GenuiStore, type SurfaceActionClaim } from './surfaces.js';

export const sessionSurfacesTable = defineTable({
  name: 'session_surfaces',
  unique: [['surface_id']],
  columns: {
    surface_id: { type: 'text' },
    session_id: { type: 'text' },
    tenant_id: { type: 'text' },
    schema_version: { type: 'integer' },
    renderer_key: { type: 'text' },
    data_revision: { type: 'integer' },
    components: { type: 'json' },
    source_call_id: { type: 'text', nullable: true },
    actions: { type: 'json' },
    created_at: { type: 'timestamp' },
    updated_at: { type: 'timestamp' },
    source_input_seq: { type: 'integer', nullable: true },
    audience: { type: 'text' },
    answering_input_seq: { type: 'integer', nullable: true }
  }
});

export const surfaceActionExecutionsTable = defineTable({
  name: 'surface_action_executions',
  columns: {
    action_token: { type: 'text', primaryKey: true },
    tenant_id: { type: 'text' },
    session_id: { type: 'text' },
    surface_id: { type: 'text' },
    action_key: { type: 'text' },
    draft_params: { type: 'json', nullable: true },
    base_data_revision: { type: 'integer' },
    outcome: { type: 'text' },
    input_ref: { type: 'text', nullable: true },
    executed_at: { type: 'timestamp' },
    projected_at: { type: 'timestamp', nullable: true },
    execution_scope: { type: 'text', nullable: true }
  }
});

export const genuiSurfaceIdentitiesTable = defineTable({
  name: 'genui_surface_identities',
  columns: {
    tenant_id: { type: 'text' },
    session_id: { type: 'text' },
    source_call_id: { type: 'text' },
    surface_id: { type: 'text' }
  },
  unique: [['tenant_id', 'session_id', 'source_call_id'], ['surface_id']]
});

type Row = Record<string, EngineValue>;

const SURFACE_COLUMNS = `surface_id, session_id, schema_version, renderer_key, data_revision, components,
  source_call_id, source_input_seq, answering_input_seq, audience, actions`;

const toSurface = (row: Row): SessionSurface => ({
  surfaceId: String(row['surface_id']),
  sessionId: String(row['session_id']),
  schemaVersion: Number(row['schema_version']),
  rendererKey: String(row['renderer_key']),
  dataRevision: Number(row['data_revision']),
  components: JSON.parse(String(row['components'])) as SessionSurface['components'],
  ...(row['source_call_id'] !== null ? { sourceCallId: String(row['source_call_id']) } : {}),
  ...(row['source_input_seq'] !== null ? { sourceInputSeq: Number(row['source_input_seq']) } : {}),
  ...(row['answering_input_seq'] !== null
    ? { answeringInputSeq: Number(row['answering_input_seq']) }
    : {}),
  audience: (row['audience'] ?? 'members') as SessionSurface['audience'],
  actions: JSON.parse(String(row['actions'])) as SessionSurface['actions']
});

const ACTION_COLUMNS = `action_token, tenant_id, session_id, surface_id, action_key, draft_params,
  base_data_revision, executed_at`;

const toActionIntent = (row: Row): SurfaceActionClaim => ({
  actionToken: String(row['action_token']),
  tenantId: String(row['tenant_id']),
  sessionId: String(row['session_id']),
  surfaceId: String(row['surface_id']),
  actionKey: String(row['action_key']),
  draftParams: JSON.parse(String(row['draft_params'])) as Record<string, unknown>,
  baseDataRevision: Number(row['base_data_revision']),
  now: new Date(String(row['executed_at']))
});

/**
 * Durable GenUI facts; publication, visibility and effect recovery remain
 * GenuiSurfaces' authority. An action is claimed under
 * `genui-surface:<surface>` and reserves the data revision it was based on
 * with a compare-and-swap, so a revision that moved meanwhile, by a writer of
 * any release, answers conflict. A pending action belongs to the execution
 * scope that claimed it, and only that scope recovers it.
 */
export class SqlGenuiStore implements GenuiStore {
  constructor(private readonly engine: StorageEngine) {}

  async surfaceIdFor(
    scope: SessionTenantScope,
    sessionId: string,
    sourceCallId: string
  ): Promise<string> {
    const existing = (
      await this.engine.query(
        'SELECT surface_id FROM session_surfaces WHERE tenant_id=? AND session_id=? AND source_call_id=? ORDER BY created_at,surface_id LIMIT 1',
        [scope.tenantId, sessionId, sourceCallId]
      )
    ).rows[0];
    if (existing) return String(existing['surface_id']);
    const { rows } = await this.engine.query(
      'INSERT INTO genui_surface_identities(tenant_id,session_id,source_call_id,surface_id) VALUES(?,?,?,?) ON CONFLICT(tenant_id,session_id,source_call_id) DO UPDATE SET source_call_id=excluded.source_call_id RETURNING surface_id',
      [scope.tenantId, sessionId, sourceCallId, newEntityId()]
    );
    return String(rows[0]!['surface_id']);
  }

  async insertSurface(row: Parameters<GenuiStore['insertSurface']>[0]): Promise<SessionSurface> {
    const at = row.now.toISOString();
    await this.engine.query(
      `INSERT INTO session_surfaces
         (surface_id, tenant_id, session_id, schema_version, renderer_key, data_revision,
          components, source_call_id, actions, created_at, updated_at, source_input_seq, audience, answering_input_seq)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)
       ON CONFLICT (surface_id) DO NOTHING`,
      [
        row.surfaceId,
        row.tenantId,
        row.sessionId,
        row.schemaVersion,
        row.rendererKey,
        row.dataRevision,
        JSON.stringify(row.components),
        row.sourceCallId ?? null,
        JSON.stringify(row.actions),
        at,
        at,
        row.sourceInputSeq ?? null,
        row.audience ?? 'members',
        row.answeringInputSeq ?? null
      ]
    );
    const existing = await this.getSurface({ tenantId: row.tenantId }, row.surfaceId);
    if (!existing || existing.sessionId !== row.sessionId)
      throw new Error('surface_identity_conflict');
    return existing;
  }

  async getSurface(scope: SessionTenantScope, surfaceId: string): Promise<SessionSurface | null> {
    const row = (
      await this.engine.query(
        `SELECT ${SURFACE_COLUMNS} FROM session_surfaces WHERE surface_id=? AND tenant_id=?`,
        [surfaceId, scope.tenantId]
      )
    ).rows[0];
    return row ? toSurface(row) : null;
  }

  async bumpRevision(
    scope: SessionTenantScope,
    surfaceId: string,
    now: Date
  ): Promise<SessionSurface | null> {
    const row = (
      await this.engine.query(
        `UPDATE session_surfaces SET data_revision=data_revision+1, updated_at=?
          WHERE surface_id=? AND tenant_id=? RETURNING ${SURFACE_COLUMNS}`,
        [now.toISOString(), surfaceId, scope.tenantId]
      )
    ).rows[0];
    return row ? toSurface(row) : null;
  }

  claimAction(input: SurfaceActionClaim): Promise<'claimed' | 'conflict' | 'rejected'> {
    const owned = ownsExecution(this.engine, 'execution_scope');
    return this.engine.transact(async (tx) => {
      await tx.lock(`genui-surface:${input.surfaceId}`);
      const surface = (
        await tx.query(
          'SELECT data_revision FROM session_surfaces WHERE surface_id=? AND tenant_id=? AND session_id=?',
          [input.surfaceId, input.tenantId, input.sessionId]
        )
      ).rows[0];
      if (!surface) return 'rejected';
      const prior = (
        await tx.query(
          `SELECT tenant_id, session_id, surface_id, action_key, draft_params, outcome,
                  ${owned.sql} AS local_execution
             FROM surface_action_executions WHERE action_token=?`,
          [...owned.params, input.actionToken]
        )
      ).rows[0];
      if (prior)
        return prior['local_execution'] === 1 &&
          prior['outcome'] === 'pending' &&
          prior['tenant_id'] === input.tenantId &&
          prior['session_id'] === input.sessionId &&
          prior['surface_id'] === input.surfaceId &&
          prior['action_key'] === input.actionKey &&
          prior['draft_params'] !== null &&
          canonicalActionParams(JSON.parse(String(prior['draft_params']))) ===
            canonicalActionParams(input.draftParams)
          ? 'claimed'
          : 'rejected';
      if (Number(surface['data_revision']) !== input.baseDataRevision) return 'conflict';
      const at = input.now.toISOString();
      try {
        await tx.transaction([
          {
            sql: 'UPDATE session_surfaces SET data_revision=data_revision+1, updated_at=? WHERE surface_id=? AND tenant_id=? AND data_revision=?',
            params: [at, input.surfaceId, input.tenantId, input.baseDataRevision],
            expectRows: 1
          },
          {
            sql: `INSERT INTO surface_action_executions
              (action_token,tenant_id,session_id,surface_id,action_key,draft_params,base_data_revision,outcome,executed_at,execution_scope)
              VALUES (?,?,?,?,?,?,?,'pending',?,?)`,
            params: [
              input.actionToken,
              input.tenantId,
              input.sessionId,
              input.surfaceId,
              input.actionKey,
              JSON.stringify(input.draftParams),
              input.baseDataRevision,
              at,
              this.engine.executionScope
            ]
          }
        ]);
      } catch (error) {
        if (error instanceof StorageEngineError && error.code === 'engine_expectation_failed')
          return 'conflict';
        throw error;
      }
      return 'claimed';
    });
  }

  async getActionIntent(
    scope: SessionTenantScope,
    actionToken: string
  ): Promise<SurfaceActionClaim | null> {
    const row = (
      await this.engine.query(
        `SELECT ${ACTION_COLUMNS} FROM surface_action_executions WHERE action_token=? AND tenant_id=?`,
        [actionToken, scope.tenantId]
      )
    ).rows[0];
    return row && row['draft_params'] !== null ? toActionIntent(row) : null;
  }

  claimPendingActions(now: Date, limit: number): Promise<SurfaceActionClaim[]> {
    const owned = ownsExecution(this.engine, 'execution_scope');
    // A claim moves executed_at forward, so the same condition re-checked in
    // the update refuses a row another recoverer has claimed meanwhile.
    const due = `${owned.sql} AND (outcome='pending' OR projected_at IS NULL) AND draft_params IS NOT NULL AND executed_at<=?`;
    const dueParams = [...owned.params, new Date(now.getTime() - 30_000).toISOString()];
    return this.engine.transact(async (tx) => {
      await tx.lock('genui-actions:recovery');
      const tokens = (
        await tx.query(
          `SELECT action_token FROM surface_action_executions WHERE ${due} ORDER BY executed_at,action_token LIMIT ?`,
          [...dueParams, Math.max(1, Math.min(100, limit))]
        )
      ).rows.map((row) => String(row['action_token']));
      if (tokens.length === 0) return [];
      const { rows } = await tx.query(
        `UPDATE surface_action_executions SET executed_at=?
          WHERE action_token IN (${tokens.map(() => '?').join(',')}) AND ${due}
          RETURNING ${ACTION_COLUMNS}`,
        [now.toISOString(), ...tokens, ...dueParams]
      );
      const order = new Map(tokens.map((token, index) => [token, index]));
      return rows
        .map(toActionIntent)
        .sort((left, right) => order.get(left.actionToken)! - order.get(right.actionToken)!);
    });
  }

  async markActionProjected(
    scope: SessionTenantScope,
    actionToken: string,
    now: Date
  ): Promise<void> {
    await this.engine.query(
      `UPDATE surface_action_executions SET projected_at=?
        WHERE action_token=? AND tenant_id=? AND outcome<>'pending'`,
      [now.toISOString(), actionToken, scope.tenantId]
    );
  }

  async recordExecution(
    row: Parameters<GenuiStore['recordExecution']>[0]
  ): Promise<'inserted' | 'exists'> {
    const { changes } = await this.engine.query(
      `INSERT INTO surface_action_executions
         (action_token, tenant_id, session_id, surface_id, action_key, draft_params,
          base_data_revision, outcome, input_ref, executed_at, execution_scope)
       VALUES (?,?,?,?,?,?,?,?,?,?,?)
       ON CONFLICT (action_token) DO UPDATE SET outcome=excluded.outcome,
         input_ref=excluded.input_ref, executed_at=excluded.executed_at
       WHERE surface_action_executions.tenant_id=excluded.tenant_id
         AND surface_action_executions.session_id=excluded.session_id
         AND surface_action_executions.surface_id=excluded.surface_id
         AND surface_action_executions.outcome='pending'`,
      [
        row.actionToken,
        row.tenantId,
        row.sessionId,
        row.surfaceId,
        row.actionKey,
        row.draftParams === null ? null : JSON.stringify(row.draftParams),
        row.baseDataRevision,
        row.outcome,
        row.inputRef ?? null,
        row.now.toISOString(),
        this.engine.executionScope
      ]
    );
    return changes === 1 ? 'inserted' : 'exists';
  }

  async getExecution(
    scope: SessionTenantScope,
    actionToken: string
  ): Promise<{ outcome: SurfaceActionResult['outcome']; inputRef?: string } | null> {
    const row = (
      await this.engine.query(
        "SELECT outcome, input_ref FROM surface_action_executions WHERE action_token=? AND tenant_id=? AND outcome<>'pending'",
        [actionToken, scope.tenantId]
      )
    ).rows[0];
    return row
      ? {
          outcome: row['outcome'] as SurfaceActionResult['outcome'],
          ...(row['input_ref'] !== null ? { inputRef: String(row['input_ref']) } : {})
        }
      : null;
  }
}
