import { createHash } from 'node:crypto';
import { newEntityId } from '@keeco/ids';
import type { RemoteRepositoryView, RepositoryCloneView } from '@keeco/contracts';
import type { EngineValue, StorageEngine, StorageTransaction } from '@keeco/storage';
import {
  ProjectError,
  isExpectationFailure,
  type ProjectActor,
  type ProjectOwner,
  type ProjectOwners
} from '@keeco/plugins/sessions';

export interface RepositoryCloneAdmission {
  actor: ProjectActor;
  accountId: string;
  connectionId: string;
  commandKey: string;
  repository: RemoteRepositoryView;
  name: string;
  /** Re-proves the live connection grant, never a credential or client-supplied proof. */
  validate(): Promise<void>;
}

/** Publishes the project and reads the connector authority inside the receipt's transaction. */
export type RepositoryClonePublication = (
  tx: StorageTransaction,
  owner: ProjectOwner,
  projectId: string
) => Promise<void>;

const active = new Set<RepositoryCloneView['status']>(['queued', 'running', 'canceling']);
const lost = () =>
  new ProjectError('project_unavailable', '克隆执行归属已失效，请核对已有结果，不要重复克隆。');
const denied = () => new ProjectError('project_denied', '克隆任务不存在或不可访问。');
const text = (value: EngineValue | undefined) => (value == null ? null : String(value));
const after = (instant: string, ms: number) => new Date(Date.parse(instant) + ms).toISOString();

/**
 * Shared ledger ownership. Expiry only records uncertainty; it never grants
 * another executor a retry. Every write to a job row is one statement or
 * starts with a write to that row, so a writer that decides from it holds it.
 */
