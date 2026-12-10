import type { StorageEngine } from '@keeco/storage/driver';
import {
  EvaluationError,
  evaluationDigest as digest,
  type EvaluationStore,
  type EvaluationPlan,
  type TrialRecord
} from './types.js';
export class MemoryEvaluationStore implements EvaluationStore {
  readonly plans = new Map<string, EvaluationPlan>();
  readonly trials = new Map<string, TrialRecord>();
  private environments = new Map<string, string>();
  async lockEnvironment(
    parentId: string,
    planDigest: string,
    taskDigest: string,
    environmentDigest: string
  ) {
    const key = parentId + planDigest + taskDigest;
    if (this.environments.has(key) && this.environments.get(key) !== environmentDigest)
      throw new EvaluationError('evaluation_environment_drift');
    this.environments.set(key, environmentDigest);
  }
  private deadlines = new Map<string, number>();
  async deadline(parentId: string, planDigest: string, maxWallTimeMs: number) {
    const key = parentId + planDigest;
    const value = this.deadlines.get(key) ?? Date.now() + maxWallTimeMs;
    this.deadlines.set(key, value);
    return value;
  }
  exposeDevelopment: EvaluationStore['exposeDevelopment'] = async (actor, tasks) => {
    for (const task of tasks) {
      const key = digest({ tenantId: actor.tenantId, userId: actor.userId, task });
      if (!this.finals.has(key)) this.finals.set(key, 'development');
    }
  };
  private calls = new Map<string, number>();
  private finals = new Map<string, string>();
  async plan(plan: EvaluationPlan) {
    const old = [...this.plans.values()].find((p) => p.digest === plan.digest);
    if (old) return structuredClone(old);
    this.plans.set(plan.id, structuredClone(plan));
    return structuredClone(plan);
  }
  async getPlan(id: string) {
    return structuredClone(this.plans.get(id));
  }
  async begin(record: TrialRecord, maxTrials: number) {
    const old = this.trials.get(record.key);
    if (old) return { fresh: false, record: structuredClone(old) };
    if (
      [...this.trials.values()].filter(
        (r) => r.parentId === record.parentId && r.planDigest === record.planDigest
      ).length >= maxTrials
    )
      throw new EvaluationError('evaluation_trial_budget_exhausted');
    this.trials.set(record.key, structuredClone(record));
    return { fresh: true, record };
  }
  async finish(record: TrialRecord) {
    this.trials.set(record.key, structuredClone(record));
  }
  async reserveCall(record: TrialRecord, limit: number) {
    const key = `${record.parentId}:${record.planDigest}`;
    const used = this.calls.get(key) ?? 0;
    if (used >= limit) throw new EvaluationError('evaluation_model_budget_exhausted');
    this.calls.set(key, used + 1);
  }
  claimFinal: EvaluationStore['claimFinal'] = async (
    actor,
    _lineageId,
    tasks,
    parentId,
    candidates
  ) => {
    const claim = digest({ parentId, candidates: [...candidates].sort() });
    const keys = tasks.map((task) =>
      digest({ tenantId: actor.tenantId, userId: actor.userId, task })
    );
    if (keys.some((key) => this.finals.has(key) && this.finals.get(key) !== claim))
      throw new EvaluationError('evaluation_final_already_exposed');
    keys.forEach((key) => this.finals.set(key, claim));
  };
}
const json = <T>(value: unknown): T => JSON.parse(String(value)) as T;

