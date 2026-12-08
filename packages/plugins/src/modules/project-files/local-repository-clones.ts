import { migrateLocalOwnerTables } from '@keeco/identity/portable';
import { createHash } from 'node:crypto';
import { newEntityId } from '@keeco/ids';
import type { SqliteDatabase } from '@keeco/storage/local';
import type { ConnectorInvokeContext } from '@keeco/connections';
import type {
  RemoteRepositoryView,
  RepositoryCloneRequest,
  RepositoryCloneRecoveryReview,
  RepositoryCloneView
} from '@keeco/contracts';
import { ProjectError, type ProjectActor, type SqlProjects } from '../sessions/index.js';
import type { LocalProjectFolders, LocalCloneDirectoryReceipt } from '../projects/local-folders.js';
import {
  NativeRepositoryCloneRunner,
  type RepositoryCloneRunner
} from './repository-clone-runner.js';
import type { Context, Plugin } from '@keeco/cordis';

type Authority = NonNullable<ConnectorInvokeContext['authority']>;
function localOwnerId(authority: Authority): string {
  if (!authority.ownerId) throw new ProjectError('project_denied', '本机所有者不可用。');
  return authority.ownerId;
}
export interface RepositoryCloneStart {
  request: RepositoryCloneRequest;
  repository: RemoteRepositoryView;
  token: string;
  login: string;
  authority: Authority;
}
/** Durable job ownership; secrets and live cancellation handles are deliberately not persisted. */
export class LocalRepositoryClones {
  private readonly lifetime = new AbortController();
  private readonly recoveries = new Set<Promise<unknown>>();
  private readonly jobs = new Map<
    string,
    { cancel: AbortController; done: Promise<void>; record: RepositoryCloneView; settled?: boolean }
  >();
  constructor(
    private readonly db: SqliteDatabase,
    private readonly projects: SqlProjects,
    private readonly folders: LocalProjectFolders,
    private readonly runner: RepositoryCloneRunner = new NativeRepositoryCloneRunner()
  ) {}
  async initialize() {
    await this.db.migrate('repository-clones', 1, [
      {
        sql: `CREATE TABLE repository_clones(
      id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, user_id TEXT NOT NULL, account_id TEXT NOT NULL REFERENCES identity_accounts(id),
      command_key TEXT NOT NULL, digest TEXT NOT NULL, record TEXT NOT NULL, UNIQUE(tenant_id,user_id,command_key))`
      }
    ]);
    await this.db.migrate('repository-clone-recovery', 1, [
      { sql: 'ALTER TABLE repository_clones ADD COLUMN repository_metadata TEXT' },
      { sql: 'ALTER TABLE repository_clones ADD COLUMN download_receipt TEXT' }
    ]);
    await migrateLocalOwnerTables(this.db, 'repository_clones', [
      { table: 'repository_clones', legacyColumn: 'account_id', ownerColumn: 'owner_id' }
    ]);
    for (const row of (
      await this.db.query(
        "SELECT id,record FROM repository_clones WHERE json_extract(record,'$.status') IN ('queued','running','canceling')"
      )
    ).rows) {
      const record = JSON.parse(String(row.record)) as RepositoryCloneView;
      record.status = 'interrupted';
      record.error = '宿主重启，克隆结果未确认。请检查已保留的目标目录；不会自动重复克隆。';
      record.updatedAt = new Date().toISOString();
      await this.db.query('UPDATE repository_clones SET record=? WHERE id=?', [
        JSON.stringify(record),
        row.id!
      ]);
    }
  }
  private async owned(actor: ProjectActor, id?: string) {
    await this.projects.list(actor);
    return this.db.query(
      `SELECT c.id,c.record,c.repository_metadata,c.download_receipt FROM repository_clones c
      JOIN host_owners a ON a.owner_id=c.owner_id AND a.singleton=1
      JOIN identity_users u ON u.id=a.owner_user_id AND u.status='active'
      WHERE c.tenant_id=? AND c.user_id=? AND u.id=? AND u.tenant_id=? ${id ? 'AND c.id=?' : ''} ORDER BY c.id DESC LIMIT 50`,
      [actor.tenantId, actor.userId, actor.userId, actor.tenantId, ...(id ? [id] : [])]
    );
  }
  async list(actor: ProjectActor) {
    return (await this.owned(actor)).rows.map((row) => ({
      ...(this.jobs.get(String(row.id))?.record ??
        (JSON.parse(String(row.record)) as RepositoryCloneView))
    }));
  }
  async get(actor: ProjectActor, id: string) {
    const row = (await this.owned(actor, id)).rows[0];
    if (!row) throw new ProjectError('project_denied', '克隆任务不存在或不可访问。');
    return {
      ...(this.jobs.get(id)?.record ?? (JSON.parse(String(row.record)) as RepositoryCloneView))
    };
  }
  async cancel(actor: ProjectActor, id: string) {
    await this.get(actor, id);
    const job = this.jobs.get(id);
    if (job && ['queued', 'running'].includes(job.record.status)) {
      job.record.status = 'canceling';
      job.cancel.abort();
      // The durable terminal state is written only after the worker has stopped.
    }
    return job ? { ...job.record } : this.get(actor, id);
  }
  private recovery<T>(
    id: string,
    authority: Authority,
    work: (actor: ProjectActor, validate: () => Promise<void>) => Promise<T>
  ) {
    const signal = AbortSignal.any([
      this.lifetime.signal,
      authority.lifetime,
      AbortSignal.timeout(30_000)
    ]);
    const actor = { tenantId: authority.tenantId, userId: authority.userId };
    const validate = async () => {
      signal.throwIfAborted();
      await authority.revalidate();
      signal.throwIfAborted();
    };
    const result = this.db.coordinate(`repository-clone-recovery:${id}`, async () => {
      await validate();
      const job = await this.get(actor, id);
      if (job.connectionId !== authority.connectionId)
        throw new ProjectError('project_denied', '克隆任务不存在或不可访问。');
      return work(actor, validate);
    });
    this.recoveries.add(result);
    void result.finally(() => this.recoveries.delete(result)).catch(() => {});
    return result;
  }
  private async candidate(actor: ProjectActor, id: string) {
    const live = this.jobs.get(id);
    if (live && !live.settled)
      throw new ProjectError('project_unavailable', '任务正在结束，请稍候再检查。');
    const row = (await this.owned(actor, id)).rows[0]!;
    const record = await this.get(actor, id);
    if (!['failed', 'canceled', 'interrupted'].includes(record.status))
      throw new ProjectError('project_unavailable', '此任务尚在执行或已完成，请查看原项目。');
    if (!row.repository_metadata || !row.download_receipt)
      throw new ProjectError(
        'project_unavailable',
        '未记录完整下载结果，不能自动绑定；请检查保留的目录。'
      );
    return {
      record,
      repository: JSON.parse(String(row.repository_metadata)) as RemoteRepositoryView,
      receipt: JSON.parse(String(row.download_receipt)) as LocalCloneDirectoryReceipt
    };
  }
  private revision(id: string, receipt: LocalCloneDirectoryReceipt) {
    return createHash('sha256')
      .update(JSON.stringify([id, receipt]))
      .digest('hex');
  }
  async reviewRecovery(id: string, authority: Authority): Promise<RepositoryCloneRecoveryReview> {
    return this.recovery(id, authority, async (actor, validate) => {
      const review: RepositoryCloneRecoveryReview = {
        jobId: id,
        projectName: '',
        revision: null,
        fileCount: null,
        totalBytes: null,
        destinationKind: 'local-folder',
        unavailableReason: null
      };
      try {
        const candidate = await this.candidate(actor, id);
        review.projectName = candidate.repository.name;
        await this.folders.recoverClone(actor, candidate.receipt);
        review.revision = this.revision(id, candidate.receipt);
      } catch (error) {
        if (!(error instanceof ProjectError) || error.code === 'project_denied') throw error;
        review.unavailableReason = error.message;
      }
      await validate();
      return review;
    });
  }
  async recover(id: string, expectedRevision: string, authority: Authority) {
    return this.recovery(id, authority, async (actor, validate) => {
      const current = await this.get(actor, id);
      if (current.status === 'completed' && current.projectId) {
        await this.folders.access(actor, current.projectId);
        await validate();
        return current;
      }
      const candidate = await this.candidate(actor, id);
      if (expectedRevision !== this.revision(id, candidate.receipt))
        throw new ProjectError('project_conflict', '下载记录已变化，请重新检查。');
      const completed = await this.publish(
        candidate.record,
        candidate.repository,
        candidate.receipt,
        authority,
        validate
      );
      this.jobs.delete(id);
      return completed;
    });
  }
  private async publish(
    record: RepositoryCloneView,
    repository: RemoteRepositoryView,
    receipt: LocalCloneDirectoryReceipt,
    authority: Authority,
    validateAuthority: () => Promise<void>
  ) {
    const actor = { tenantId: authority.tenantId, userId: authority.userId };
    const access = await this.folders.recoverClone(actor, receipt);
    const row = (await this.owned(actor, record.id)).rows[0]!;
    let completed: RepositoryCloneView | undefined;
    try {
      await this.projects.create(
        actor,
        {
          name: repository.name,
          description: repository.description.slice(0, 12000),
          commandKey: `repository-clone:${record.id}`
        },
        access.folder,
        {
          repository: {
            provider: repository.provider,
            connectionId: authority.connectionId,
            externalId: repository.externalId,
            owner: repository.owner,
            repo: repository.name,
            branch: repository.defaultBranch
          },
          validate: async () => {
            await validateAuthority();
            await access.validate();
          },
          statements: (projectId) => {
            completed = {
              ...record,
              projectId,
              status: 'completed',
              phase: 'finished',
              phasePercent: null,
              error: null,
              updatedAt: new Date().toISOString()
            };
            return [
              {
                sql: 'UPDATE repository_clones SET record=? WHERE id=? AND record=? AND owner_id=? RETURNING id',
                params: [
                  JSON.stringify(completed),
                  record.id,
                  row.record!,
                  localOwnerId(authority)
                ],
                expectRows: 1
              }
            ];
          }
        }
      );
      return completed!;
    } catch (error) {
      // A response can fail after COMMIT. Read the durable receipt before reporting failure.
      const saved = (await this.owned(actor, record.id)).rows[0];
      const result = saved && (JSON.parse(String(saved.record)) as RepositoryCloneView | undefined);
      if (result?.status === 'completed' && result.projectId) return result;
      throw error;
    }
  }
  async start(input: RepositoryCloneStart): Promise<RepositoryCloneView> {
    const { authority, request, repository } = input;
    const actor = { tenantId: authority.tenantId, userId: authority.userId };
    this.lifetime.signal.throwIfAborted();
    await authority.revalidate();
    return this.db.coordinate(`repository-clone:${actor.tenantId}:${actor.userId}`, async () => {
      const digest = createHash('sha256')
        .update(
          JSON.stringify([
            repository.provider,
            repository.externalId,
            repository.fullName,
            authority.connectionId,
            request.directoryName,
            request.selectionToken
          ])
        )
        .digest('hex');
      const prior = (
        await this.db.query(
          'SELECT id,digest FROM repository_clones WHERE tenant_id=? AND user_id=? AND command_key=?',
          [actor.tenantId, actor.userId, request.commandKey]
        )
      ).rows[0];
      if (prior) {
        if (prior.digest !== digest)
          throw new ProjectError('project_conflict', '克隆请求内容已经变化，请重新发起。');
        return this.get(actor, String(prior.id));
      }
      const target = await this.folders.prepareChild(
        actor,
        request.selectionToken,
        request.directoryName
      );
      await authority.revalidate();
      const at = new Date().toISOString();
      const record: RepositoryCloneView = {
        id: newEntityId(),
        provider: repository.provider,
        connectionId: authority.connectionId,
        repository: repository.fullName,
        destination: target.path,
        status: 'queued',
        phase: 'preparing',
        phasePercent: null,
        projectId: null,
        error: null,
        createdAt: at,
        updatedAt: at
      };
      await this.db.query(
        'INSERT INTO repository_clones(id,tenant_id,user_id,owner_id,command_key,digest,record,repository_metadata) VALUES(?,?,?,?,?,?,?,?)',
        [
          record.id,
          actor.tenantId,
          actor.userId,
          localOwnerId(authority),
          request.commandKey,
          digest,
          JSON.stringify(record),
          JSON.stringify(repository)
        ]
      );
      const cancel = new AbortController();
      const signal = AbortSignal.any([cancel.signal, this.lifetime.signal, authority.lifetime]);
      const done = this.execute(input, record, target, signal, cancel).then(
        () => {
          this.jobs.delete(record.id);
        },
        () => {
          // Retain the observed terminal state if its durable write fails. Otherwise a
          // stale running row would make clients poll forever after the worker exits.
          record.status = 'interrupted';
          record.error = '执行已结束，但最终状态未能保存。请检查项目与目标目录；不会自动重复克隆。';
          record.updatedAt = new Date().toISOString();
          const job = this.jobs.get(record.id);
          if (job) job.settled = true;
        }
      );
      this.jobs.set(record.id, { cancel, done, record });
      return { ...record };
    });
  }
  private async execute(
    input: RepositoryCloneStart,
    record: RepositoryCloneView,
    target: Awaited<ReturnType<LocalProjectFolders['prepareChild']>>,
    signal: AbortSignal,
    cancel: AbortController
  ) {
    let writes: Promise<unknown> = Promise.resolve();
    const persist = () => {
      record.updatedAt = new Date().toISOString();
      const serialized = JSON.stringify(record);
      const save = () =>
        this.db.query(
          "UPDATE repository_clones SET record=? WHERE id=? AND json_extract(record,'$.status')<>'completed'",
          [serialized, record.id]
        );
      writes = writes.then(save, save);
      return writes;
    };
    let guard: (() => Promise<void>) | undefined,
      monitoring = false,
      refusal: string | undefined;
    const deadline = setTimeout(() => {
      refusal = '克隆超过 10 分钟，已停止；已下载内容保留。';
      cancel.abort();
    }, 600_000);
    const monitor = setInterval(() => {
      if (monitoring || !guard || signal.aborted) return;
      monitoring = true;
      void guard()
        .catch(() => {
          refusal = '账号授权或目标文件夹已变化，克隆已停止；已有内容保留。';
          cancel.abort();
        })
        .finally(() => {
          monitoring = false;
        });
    }, 1000);
    try {
      signal.throwIfAborted();
      await input.authority.revalidate();
      const folder = await target.create();
      guard = async () => {
        signal.throwIfAborted();
        await input.authority.revalidate();
        await folder.validate();
      };
      await guard();
      record.status = 'running';
      await persist();
      await this.runner.run({
        repository: input.repository,
        destination: folder.path,
        token: input.token,
        login: input.login,
        signal,
        validate: guard,
        progress: (phase, percent) => {
          if (
            record.status !== 'running' ||
            (record.phase === phase && record.phasePercent === percent)
          )
            return;
          record.phase = phase;
          record.phasePercent = percent;
          void persist().catch(() => {
            refusal = '无法保存克隆进度，操作已停止；已有内容保留。';
            cancel.abort();
          });
        }
      });
      await guard();
      const receipt = await folder.receipt();
      await guard();
      await this.db.query('UPDATE repository_clones SET download_receipt=? WHERE id=?', [
        JSON.stringify(receipt),
        record.id
      ]);
      record.phase = 'binding';
      record.phasePercent = null;
      await persist();
      Object.assign(
        record,
        await this.publish(record, input.repository, receipt, input.authority, guard)
      );
    } catch (error) {
      record.status = this.lifetime.signal.aborted
        ? 'interrupted'
        : signal.aborted && !refusal
          ? 'canceled'
          : 'failed';
      record.error =
        refusal ??
        (error instanceof ProjectError
          ? error.message
          : signal.aborted
            ? '克隆已停止；已下载内容保留在目标文件夹。'
            : record.phase === 'binding'
              ? '仓库已下载，但项目创建未完成。可检查保留的下载后恢复。'
              : '克隆未完成，请检查仓库、网络和目标目录；已有内容保留。');
    } finally {
      clearInterval(monitor);
      clearTimeout(deadline);
      if (record.status !== 'completed') await persist();
    }
  }
  async dispose() {
    this.lifetime.abort();
    await Promise.allSettled([...this.jobs.values()].map((job) => job.done));
    await Promise.allSettled([...this.recoveries]);
  }
}

declare module '@keeco/cordis' {
  interface Context {
    localRepositoryClones: LocalRepositoryClones;
  }
}
export function createLocalRepositoryClonesPlugin(options: {
  db: SqliteDatabase;
  projects: SqlProjects;
  folders: LocalProjectFolders;
  runner?: RepositoryCloneRunner;
}): Plugin.Object {
  return {
    name: 'keeco-repository-clones',
    provide: ['localRepositoryClones'],
    async apply(ctx: Context) {
      const clones = new LocalRepositoryClones(
        options.db,
        options.projects,
        options.folders,
        options.runner
      );
      await clones.initialize();
      ctx.effect(() => () => clones.dispose());
      ctx.provide('localRepositoryClones', clones);
    }
  };
}
