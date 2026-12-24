import { KernelRefusal, type KernelInstallation, type KernelPort } from '@keeco/harness/kernel';
import { newEntityId } from '@keeco/ids';
import type { Call, Json, JobCall, JobOptions, JobPlan, Jobs } from '@keeco/kernel-api';
import { defineTable, type EngineValue, type StorageEngine } from '@keeco/storage/driver';
import {
  pluginOf,
  type KernelAdmission,
  type KernelOwner,
  type OpenTransactions
} from './kernel-admission.js';

export const kernelPluginJobsTable = defineTable({
  name: 'kernel_plugin_jobs',
  columns: {
    id: { type: 'text', primaryKey: true },
    plugin: { type: 'text' },
    owner_id: { type: 'text' },
    tenant_id: { type: 'text' },
    user_id: { type: 'text' },
    plan_key: { type: 'text' },
    job: { type: 'text' },
    payload: { type: 'text' },
    every_minutes: { type: 'integer', nullable: true },
    /** Null once a plan has been given up. */
    due_at: { type: 'timestamp', nullable: true },
    attempt: { type: 'integer' },
    lease_id: { type: 'text', nullable: true },
    lease_until: { type: 'timestamp', nullable: true }
  },
  unique: [['plugin', 'owner_id', 'plan_key']],
  indexes: [{ name: 'kernel_plugin_jobs_due', columns: ['due_at', 'id'] }]
});

export interface KernelJobsTarget {
  readonly engine: StorageEngine;
  readonly admission: KernelAdmission;
  failed(error: unknown, job?: { readonly plugin: string; readonly job: string }): void;
}
interface Defined {
  readonly plugin: string;
  readonly job: string;
  readonly installation: KernelInstallation;
  readonly options: JobOptions;
  readonly handler: (job: JobCall) => Promise<void>;
}
type Row = Record<string, EngineValue>;

const MINUTE = 60_000;
const POLL = 15_000;
/** A run that outlives its lease is aborted, because another host may then repeat it. */
const LEASE = 5 * MINUTE;
const MAX_ATTEMPTS = 8;
const BATCH = 50;
const PARALLEL = 4;
/** A plugin's own keys cannot take the name of a plan the kernel keeps for `everyMinutes`. */
const standing = (job: string) => `@${job}`;
const after = (now: string, milliseconds: number) =>
  new Date(Date.parse(now) + milliseconds).toISOString();
const minutes = (value: number) => {
  if (!Number.isInteger(value) || value < 1) throw new TypeError('A job repeats in whole minutes.');
  return value;
};

/** The `jobs` capability of a host composition, and the clock that runs what is due. */
export class KernelJobs implements KernelPort<'jobs'> {
  private readonly defined = new Map<string, Defined>();
  private readonly running = new Set<string>();
  private target: KernelJobsTarget | undefined;
  constructor(private readonly transactions: OpenTransactions) {}

  connect(target: KernelJobsTarget): void {
    if (this.target) throw new Error('kernel jobs are already connected');
    this.target = target;
  }