export class SqlRepositoryCloneStore {
  readonly ownerId = newEntityId();
  constructor(
    private readonly engine: StorageEngine,
    private readonly projects: ProjectOwners,
    private readonly leaseMs = 30_000
  ) {
    if (!Number.isInteger(leaseMs) || leaseMs < 1000 || leaseMs > 300_000)
      throw new Error('Invalid repository clone owner lease');
  }
  /** The actor's account owner; a clone job belongs to an account. */
  private async owner(actor: ProjectActor): Promise<ProjectOwner> {
    const owner = await this.projects.ownership(actor);
    if (owner?.kind !== 'account') throw denied();
    return owner;
  }
  private projected(record: string, cancel: boolean): RepositoryCloneView {
    const view = JSON.parse(record) as RepositoryCloneView;
    return cancel && active.has(view.status) ? { ...view, status: 'canceling' } : view;
  }
  async claim(input: RepositoryCloneAdmission) {
    await input.validate();
    if ((await this.owner(input.actor)).id !== input.accountId) throw denied();
    const digest = createHash('sha256')
      .update(
        JSON.stringify([
          input.accountId,
          input.connectionId,
          input.repository.provider,
          input.repository.externalId,
          input.repository.fullName,
          input.name
        ])
      )
      .digest('hex');
    const now = new Date().toISOString();
    const record: RepositoryCloneView = {
      id: newEntityId(),
      provider: input.repository.provider,
      connectionId: input.connectionId,
      repository: input.repository.fullName,
      destination: input.name,
      status: 'queued',
      phase: 'preparing',
      phasePercent: null,
      projectId: null,
      error: null,
      createdAt: now,
      updatedAt: now
    };
    const created = await this.engine.transact(async (tx) =>
      tx.query(
        `INSERT INTO repository_clone_jobs(id,tenant_id,user_id,account_id,connection_id,command_key,digest,
          record,owner_id,lease_expires_at,project_id,repository)
         VALUES(?,?,?,?,?,?,?,?,?,?,?,?)
         ON CONFLICT(tenant_id,user_id,command_key) DO NOTHING RETURNING id`,
        [
          record.id,
          input.actor.tenantId,
          input.actor.userId,
          input.accountId,
          input.connectionId,
          input.commandKey,
          digest,
          JSON.stringify(record),
          this.ownerId,
          after(await tx.now(), this.leaseMs),
          newEntityId(),
          JSON.stringify(input.repository)
        ]
      )
    );
    const row = (
      await this.engine.query(
        'SELECT id,digest,project_id FROM repository_clone_jobs WHERE tenant_id=? AND user_id=? AND command_key=?',
        [input.actor.tenantId, input.actor.userId, input.commandKey]
      )
    ).rows[0];
    if (!row) throw lost();
    if (row['digest'] !== digest)
      throw new ProjectError('project_conflict', '克隆请求内容已变化，请保留原请求查询结果。');
    await input.validate();
    return {
      created: created.rows.length === 1,
      projectId: String(row['project_id']),
      record: await this.get(input.actor, String(row['id']))
    };
  }
  /** A replacement API may expose an expired job, but cannot declare its process stopped. */
  private async expire(actor: ProjectActor, accountId: string) {
    const now = await this.engine.now();
    const expired = (
      await this.engine.query(
        `SELECT id,record FROM repository_clone_jobs
         WHERE tenant_id=? AND user_id=? AND account_id=? AND NOT terminal AND lease_expires_at<=?`,
        [actor.tenantId, actor.userId, accountId, now]
      )
    ).rows;
    for (const row of expired) {
      const record = String(row['record']);
      // Unchanged since it was read: a heartbeat or result write in between keeps the job.
      await this.engine.query(
        `UPDATE repository_clone_jobs SET terminal=TRUE,record=?
         WHERE id=? AND NOT terminal AND lease_expires_at<=? AND record=?`,
        [
          JSON.stringify({
            ...(JSON.parse(record) as RepositoryCloneView),
            status: 'interrupted',
            updatedAt: now,
            error: '执行实例已失联，结果尚未确认。请核对已保留内容；不会自动重复克隆。'
          }),
          String(row['id']),
          now,
          record
        ]
      );
    }
  }
  async list(actor: ProjectActor) {
    const accountId = (await this.owner(actor)).id;
    await this.expire(actor, accountId);
    const rows = (
      await this.engine.query(
        `SELECT record,cancel_requested FROM repository_clone_jobs
         WHERE tenant_id=? AND user_id=? AND account_id=? ORDER BY id DESC LIMIT 50`,
        [actor.tenantId, actor.userId, accountId]
      )
    ).rows;
    await this.owner(actor);
    return rows.map((row) => this.projected(String(row['record']), row['cancel_requested'] === 1));
  }
  async get(actor: ProjectActor, id: string) {
    const accountId = (await this.owner(actor)).id;
    await this.expire(actor, accountId);
    const row = (
      await this.engine.query(
        `SELECT record,cancel_requested FROM repository_clone_jobs
         WHERE id=? AND tenant_id=? AND user_id=? AND account_id=?`,
        [id, actor.tenantId, actor.userId, accountId]
      )
    ).rows[0];
    if (!row) throw denied();
    await this.owner(actor);
    return this.projected(String(row['record']), row['cancel_requested'] === 1);
  }
  async cancel(actor: ProjectActor, id: string) {
    const record = await this.get(actor, id);
    if (active.has(record.status))
      await this.engine.query(
        `UPDATE repository_clone_jobs SET cancel_requested=TRUE
         WHERE id=? AND tenant_id=? AND user_id=? AND NOT terminal`,
        [id, actor.tenantId, actor.userId]
      );
    return this.get(actor, id);
  }
  /** Runs one write of this executor that changes nothing unless its lease is live at the database's clock. */
  private leased(sql: string, params: (now: string) => EngineValue[]) {
    return this.engine.transact(async (tx) => tx.query(sql, params(await tx.now())));
  }
  /** Called only after the runner exits successfully and releases its containers. */
  async downloaded(id: string, identity: { dev: number; ino: number }) {
    const result = await this.leased(
      `UPDATE repository_clone_jobs SET download_identity=?
       WHERE id=? AND owner_id=? AND NOT terminal AND NOT cancel_requested
       AND lease_expires_at>? RETURNING id`,
      (now) => [JSON.stringify({ dev: identity.dev, ino: identity.ino }), id, this.ownerId, now]
    );
    if (result.rows.length !== 1) throw lost();
  }
  async recoveryCandidate(actor: ProjectActor, id: string, connectionId: string) {
    await this.get(actor, id);
    const accountId = (await this.owner(actor)).id;
    const row = (
      await this.engine.query(
        `SELECT record,project_id,repository,download_identity,terminal FROM repository_clone_jobs
         WHERE id=? AND tenant_id=? AND user_id=? AND account_id=? AND connection_id=?`,
        [id, actor.tenantId, actor.userId, accountId, connectionId]
      )
    ).rows[0];
    if (!row) throw denied();
    const repository = text(row['repository']);
    const identity = text(row['download_identity']);
    return {
      record: JSON.parse(String(row['record'])) as RepositoryCloneView,
      projectId: String(row['project_id']),
      repository: repository ? (JSON.parse(repository) as RemoteRepositoryView) : null,
      identity: identity ? (JSON.parse(identity) as { dev: number; ino: number }) : null,
      terminal: row['terminal'] === 1
    };
  }
  /**
   * Inside the receipt's transaction: the owner's identity rows and the
   * published project are held to what the decision relied on, and the
   * receipt changes only from the record that was read.
   */
  private async complete(
    tx: StorageTransaction,
    actor: ProjectActor,
    owner: ProjectOwner,
    projectId: string,
    publication: RepositoryClonePublication,
    missing: () => ProjectError
  ) {
    try {
      await tx.guard(owner.guards);
    } catch (error) {
      if (isExpectationFailure(error)) throw denied();
      throw error;
    }
    await publication(tx, owner, projectId);
    try {
      await tx.guard([
        {
          sql: `SELECT id FROM projects WHERE id=? AND tenant_id=? AND owner_user_id=? AND ${owner.column}=?`,
          params: [projectId, actor.tenantId, actor.userId, owner.id],
          expectRows: 1
        }
      ]);
    } catch (error) {
      if (isExpectationFailure(error)) throw missing();
      throw error;
    }
  }
  /**
   * The host holds the workspace lock and has reviewed the complete retained
   * download. Never revives execution ownership or reruns the download;
   * `prepare` does the slow checks, then the project and its receipt commit
   * together only while the job is still the one that was read.
   */
  async publishRecovery(
    actor: ProjectActor,
    id: string,
    connectionId: string,
    prepare: () => Promise<void>,
    publication: RepositoryClonePublication
  ) {
    const owner = await this.owner(actor);
    const columns = 'record,project_id,terminal,download_identity,repository';
    const where = 'id=? AND tenant_id=? AND user_id=? AND account_id=? AND connection_id=?';
    const params = [id, actor.tenantId, actor.userId, owner.id, connectionId];
    const read = (
      await this.engine.query(`SELECT ${columns} FROM repository_clone_jobs WHERE ${where}`, params)
    ).rows[0];
    if (!read) throw denied();
    const record = JSON.parse(String(read['record'])) as RepositoryCloneView;
    const projectId = String(read['project_id']);
    if (record.status === 'completed') {
      const project = await this.engine.query(
        `SELECT id FROM projects WHERE id=? AND tenant_id=? AND owner_user_id=? AND ${owner.column}=?`,
        [projectId, actor.tenantId, actor.userId, owner.id]
      );
      if (!project.rows.length) throw lost();
      return record;
    }
    if (
      read['terminal'] !== 1 ||
      !read['download_identity'] ||
      !read['repository'] ||
      !['failed', 'canceled', 'interrupted'].includes(record.status)
    )
      throw lost();
    await prepare();
    const complete: RepositoryCloneView = {
      ...record,
      status: 'completed',
      phase: 'finished',
      phasePercent: null,
      projectId,
      error: null,
      updatedAt: new Date().toISOString()
    };
    await this.engine.transact(async (tx) => {
      const held = (
        await tx.query(
          `UPDATE repository_clone_jobs SET record=record WHERE ${where} RETURNING ${columns}`,
          params
        )
      ).rows[0];
      if (
        !held ||
        held['record'] !== read['record'] ||
        held['project_id'] !== read['project_id'] ||
        held['terminal'] !== 1 ||
        held['download_identity'] !== read['download_identity'] ||
        held['repository'] !== read['repository']
      )
        throw lost();
      await this.complete(tx, actor, owner, projectId, publication, denied);
      await tx.query('UPDATE repository_clone_jobs SET record=? WHERE id=?', [
        JSON.stringify(complete),
        id
      ]);
    });
    return complete;
  }
  /** A failed renewal fences every later progress/result write by this executor. */
  async heartbeat(id: string) {
    const row = (
      await this.engine.transact(async (tx) => {
        const now = await tx.now();
        return tx.query(
          `UPDATE repository_clone_jobs SET lease_expires_at=?
           WHERE id=? AND owner_id=? AND NOT terminal AND lease_expires_at>?
           RETURNING cancel_requested`,
          [after(now, this.leaseMs), id, this.ownerId, now]
        );
      })
    ).rows[0];
    if (!row) throw lost();
    return { canceled: row['cancel_requested'] === 1 };
  }
  /**
   * Publishes the project and its completed receipt in one transaction. The
   * caller has prepared the private workspace for the reserved ID and done
   * its slow checks; the receipt commits only under this executor's live
   * lease, before any cancellation, from the record that was read.
   */
  async publish(actor: ProjectActor, id: string, publication: RepositoryClonePublication) {
    const owner = await this.owner(actor);
    const read = (
      await this.engine.query(
        `SELECT record,project_id,cancel_requested FROM repository_clone_jobs
         WHERE id=? AND owner_id=? AND tenant_id=? AND user_id=? AND account_id=?
         AND NOT terminal AND lease_expires_at>?`,
        [id, this.ownerId, actor.tenantId, actor.userId, owner.id, await this.engine.now()]
      )
    ).rows[0];
    if (!read) throw lost();
    const canceled = () => new ProjectError('project_busy', '克隆已请求取消，未创建项目。');
    if (read['cancel_requested'] === 1) throw canceled();
    const record = JSON.parse(String(read['record'])) as RepositoryCloneView;
    if (record.status !== 'running' || record.phase !== 'binding') throw lost();
    const projectId = String(read['project_id']);
    const complete: RepositoryCloneView = {
      ...record,
      status: 'completed',
      phase: 'finished',
      phasePercent: null,
      projectId,
      error: null,
      updatedAt: new Date().toISOString()
    };
    await this.engine.transact(async (tx) => {
      const held = (
        await tx.query(
          `UPDATE repository_clone_jobs SET record=record
           WHERE id=? AND owner_id=? AND tenant_id=? AND user_id=? AND account_id=?
           AND NOT terminal AND lease_expires_at>? RETURNING record,project_id,cancel_requested`,
          [id, this.ownerId, actor.tenantId, actor.userId, owner.id, await tx.now()]
        )
      ).rows[0];
      if (!held || held['record'] !== read['record'] || held['project_id'] !== read['project_id'])
        throw lost();
      if (held['cancel_requested'] === 1) throw canceled();
      await this.complete(
        tx,
        actor,
        owner,
        projectId,
        publication,
        () => new ProjectError('project_unavailable', '项目尚未完成创建，不能确认克隆成功。')
      );
      const updated = await tx.query(
        `UPDATE repository_clone_jobs SET record=?,terminal=TRUE
         WHERE id=? AND owner_id=? AND NOT terminal AND lease_expires_at>? RETURNING id`,
        [JSON.stringify(complete), id, this.ownerId, await tx.now()]
      );
      if (updated.rows.length !== 1) throw lost();
    });
    return complete;
  }
  async save(record: RepositoryCloneView) {
    if (record.status === 'queued' || record.status === 'completed')
      throw new Error('Clone admission and publication require their owning transactions');
    const result = await this.leased(
      `UPDATE repository_clone_jobs SET record=?,terminal=?
       WHERE id=? AND owner_id=? AND NOT terminal AND lease_expires_at>?
       AND (NOT cancel_requested OR ?=1) RETURNING id`,
      (now) => [
        JSON.stringify(record),
        active.has(record.status) ? 0 : 1,
        record.id,
        this.ownerId,
        now,
        record.status === 'canceling' ||
        record.status === 'canceled' ||
        record.status === 'interrupted'
          ? 1
          : 0
      ]
    );
    if (result.rows.length !== 1) throw lost();
  }
}
