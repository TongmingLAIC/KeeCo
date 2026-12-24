import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { RunRecord, RunStore } from '@keeco/agent-runtime';
import { newEntityId } from '@keeco/ids';
import type { SqliteDatabase } from '@keeco/storage';
import { canonicalJson, type SessionDelegation, type SessionStore } from '@keeco/session';
import {
  delegationTaskPrompt,
  delegationToolContext,
  type DelegationSource,
  type RevisionTasks,
  type RevisionTaskResult,
  type RevisionTaskSpec
} from '@keeco/plugins/composition/libraries/evidence/revision-tasks';

export class RevisionSourceUpdating extends Error {}

export interface TaskSourceSnapshot {
  kind: DelegationSource['kind'];
  id: string;
  name: string;
  version: number;
  digest: string;
  text: string;
  observedVersion?: number;
}
type SourceStamp = Omit<TaskSourceSnapshot, 'text' | 'observedVersion'>;
type SourceRead = (
  run: RunRecord,
  source: DelegationSource,
  sealed?: TaskSourceSnapshot
) => Promise<TaskSourceSnapshot>;
const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

interface Task extends RevisionTaskSpec {
  id: string;
}
interface View extends RevisionTaskResult {
  childRunId: string | null;
}
const pending = (id: string): View => ({
  id,
  state: 'pending',
  resultValid: null,
  result: null,
  failure: null,
  childRunId: null
});

/** A logical analysis step owns immutable delegation attempts. Their keys, inputs,
 * model calls and outputs survive a restart on the existing Session/Run ledgers. */
export class LocalRevisionTasks implements RevisionTasks {
  constructor(
    private readonly options: {
      db: SqliteDatabase;
      runs: Pick<RunStore, 'getRun' | 'revalidateSessionRun' | 'listNativeToolResults'>;
      sessions: Pick<SessionStore, 'appendEvents'>;
      delegations(): Pick<SessionDelegation, 'listForActor' | 'delegate'>;
      read: SourceRead;
    }
  ) {}

  async initialize() {
    await this.options.db.migrate('session-revision-tasks', 1, [
      {
        sql: `CREATE TABLE IF NOT EXISTS session_revision_tasks (
        id TEXT PRIMARY KEY, parent_id TEXT NOT NULL REFERENCES agent_runs(id), call_id TEXT NOT NULL,
        spec TEXT NOT NULL, UNIQUE(parent_id,call_id))`
      },
      {
        sql: `CREATE TABLE IF NOT EXISTS session_revision_attempts (
        id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES session_revision_tasks(id),
        signature TEXT NOT NULL, sources TEXT NOT NULL, dependencies TEXT NOT NULL, UNIQUE(task_id,signature))`
      }
    ]);
  }
  private async live(run: RunRecord) {
    const current = await this.options.runs.getRun(run.id);
    if (
      !current ||
      current.status !== 'running' ||
      current.barrier.active ||
      current.tenantId !== run.tenantId ||
      current.workspaceId !== run.workspaceId ||
      current.input.sessionContext?.sessionId !== run.input.sessionContext?.sessionId ||
      !current.input.principal?.localOwnerAuthentication ||
      current.input.principal.peerAccess ||
      current.input.principal.subject.kind !== 'user' ||
      !isDeepStrictEqual(current.binding, run.binding) ||
      !isDeepStrictEqual(current.input.principal, run.input.principal) ||
      !isDeepStrictEqual(current.input.principal, current.binding?.principal) ||
      !(await this.options.runs.revalidateSessionRun?.(run.id))?.ok
    )
      throw new Error('协作任务的会话授权已变化。');
    return current;
  }