  open(installation: KernelInstallation): Jobs {
    const plugin = pluginOf(installation);
    const planned = async (
      call: Call,
      statement: (owner: KernelOwner, now: string) => [string, EngineValue[]]
    ) => {
      if (!this.target) throw new KernelRefusal('unavailable', 'Jobs are not ready here.');
      const { engine, admission } = this.target;
      const open = this.transactions.of(call);
      if (open) {
        await open.tx.query(...statement(open.owner, await open.tx.now()));
        return;
      }
      await admission.admit({ plugin, source: installation.calls.sourceOf(call) }, (owner) =>
        engine.transact(async (tx) => {
          await tx.query(...statement(owner, await tx.now()));
        })
      );
    };
    return {
      define: (job, handler, options = {}) => {
        if (options.everyMinutes !== undefined) minutes(options.everyMinutes);
        const id = JSON.stringify([plugin, job]);
        return installation.entry.effect(() => {
          if (this.defined.has(id)) throw new Error(`job ${job} is already defined`);
          this.defined.set(id, { plugin, job, installation, options, handler });
          return () => this.defined.delete(id);
        }, `kernel job ${job}`);
      },
      schedule: async (call, plan) => {
        if (!this.defined.has(JSON.stringify([plugin, plan.job])))
          throw new TypeError(`job ${plan.job} is not defined`);
        if (!plan.key || plan.key.length > 200 || plan.key.startsWith('@'))
          throw new TypeError('A plan key has 1 to 200 characters and does not start with @.');
        const first = 'at' in plan.when ? Date.parse(plan.when.at) : null;
        if (Number.isNaN(first)) throw new TypeError('A job is due at an ISO-8601 instant.');
        const every = 'everyMinutes' in plan.when ? minutes(plan.when.everyMinutes) : null;
        await planned(call, (owner, now) => [
          UPSERT,
          values(plugin, owner, plan, every, new Date(first ?? Date.parse(now)).toISOString())
        ]);
      },
      cancel: (call, key) =>
        planned(call, (owner) => [
          'DELETE FROM kernel_plugin_jobs WHERE plugin = ? AND owner_id = ? AND plan_key = ?',
          [plugin, owner.id, key]
        ])
    };
  }

  /** Runs what is due until the returned function is called, which waits for the runs in flight. */
  start(): () => Promise<void> {
    const stopping = new AbortController();
    let flight: Promise<void> | undefined;
    const pass = () => {
      flight ??= this.runDue(stopping.signal)
        .catch((error) => this.target?.failed(error))
        .finally(() => (flight = undefined));
    };
    const timer = setInterval(pass, POLL);
    (timer as { unref?(): void }).unref?.();
    pass();
    return async () => {
      stopping.abort();
      clearInterval(timer);
      await flight;
    };
  }

  /** One pass of the clock. */
  async runDue(stopping: AbortSignal = new AbortController().signal): Promise<void> {
    const target = this.target;
    if (!target) return;
    for (const { plugin, job, options } of [...this.defined.values()])
      if (options.everyMinutes !== undefined) {
        const key = standing(job);
        for (const owner of await target.admission.unplanned(plugin, key, BATCH)) {
          const { rows } = await target.engine.query(
            'SELECT id FROM kernel_plugin_jobs WHERE plugin = ? AND owner_id = ? AND plan_key = ?',
            [plugin, owner.id, key]
          );
          if (!rows.length)
            await target.engine.query(
              PLAN + ' ON CONFLICT (plugin, owner_id, plan_key) DO NOTHING',
              values(plugin, owner, { job, key }, options.everyMinutes, await target.engine.now())
            );
        }
      }
    const jobs = [...this.defined.values()];
    if (!jobs.length) return;
    const waiting = new Set<string>();
    while (!stopping.aborted) {
      const now = await target.engine.now();
      const { rows } = await target.engine.query(
        `SELECT * FROM kernel_plugin_jobs
          WHERE due_at <= ? AND (lease_until IS NULL OR lease_until <= ?)
            AND (${jobs.map(() => '(plugin = ? AND job = ?)').join(' OR ')})
          ORDER BY due_at, id LIMIT ?`,
        [now, now, ...jobs.flatMap(({ plugin, job }) => [plugin, job]), BATCH]
      );
      const due = rows.filter(
        ({ id }) => !this.running.has(String(id)) && !waiting.has(String(id))
      );
      if (!due.length) return;
      for (const { id } of due) waiting.add(String(id));
      const next = async (): Promise<void> => {
        for (let row = due.shift(); row && !stopping.aborted; row = due.shift())
          await this.run(target, row, stopping).catch((error) =>
            target.failed(error, { plugin: String(row!['plugin']), job: String(row!['job']) })
          );
      };
      await Promise.all(Array.from({ length: PARALLEL }, next));
    }
  }

