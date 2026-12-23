import type { EngineValue, StorageEngine } from '@keeco/storage/driver';
import {
  projectExecutionQuerySchema,
  type ProjectExecutionRecord,
  type ProjectExecutionQuery
} from '@keeco/contracts';
import { ProjectError } from './project-errors.js';
import type { ProjectActor } from './project-store.js';

/** Whether `actor` owns `projectId` now; the host answers from its project directory. */
export type ProjectAccess = (actor: ProjectActor, projectId: string) => Promise<boolean>;

const recordOf = (value: EngineValue | undefined): ProjectExecutionRecord =>
  JSON.parse(String(value)) as ProjectExecutionRecord;

/** Written only while the execution owner holds the project workspace lock. */
export class SqlProjectExecutions {
  constructor(
    private readonly engine: StorageEngine,
    private readonly access: ProjectAccess
  ) {}
  async assertAccess(actor: ProjectActor, projectId: string) {
    if (!(await this.access(actor, projectId)))
      throw new ProjectError('project_denied', '项目不存在或不可访问。');
  }
  async begin(
    actor: ProjectActor,
    record: ProjectExecutionRecord,
    requestDigest: string,
    identity?: { runId: string; callId: string }
  ) {
    await this.assertAccess(actor, record.projectId);
    const inserted = await this.engine.query(
      `INSERT INTO project_command_executions(id,tenant_id,project_id,session_id,run_id,call_id,request_digest,record,status)
       VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(run_id,call_id) DO NOTHING RETURNING id`,
      [
        record.id,
        actor.tenantId,
        record.projectId,
        record.sessionId,
        identity?.runId ?? null,
        identity?.callId ?? null,
        requestDigest,
        JSON.stringify(record),
        record.status
      ]
    );
    if (inserted.rows.length) return { created: true, record };
    const previous = identity
      ? (
          await this.engine.query(
            'SELECT tenant_id,project_id,session_id,request_digest,record FROM project_command_executions WHERE run_id=? AND call_id=?',
            [identity.runId, identity.callId]
          )
        ).rows[0]
      : undefined;
    if (
      !previous ||
      previous['tenant_id'] !== actor.tenantId ||
      previous['project_id'] !== record.projectId ||
      previous['session_id'] !== record.sessionId ||
      previous['request_digest'] !== requestDigest
    )
      throw new Error('execution_invocation_conflict');
    return { created: false, record: recordOf(previous['record']) };
  }
  /** No command can still be live: caller owns the workspace lock and has reaped its containers. */
  async interrupt(actor: ProjectActor, projectId: string) {
    await this.assertAccess(actor, projectId);
    const patch = {
      status: 'interrupted' as const,
      completedAt: new Date().toISOString(),
      error: '执行宿主已停止，最终回执未确认；未自动重放。'
    };
    await this.engine.transact(async (tx) => {
      const running = await tx.query(
        `SELECT id,record FROM project_command_executions
         WHERE tenant_id=? AND project_id=? AND status='running'`,
        [actor.tenantId, projectId]
      );
      for (const row of running.rows)
        await tx.query(
          `UPDATE project_command_executions SET record=?,status=?
           WHERE id=? AND tenant_id=? AND project_id=? AND status='running'`,
          [
            JSON.stringify({ ...recordOf(row['record']), ...patch }),
            patch.status,
            row['id'] ?? null,
            actor.tenantId,
            projectId
          ]
        );
    });
  }
  async finish(actor: ProjectActor, record: ProjectExecutionRecord) {
    await this.assertAccess(actor, record.projectId);
    const saved = await this.engine.query(
      `UPDATE project_command_executions SET record=?,status=?
       WHERE tenant_id=? AND project_id=? AND id=? AND status='running' RETURNING id`,
      [JSON.stringify(record), record.status, actor.tenantId, record.projectId, record.id]
    );
    if (saved.rows.length !== 1) throw new Error('project_execution_receipt_changed');
  }
  async list(actor: ProjectActor, projectId: string, input: ProjectExecutionQuery = {}) {
    const query = projectExecutionQuerySchema.parse(input);
    await this.assertAccess(actor, projectId);
    const rows = await this.engine.query(
      `SELECT record FROM project_command_executions WHERE tenant_id=? AND project_id=?
       ${query.executionId ? 'AND id=?' : query.before ? 'AND id<?' : ''}
       ORDER BY id DESC LIMIT 21`,
      [
        actor.tenantId,
        projectId,
        ...(query.executionId || query.before ? [query.executionId ?? query.before!] : [])
      ]
    );
    const executions = rows.rows.slice(0, 20).map((row) => recordOf(row['record']));
    return { executions, nextCursor: rows.rows.length > 20 ? executions.at(-1)!.id : null };
  }
}