  private async tasks(parentId: string): Promise<Task[]> {
    const { rows } = await this.options.db.query(
      'SELECT id,spec FROM session_revision_tasks WHERE parent_id=? ORDER BY rowid',
      [parentId]
    );
    return rows.map((row) => ({
      ...(JSON.parse(String(row.spec)) as RevisionTaskSpec),
      id: String(row.id)
    }));
  }
  async submit(run: RunRecord, callId: string, spec: RevisionTaskSpec) {
    await this.live(run);
    const existing = await this.tasks(run.id);
    if (
      run.parentRunId ||
      (!spec.sources.length && !spec.dependsOn.length) ||
      new Set(spec.dependsOn).size !== spec.dependsOn.length ||
      spec.dependsOn.some((id) => !existing.some((task) => task.id === id))
    )
      throw new Error('请引用当前任务中已经建立的上游步骤。');
    // A retried call reuses its original inputs, including pinned snapshots.
    // Reconciliation still checks current authorization before releasing any result.
    const existingCall = (
      await this.options.db.query(
        'SELECT id,spec FROM session_revision_tasks WHERE parent_id=? AND call_id=?',
        [run.id, callId]
      )
    ).rows[0];
    if (!existingCall)
      for (const source of spec.sources) {
        try {
          await this.options.read(run, source);
        } catch (error) {
          if (!(error instanceof RevisionSourceUpdating)) throw error;
        }
      }
    const db = this.options.db;
    await db.query(
      'INSERT INTO session_revision_tasks(id,parent_id,call_id,spec) VALUES(?,?,?,?) ON CONFLICT(parent_id,call_id) DO NOTHING',
      [newEntityId(), run.id, callId, JSON.stringify(spec)]
    );
    const saved = (
      await db.query('SELECT id,spec FROM session_revision_tasks WHERE parent_id=? AND call_id=?', [
        run.id,
        callId
      ])
    ).rows[0]!;
    if (!isDeepStrictEqual(JSON.parse(String(saved.spec)), spec))
      throw new Error('delegation_intent_changed');
    const { views } = await this.reconcile(run);
    const view = views.get(String(saved.id))!;
    return { delegationId: view.id, state: view.state, childRunId: view.childRunId };
  }

  private async noteChange(
    run: RunRecord,
    attemptId: string,
    changes: { kind: DelegationSource['kind']; from: number; to: number }[]
  ) {
    const context = run.input.sessionContext!;
    const input = (
      await this.options.db.query(
        'SELECT id FROM session_inputs WHERE tenant_id=? AND session_id=? AND input_seq=?',
        [run.tenantId, context.sessionId, context.answeringInputSeq ?? context.sourceInputSeq]
      )
    ).rows[0];
    if (!input) return;
    const id = 'source-change:' + attemptId;
    await this.options.sessions.appendEvents({ tenantId: run.tenantId }, context.sessionId, [
      {
        eventId: id,
        type: 'input.source_changed',
        source: { kind: 'delegation', id: attemptId, eventId: id },
        actor: { type: 'service', id: 'context-builder' },
        itemId: 'input:' + String(input.id),
        cause: { runId: run.id, inputId: String(input.id) },
        payload: {
          collaborationSourcesChanged: true,
          collaborationSourceRevisions: changes,
          sourceInputSeq: context.answeringInputSeq ?? context.sourceInputSeq
        },
        occurredAt: new Date()
      }
    ]);
  }

  private async reconcile(run: RunRecord) {
    return this.options.db.coordinate('revision-tasks:' + run.id, () => this.evaluate(run));
  }