  private async run(target: KernelJobsTarget, row: Row, stopping: AbortSignal): Promise<void> {
    const { engine, admission } = target;
    const id = String(row['id']);
    const plugin = String(row['plugin']);
    const job = String(row['job']);
    const defined = this.defined.get(JSON.stringify([plugin, job]));
    if (!defined) return;
    const owner = {
      id: String(row['owner_id']),
      tenantId: String(row['tenant_id']),
      userId: String(row['user_id'])
    };
    const now = await engine.now();
    const source = await admission.restore(plugin, owner);
    if (!source) {
      await engine.query(
        `UPDATE kernel_plugin_jobs SET lease_until = ?
          WHERE plugin = ? AND owner_id = ? AND due_at <= ? AND (lease_until IS NULL OR lease_until <= ?)`,
        [after(now, LEASE), plugin, owner.id, now, now]
      );
      return;
    }
    const lease = newEntityId();
    const attempt = Number(row['attempt']) + 1;
    const claimed = await engine.query(
      `UPDATE kernel_plugin_jobs SET attempt = ?, lease_id = ?, lease_until = ?
        WHERE id = ? AND due_at = ? AND (lease_until IS NULL OR lease_until <= ?) RETURNING id`,
      [attempt, lease, after(now, LEASE), id, row['due_at']!, now]
    );
    if (!claimed.rows.length) return;
    this.running.add(id);
    const late = new AbortController();
    const timer = setTimeout(() => late.abort(), LEASE);
    let failure: unknown;
    let done = false;
    try {
      await defined.installation.calls.run(
        {
          ...source,
          origin: 'job',
          ...(defined.options.permission ? { permission: defined.options.permission } : {}),
          signal: AbortSignal.any([stopping, late.signal])
        },
        (call: JobCall) => defined.handler(call),
        {
          key: String(row['plan_key']),
          payload: JSON.parse(String(row['payload'])) as Json,
          attempt
        }
      );
      done = true;
    } catch (error) {
      failure = error;
    } finally {
      clearTimeout(timer);
      this.running.delete(id);
    }
    // A plan replaced or canceled meanwhile has another id or none, so nothing below touches it.
    const settle = (dueAt: string | null, tried: number) =>
      engine.query(
        `UPDATE kernel_plugin_jobs SET due_at = ?, attempt = ?, lease_id = NULL, lease_until = NULL
          WHERE id = ? AND lease_id = ?`,
        [dueAt, tried, id, lease]
      );
    const every =
      row['plan_key'] === standing(job)
        ? (defined.options.everyMinutes ?? null)
        : row['every_minutes'] === null
          ? null
          : Number(row['every_minutes']);
    const settled = await engine.now();
    if (!done && stopping.aborted) await settle(now, attempt - 1);
    else if (!done && attempt < MAX_ATTEMPTS)
      await settle(after(settled, Math.min(2 ** (attempt - 1), 60) * MINUTE), attempt);
    else if (every !== null) await settle(after(settled, every * MINUTE), 0);
    else if (done)
      await engine.query('DELETE FROM kernel_plugin_jobs WHERE id = ? AND lease_id = ?', [
        id,
        lease
      ]);
    else await settle(null, attempt);
    if (!done && !stopping.aborted) throw failure;
  }
}

const COLUMNS =
  'id, plugin, owner_id, tenant_id, user_id, plan_key, job, payload, every_minutes, due_at';
const PLAN = `INSERT INTO kernel_plugin_jobs (${COLUMNS}, attempt)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)`;
const UPSERT = `${PLAN} ON CONFLICT (plugin, owner_id, plan_key) DO UPDATE SET
  ${COLUMNS.split(', ')
    .map((column) => `${column} = excluded.${column}`)
    .join(', ')}, attempt = 0, lease_id = NULL, lease_until = NULL`;
const values = (
  plugin: string,
  owner: KernelOwner,
  { key, job, payload = null }: Pick<JobPlan, 'key' | 'job' | 'payload'>,
  every: number | null,
  dueAt: string
): EngineValue[] => [
  newEntityId(),
  plugin,
  owner.id,
  owner.tenantId,
  owner.userId,
  key,
  job,
  JSON.stringify(payload),
  every,
  dueAt
];