export class SqlEvaluationStore implements EvaluationStore {
  constructor(private readonly engine: StorageEngine) {}
  async lockEnvironment(
    parentId: string,
    planDigest: string,
    taskDigest: string,
    environmentDigest: string
  ) {
    const { rows } = await this.engine.query(
      'INSERT INTO evaluation_environments(parent_id,plan_digest,task_digest,environment_digest) VALUES(?,?,?,?) ON CONFLICT(parent_id,plan_digest,task_digest) DO UPDATE SET task_digest=EXCLUDED.task_digest RETURNING environment_digest',
      [parentId, planDigest, taskDigest, environmentDigest]
    );
    if (rows[0]!['environment_digest'] !== environmentDigest)
      throw new EvaluationError('evaluation_environment_drift');
  }
  async plan(plan: EvaluationPlan) {
    const { rows } = await this.engine.query(
      'INSERT INTO evaluation_plans(id,digest,body) VALUES(?,?,?) ON CONFLICT(digest) DO UPDATE SET digest=EXCLUDED.digest RETURNING body',
      [plan.id, plan.digest, JSON.stringify(plan)]
    );
    return json<EvaluationPlan>(rows[0]!['body']);
  }
  async getPlan(id: string) {
    const { rows } = await this.engine.query('SELECT body FROM evaluation_plans WHERE id=?', [id]);
    return rows[0] ? json<EvaluationPlan>(rows[0]['body']) : undefined;
  }
  begin(record: TrialRecord, limit: number) {
    return this.engine.transact(async (tx) => {
      await tx.lock(`evaluation:${record.parentId}:${record.planDigest}`);
      const old = (
        await tx.query('SELECT body FROM evaluation_trials WHERE request_key=?', [record.key])
      ).rows[0];
      if (old) return { fresh: false, record: json<TrialRecord>(old['body']) };
      const used = (
        await tx.query(
          'SELECT COUNT(*) AS count FROM evaluation_trials WHERE parent_id=? AND plan_digest=?',
          [record.parentId, record.planDigest]
        )
      ).rows[0]!['count'];
      if (Number(used) >= limit) throw new EvaluationError('evaluation_trial_budget_exhausted');
      await tx.query(
        'INSERT INTO evaluation_trials(id,request_key,parent_id,plan_digest,body) VALUES(?,?,?,?,?)',
        [record.id, record.key, record.parentId, record.planDigest, JSON.stringify(record)]
      );
      return { fresh: true, record };
    });
  }
  async finish(record: TrialRecord) {
    await this.engine.query('UPDATE evaluation_trials SET body=? WHERE id=? AND request_key=?', [
      JSON.stringify(record),
      record.id,
      record.key
    ]);
  }
  async deadline(parentId: string, planDigest: string, maxWallTimeMs: number) {
    const { rows } = await this.engine.query(
      'INSERT INTO evaluation_budgets(parent_id,plan_digest,calls,deadline) VALUES(?,?,0,?) ON CONFLICT(parent_id,plan_digest) DO UPDATE SET deadline=COALESCE(evaluation_budgets.deadline,EXCLUDED.deadline) RETURNING deadline',
      [parentId, planDigest, new Date(Date.now() + maxWallTimeMs).toISOString()]
    );
    return new Date(String(rows[0]!['deadline'])).getTime();
  }
  exposeDevelopment: EvaluationStore['exposeDevelopment'] = async (
    actor,
    tasks,
    parentId,
    lineageId
  ) => {
    for (const task of tasks)
      await this.engine.query(
        'INSERT INTO evaluation_final_uses(content_key,claim,parent_id,lineage_id) VALUES(?,?,?,?) ON CONFLICT(content_key) DO NOTHING',
        [
          digest({ tenantId: actor.tenantId, userId: actor.userId, task }),
          'development',
          parentId,
          lineageId
        ]
      );
  };
  async reserveCall(record: TrialRecord, limit: number) {
    const { rows } = await this.engine.query(
      'INSERT INTO evaluation_budgets(parent_id,plan_digest,calls) VALUES(?,?,1) ON CONFLICT(parent_id,plan_digest) DO UPDATE SET calls=evaluation_budgets.calls+1 WHERE evaluation_budgets.calls<? RETURNING calls',
      [record.parentId, record.planDigest, limit]
    );
    if (rows.length === 0) throw new EvaluationError('evaluation_model_budget_exhausted');
  }
  claimFinal: EvaluationStore['claimFinal'] = (actor, lineageId, tasks, parentId, candidates) => {
    const claim = digest({ parentId, candidates: [...candidates].sort() });
    return this.engine.transact(async (tx) => {
      for (const task of [...tasks].sort()) {
        const { rows } = await tx.query(
          'INSERT INTO evaluation_final_uses(content_key,claim,parent_id,lineage_id) VALUES(?,?,?,?) ON CONFLICT(content_key) DO UPDATE SET content_key=EXCLUDED.content_key RETURNING claim',
          [
            digest({ tenantId: actor.tenantId, userId: actor.userId, task }),
            claim,
            parentId,
            lineageId
          ]
        );
        if (rows[0]!['claim'] !== claim)
          throw new EvaluationError('evaluation_final_already_exposed');
      }
    });
  };
}