  private async evaluate(run: RunRecord, readOnly = false, childTask?: string) {
    const views = new Map<string, View>();
    let tasks = await this.tasks(run.id);
    if (childTask) {
      const ancestry = new Set([childTask]);
      for (const task of [...tasks].reverse())
        if (ancestry.has(task.id)) for (const id of task.dependsOn) ancestry.add(id);
      tasks = tasks.filter((task) => ancestry.has(task.id));
    }
    const reads = new Map<string, TaskSourceSnapshot>();
    if (!tasks.length) return { views, reads };
    await this.live(run);
    const { actor, scope, sessionId } = delegationToolContext(run, { callId: run.id });
    const service = this.options.delegations();
    const records = await service.listForActor(scope, actor, sessionId);
    if (!records) throw new Error('协作任务不可访问。');
    const byId = new Map(
      records
        .filter(
          (record) =>
            record.parentRunId === run.id &&
            record.createdByType === actor.type &&
            record.createdById === actor.id
        )
        .map((record) => [record.id, record])
    );
    const db = this.options.db;
    for (const task of tasks) {
      views.set(task.id, pending(task.id));
      const dependencies = task.dependsOn.map((id) => views.get(id));
      if (dependencies.some((v) => v?.state !== 'settled' || !v.resultValid)) {
        const failed = dependencies.find((v) => v?.failure);
        if (failed)
          views.set(task.id, { ...pending(task.id), state: 'failed', failure: failed.failure });
        continue;
      }
      try {
        const previous = (
          await db.query(
            'SELECT id,sources FROM session_revision_attempts WHERE task_id=? ORDER BY rowid DESC LIMIT 1',
            [task.id]
          )
        ).rows[0];
        const original = previous
          ? (JSON.parse(String(previous.sources)) as SourceStamp[])
          : undefined;
        const sealed = previous
          ? (byId.get(String(previous.id))?.context.inputs.versionedSources as
              TaskSourceSnapshot[] | undefined)
          : undefined;
        const materials: TaskSourceSnapshot[] = [];
        for (const source of task.sources) {
          const key = JSON.stringify(source);
          let value = reads.get(key);
          if (!value) {
            value = await this.options.read(run, source, sealed?.[materials.length]);
            reads.set(key, value);
          }
          materials.push(value);
        }
        const stamps = materials.map(({ text: _, observedVersion: _observed, ...stamp }) => stamp);
        const results = dependencies.map((v) => ({ id: v!.id, result: v!.result }));
        const predecessors = results.map((v) => ({
          id: v.id,
          digest: createHash('sha256').update(canonicalJson(v.result)).digest('hex')
        }));
        let signature = hash([stamps, predecessors]);
        if (original && stamps.some((stamp, i) => stamp.id !== original[i]?.id))
          throw new Error('协作资料已被替换，请核对原件。');
        const contextInputs = {
          versionedSources: materials.map(
            ({ observedVersion: _receiptVersion, ...material }) => material
          ),
          dependencyResults: results
        };
        if (JSON.stringify(contextInputs).length > 60000)
          throw new Error(
            '这一步的资料超过子任务输入上限，请在 sources 中用 range.offset 和 range.length 分段委托。'
          );
        const attempt = async (key: string) =>
          (
            await db.query(
              'SELECT id FROM session_revision_attempts WHERE task_id=? AND signature=?',
              [task.id, key]
            )
          ).rows[0];
        let row = await attempt(signature);
        const rejected = row && byId.get(String(row.id))?.failure;
        // Only read-only analysis may retry. A fixed second key survives recovery and bounds retries.
        const repair =
          task.resultSchema &&
          task.resultSchema.type !== 'string' &&
          rejected?.code === 'result_schema_invalid';
        if (repair) {
          signature = hash([signature, 'result_schema_invalid']);
          row = await attempt(signature);
        }
        if (!row && readOnly) continue;
        const attemptId = row ? String(row.id) : newEntityId();
        if (!row) {
          await db.query(
            'INSERT INTO session_revision_attempts(id,task_id,signature,sources,dependencies) VALUES(?,?,?,?,?)',
            [attemptId, task.id, signature, JSON.stringify(stamps), JSON.stringify(predecessors)]
          );
        }
        let record = byId.get(attemptId);
        if (!record) {
          if (readOnly) continue;
          // An incomplete attempt may survive a crash between registration,
          // notification and dispatch. Recover the same event before retrying.
          const prior =
            previous?.id === attemptId
              ? (
                  await db.query(
                    'SELECT sources FROM session_revision_attempts WHERE task_id=? AND id<>? ORDER BY rowid DESC LIMIT 1',
                    [task.id, attemptId]
                  )
                ).rows[0]
              : previous;
          {
            const priorSources = prior
              ? (JSON.parse(String(prior.sources)) as SourceStamp[])
              : materials.map((source) => ({
                  ...source,
                  version: source.observedVersion ?? source.version
                }));
            const changes = stamps.flatMap((current, index) =>
              priorSources[index]?.version !== current.version
                ? [{ kind: current.kind, from: priorSources[index]!.version, to: current.version }]
                : []
            );
            if (changes.length) await this.noteChange(run, attemptId, changes);
          }
          await this.live(run);
          const result = await service.delegate(
            scope,
            { ...actor, authorityCeiling: { ...actor.authorityCeiling, revisionTask: true } },
            sessionId,
            {
              delegationId: attemptId,
              parentRunId: run.id,
              taskPrompt: delegationTaskPrompt(
                repair
                  ? task.task + '\nCorrect the previous result format: ' + rejected.message
                  : task.task,
                task.resultSchema
              ),
              contextInputs,
              resultSchema: task.resultSchema ?? { type: 'string' }
            }
          );
          if (result.outcome === 'refused') {
            throw new Error(result.message);
          }
          record = result.delegation;
        }
        views.set(task.id, {
          id: task.id,
          state: record.state,
          result: record.result,
          resultValid: record.resultValid,
          failure: record.failure,
          childRunId: record.childRunId
        });
      } catch (error) {
        if (error instanceof RevisionSourceUpdating) continue;
        // A vanished resource or revoked grant invalidates this branch only.
        // Never release a previous attempt's result as a fallback.
        views.set(task.id, {
          ...pending(task.id),
          state: 'failed',
          failure: {
            code: 'revision_task_unavailable',
            message: error instanceof Error ? error.message : '协作资料暂不可用。'
          }
        });
      }
    }
    return { views, reads };
  }

  private async attemptIds(run: RunRecord) {
    const { rows } = await this.options.db.query(
      `SELECT a.id FROM session_revision_attempts a JOIN session_revision_tasks t ON t.id=a.task_id
      JOIN agent_runs r ON r.id=t.parent_id WHERE r.tenant_id=? AND r.session_id=?`,
      [run.tenantId, run.input.sessionContext!.sessionId]
    );
    return new Set(rows.map((v) => String(v.id)));
  }
  async results(run: RunRecord) {
    const { views } = await this.reconcile(run);
    return { attempts: await this.attemptIds(run), tasks: [...views.values()] };
  }

  /** Recheck every source in the child's actual input ancestry at model dispatch. */
  async authorizeChild(run: Pick<RunRecord, 'id' | 'parentRunId' | 'idempotencyKey'>) {
    if (!run.parentRunId) return;
    const db = this.options.db;
    const row = (
      await db.query(
        `SELECT t.id FROM session_revision_attempts a JOIN session_revision_tasks t ON t.id=a.task_id
      WHERE t.parent_id=? AND ?='delegation:'||a.id`,
        [run.parentRunId, run.idempotencyKey]
      )
    ).rows[0];
    if (!row) return;
    const parent = await this.options.runs.getRun(run.parentRunId);
    if (!parent) throw new Error('协作来源不可访问。');
    await this.live(parent);
    const { views } = await this.evaluate(parent, true, String(row.id));
    const attempt = views.get(String(row.id));
    if (!attempt || attempt.childRunId !== run.id || attempt.failure)
      throw new Error('这一步的输入已经更新，宿主将自动调度最新版本。');
  }

  async advance() {
    const rows = await this.options.db.query(
      "SELECT DISTINCT r.id FROM session_revision_tasks t JOIN agent_runs r ON r.id=t.parent_id WHERE r.status='running'"
    );
    const failures: unknown[] = [];
    for (const row of rows.rows) {
      try {
        const run = await this.options.runs.getRun(String(row.id));
        if (run) await this.reconcile(run);
      } catch (error) {
        failures.push(error);
      }
    }
    if (failures.length) throw new AggregateError(failures, '协作任务检查未完成。');
  }

  /** Only verified original material may support an Office publication review.
   * The gateway calls again before dispatch and before committing its review. */
  async publicationSources(run: RunRecord) {
    const { views, reads } = await this.evaluate(run, true);
    await this.requireCurrentResults(run, views);
    return [...reads.values()].map((source) =>
      JSON.stringify({
        name: source.name,
        version: source.version,
        digest: source.digest,
        text: source.text
      })
    );
  }

  async plainReplyContinuation(runId: string) {
    const any = await this.options.db.query(
      'SELECT 1 FROM session_revision_tasks WHERE parent_id=? LIMIT 1',
      [runId]
    );
    if (!any.rows.length) return;
    const run = await this.options.runs.getRun(runId);
    if (!run || run.status !== 'running') return;
    try {
      await this.beforePublish(run);
    } catch {
      return '协作资料或步骤状态已变化。请用 session.delegations 读取当前结果并继续本次任务。确需用户恢复权限时，请用 agent.finish 的 blocked 状态说明哪项资料需要恢复。';
    }
  }

  async beforePublish(run: RunRecord) {
    const { views } = await this.reconcile(run);
    await this.requireCurrentResults(run, views);
  }

  private async requireCurrentResults(run: RunRecord, views: Map<string, View>) {
    if (!views.size) return;
    const blocked = [...views.values()].find((view) => view.failure);
    if (blocked?.failure) throw new Error(blocked.failure.message);
    const calls = await this.options.runs.listNativeToolResults?.(run.id, ['session.delegations']);
    const read = calls?.find((call) => call.tool === 'session.delegations')?.value as
      { delegations?: RevisionTaskResult[] } | undefined;
    if (
      ![...views.values()].every(
        (v) =>
          v.state === 'settled' &&
          v.resultValid &&
          read?.delegations?.some(
            (r) =>
              r.id === v.id &&
              r.state === 'settled' &&
              r.resultValid &&
              isDeepStrictEqual(r.result, v.result)
          )
      )
    )
      throw new Error(
        '协作结果正在更新。请读取 session.delegations，使用更新后的结果继续完成当前任务。'
      );
  }
}
