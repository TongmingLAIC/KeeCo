import { lstat, mkdir, realpath } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { dirname, resolve } from 'node:path';
import type { Pool } from 'pg';
import { postgresEngine, type StorageTransaction } from '@keeco/storage';
import {
  projectCreateSchema,
  type RemoteRepositoryView,
  type RepositoryCloneView,
  type RepositoryCloneRecoveryReview
} from '@keeco/contracts';
import type { ConnectorAuthorityReader, ConnectorInvokeContext } from '@keeco/connections';
import type { RepositoryCloneRunner } from '@keeco/plugins/composition/libraries/repository/index';
import { createImportedProject, pgProjects, ProjectError, type ProjectActor } from '@keeco/session';
import { ContainerRepositoryCloneRunner } from './repository-clone-runtime.js';
import { SqlRepositoryCloneStore } from './repository-clone-store.js';
import { readRepositoryCloneImport } from './repository-clone-import.js';
import { projectWorkspaceDirectory } from './project-workspace.js';
import { acquireProjectWorkspaceLock } from './project-workspace-lock.js';

/**
 * The connector authority as the publishing transaction reads it: the
 * credential record is held until it commits, and the account is resolved
 * from the same identity rows the project owner's guards hold.
 */
export function repositoryCloneAuthorityReader(
  tx: StorageTransaction,
  credentials: {
    holdRecord(
      tenantId: string,
      key: Parameters<ConnectorAuthorityReader['readRecord']>[1],
      tx: StorageTransaction
    ): Promise<unknown>;
  }
): ConnectorAuthorityReader {
  return {
    database: tx,
    resolveAccountId: async (tenantId, userId) => {
      const row = (
        await tx.query(
          `SELECT a.id FROM identity_accounts a
           JOIN identity_account_memberships m ON m.account_id=a.id AND m.status='linked'
           JOIN identity_users u ON u.id=m.user_id AND u.tenant_id=m.tenant_id AND u.status='active'
           LEFT JOIN identity_tenants t ON t.id=u.tenant_id
           WHERE u.id=? AND u.tenant_id=? AND a.status='active'
           AND (u.tenant_id='' OR (t.status='active' AND NOT t.sso_required))`,
          [userId, tenantId]
        )
      ).rows[0];
      return row ? String(row['id']) : null;
    },
    readRecord: (tenantId, key) => credentials.holdRecord(tenantId, key, tx)
  };
}

export interface ProjectRepositoryCloneStart {
  name: string;
  commandKey: string;
  repository: RemoteRepositoryView;
  token: string;
  login: string;
  authority: NonNullable<ConnectorInvokeContext['authority']>;
}

/** Long-lived server owner. A durable claim precedes all filesystem work;
 * another instance can observe/cancel it but never automatically re-execute it. */
export class ProjectRepositoryClones {
  private readonly lifetime = new AbortController();
  private readonly jobs = new Map<string, Promise<void>>();
  private readonly admissions = new Set<Promise<RepositoryCloneView>>();
  readonly store: SqlRepositoryCloneStore;
  private readonly recoveries = new Set<Promise<unknown>>();
  constructor(
    private readonly pool: Pool,
    private readonly options: {
      directory: string;
      image?: string;
      runner?: RepositoryCloneRunner;
      authorityReader: (tx: StorageTransaction) => ConnectorAuthorityReader;
    }
  ) {
    this.store = new SqlRepositoryCloneStore(
      postgresEngine(pool, { detached: true }),
      pgProjects(pool)
    );
  }
  list(actor: ProjectActor) {
    return this.store.list(actor);
  }
  get(actor: ProjectActor, id: string) {
    return this.store.get(actor, id);
  }
  cancel(actor: ProjectActor, id: string) {
    return this.store.cancel(actor, id);
  }
  reviewRecovery(id: string, authority: ProjectRepositoryCloneStart['authority']) {
    return this.withRecovery(id, authority, async ({ review }) => review);
  }
  recover(
    id: string,
    expectedRevision: string,
    authority: ProjectRepositoryCloneStart['authority']
  ) {
    return this.withRecovery(
      id,
      authority,
      async ({ candidate, review, snapshot, validate, authorize, actor, directory, signal }) => {
        if (candidate.record.status === 'completed') return candidate.record;
        if (!snapshot || !candidate.repository || !review.revision)
          throw new ProjectError(
            'project_conflict',
            review.unavailableReason ?? '下载内容尚不能恢复为项目。'
          );
        if (review.revision !== expectedRevision)
          throw new ProjectError('project_conflict', '下载内容已变化，请重新核对后再恢复。');
        const repository = candidate.repository;
        try {
          return await this.store.publishRecovery(
            actor,
            id,
            authority.connectionId,
            async () => {
              await validate();
              if (
                cloneSnapshotRevision(id, await readRepositoryCloneImport(directory, signal)) !==
                expectedRevision
              )
                throw new ProjectError(
                  'project_conflict',
                  '下载内容在恢复期间发生变化，请重新核对。'
                );
              await validate();
            },
            async (tx, owner, reservedId) => {
              const reader = this.options.authorityReader(tx);
              await authorize(reader);
              await createImportedProject(tx, owner, actor, {
                id: reservedId,
                name: candidate.record.destination,
                description: repository.description,
                commandKey: `repository-clone:${id}`,
                repository: {
                  provider: repository.provider,
                  connectionId: authority.connectionId,
                  externalId: repository.externalId,
                  owner: repository.owner,
                  repo: repository.name,
                  branch: repository.defaultBranch
                },
                snapshot
              });
              await authorize(reader);
            }
          );
        } catch (error) {
          // The COMMIT response can be lost without losing the atomic publication.
          const observed = await this.store.get(actor, id);
          if (observed.status === 'completed') return observed;
          throw error;
        }
      }
    );
  }
  private async withRecovery<T>(
    id: string,
    authority: ProjectRepositoryCloneStart['authority'],
    work: (input: {
      candidate: Awaited<ReturnType<SqlRepositoryCloneStore['recoveryCandidate']>>;
      review: RepositoryCloneRecoveryReview;
      snapshot: Awaited<ReturnType<typeof readRepositoryCloneImport>> | null;
      validate(): Promise<void>;
      /** The connector authority alone, for the publishing transaction. */
      authorize(reader: ConnectorAuthorityReader): Promise<void>;
      actor: ProjectActor;
      directory: string;
      signal: AbortSignal;
    }) => Promise<T>
  ): Promise<T> {
    const operation = (async () => {
      const signal = AbortSignal.any([
        this.lifetime.signal,
        authority.lifetime,
        AbortSignal.timeout(30_000)
      ]);
      const actor = { tenantId: authority.tenantId, userId: authority.userId };
      const guard = async (reader?: ConnectorAuthorityReader) => {
        signal.throwIfAborted();
        await authority.revalidate(reader);
        signal.throwIfAborted();
      };
      await guard();
      const initial = await this.store.recoveryCandidate(actor, id, authority.connectionId);
      const lock = await acquireProjectWorkspaceLock(
        this.pool,
        `keeco-project-workspace:${actor.tenantId}:${initial.projectId}`,
        { signal, wait: false }
      );
      if (!lock)
        throw new ProjectError('project_busy', '原任务仍占用项目目录，请等待执行结束后再检查。');
      try {
        const candidate = await this.store.recoveryCandidate(actor, id, authority.connectionId);
        const directory = projectWorkspaceDirectory(
          resolve(this.options.directory),
          actor.tenantId,
          candidate.projectId
        );
        const validate = async () => {
          await guard();
          const current = await lstat(directory);
          if (
            !candidate.identity ||
            !current.isDirectory() ||
            current.dev !== candidate.identity.dev ||
            current.ino !== candidate.identity.ino ||
            (await realpath(directory)) !== directory
          )
            throw new ProjectError('project_conflict', '保留的下载目录已变化，不能恢复为项目。');
        };
        const review: RepositoryCloneRecoveryReview = {
          jobId: id,
          projectName: candidate.record.destination,
          revision: null,
          fileCount: 0,
          totalBytes: 0,
          unavailableReason: null
        };
        let snapshot: Awaited<ReturnType<typeof readRepositoryCloneImport>> | null = null;
        if (candidate.record.status === 'completed')
          review.unavailableReason = '此任务已经创建项目，请打开原项目。';
        else if (!candidate.terminal)
          review.unavailableReason = '克隆尚未结束，请等待执行结束后再检查。';
        else if (!candidate.identity || !candidate.repository)
          review.unavailableReason =
            '没有完整下载的确认记录。已有内容继续保留，暂不能直接恢复为项目。';
        else {
          try {
            await validate();
            snapshot = await readRepositoryCloneImport(directory, signal);
            await validate();
            review.revision = cloneSnapshotRevision(id, snapshot);
            for (const node of snapshot.nodes)
              if (node.kind === 'file') {
                review.fileCount++;
                review.totalBytes += node.content?.length ?? 0;
              }
          } catch (error) {
            signal.throwIfAborted();
            if (!(error instanceof ProjectError)) throw error;
            snapshot = null;
            review.unavailableReason = error.message;
          }
        }
        await guard();
        return await work({
          candidate,
          review,
          snapshot,
          validate,
          authorize: guard,
          actor,
          directory,
          signal
        });
      } finally {
        await lock.release();
      }
    })();
    this.recoveries.add(operation);
    try {
      return await operation;
    } finally {
      this.recoveries.delete(operation);
    }
  }
  async start(input: ProjectRepositoryCloneStart): Promise<RepositoryCloneView> {
    this.lifetime.signal.throwIfAborted();
    if (this.jobs.size + this.admissions.size >= 2)
      throw new ProjectError('project_busy', '已有仓库正在克隆，请等待完成后再创建项目。');
    const admission = this.admit(input);
    this.admissions.add(admission);
    try {
      return await admission;
    } finally {
      this.admissions.delete(admission);
    }
  }
  private async admit(input: ProjectRepositoryCloneStart): Promise<RepositoryCloneView> {
    if (!input.authority.accountId) throw new Error('cloud_account_required');
    const fields = projectCreateSchema.parse({
      name: input.name,
      description: input.repository.description,
      commandKey: input.commandKey
    });
    const actor = { tenantId: input.authority.tenantId, userId: input.authority.userId };
    const claimed = await this.store.claim({
      actor,
      accountId: input.authority.accountId,
      connectionId: input.authority.connectionId,
      repository: input.repository,
      commandKey: fields.commandKey,
      name: fields.name,
      validate: input.authority.revalidate
    });
    if (!claimed.created) return claimed.record;
    const done = this.execute(
      { ...input, name: fields.name },
      actor,
      claimed.projectId,
      claimed.record
    )
      .catch(() => {
        /* The persisted lease exposes uncertainty if the final write is unavailable. */
      })
      .finally(() => {
        this.jobs.delete(claimed.record.id);
      });
    this.jobs.set(claimed.record.id, done);
    return { ...claimed.record };
  }
  private async execute(
    input: ProjectRepositoryCloneStart,
    actor: ProjectActor,
    projectId: string,
    record: RepositoryCloneView
  ) {
    const cancel = new AbortController();
    const signal = AbortSignal.any([cancel.signal, this.lifetime.signal, input.authority.lifetime]);
    let requestedCancel = false,
      refusal: string | undefined,
      publishing = false;
    let monitorWork: Promise<void> = Promise.resolve(),
      monitoring = false;
    let writes: Promise<void> = Promise.resolve();
    const save = () => {
      record.updatedAt = new Date().toISOString();
      const value = { ...record };
      writes = writes.then(() => this.store.save(value));
      return writes;
    };
    const guard = async (reader?: ConnectorAuthorityReader) => {
      signal.throwIfAborted();
      await input.authority.revalidate(reader);
      signal.throwIfAborted();
    };
    const heartbeat = async () => {
      const state = await this.store.heartbeat(record.id);
      if (state.canceled) {
        requestedCancel = true;
        cancel.abort();
      }
      await guard();
    };
    const timer = setInterval(() => {
      if (monitoring || publishing || signal.aborted) return;
      monitoring = true;
      monitorWork = heartbeat()
        .catch(() => {
          if (!requestedCancel) refusal = '执行授权或任务归属已变化；请核对保留的下载内容。';
          cancel.abort();
        })
        .finally(() => {
          monitoring = false;
        });
    }, 1000);
    const deadline = setTimeout(() => {
      refusal = '克隆超过 10 分钟；下载内容已保留。';
      cancel.abort();
    }, 600_000);
    let lock: Awaited<ReturnType<typeof acquireProjectWorkspaceLock>> = null;
    try {
      await heartbeat();
      lock = await acquireProjectWorkspaceLock(
        this.pool,
        `keeco-project-workspace:${actor.tenantId}:${projectId}`,
        { signal }
      );
      if (!lock) throw new ProjectError('project_unavailable', '项目执行资源不可用。');
      const root = resolve(this.options.directory);
      await mkdir(root, { recursive: true, mode: 0o700 });
      if ((await realpath(root)) !== root)
        throw new ProjectError('project_unavailable', '项目目录配置不是独立的实际目录。');
      const directory = projectWorkspaceDirectory(root, actor.tenantId, projectId);
      await mkdir(dirname(directory), { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'EEXIST') throw error;
      });
      if ((await realpath(dirname(directory))) !== dirname(directory))
        throw new ProjectError('project_conflict', '项目父目录已变化。');
      // Exclusive creation: never reuse a prior download or overwrite another owner's files.
      await mkdir(directory, { mode: 0o700 });
      const identity = await lstat(directory);
      const validate = async (reader?: ConnectorAuthorityReader) => {
        await guard(reader);
        const current = await lstat(directory);
        if (
          !current.isDirectory() ||
          current.dev !== identity.dev ||
          current.ino !== identity.ino ||
          (await realpath(directory)) !== directory
        )
          throw new ProjectError('project_conflict', '克隆目标已变化。');
      };
      record.status = 'running';
      await save();
      await (
        this.options.runner ??
        new ContainerRepositoryCloneRunner(this.options.image ? { image: this.options.image } : {})
      ).run({
        repository: input.repository,
        destination: directory,
        login: input.login,
        token: input.token,
        signal,
        validate,
        progress: (phase, percent) => {
          if (signal.aborted || (record.phase === phase && record.phasePercent === percent)) return;
          record.phase = phase;
          record.phasePercent = percent;
          void save().catch(() => {
            refusal = '无法保存克隆进度；下载内容已保留。';
            cancel.abort();
          });
        }
      });
      await validate();
      await this.store.downloaded(record.id, identity);
      const snapshot = await readRepositoryCloneImport(directory, signal);
      record.phase = 'binding';
      record.phasePercent = null;
      await save();
      // Drain heartbeat before taking the publication row lock. No timer may
      // wait behind our own transaction and then report its completion as a lost lease.
      publishing = true;
      await monitorWork;
      await heartbeat();
      await validate();
      await this.store.publish(actor, record.id, async (tx, owner, reservedId) => {
        const reader = this.options.authorityReader(tx);
        await guard(reader);
        await createImportedProject(tx, owner, actor, {
          id: reservedId,
          name: input.name,
          description: input.repository.description,
          commandKey: `repository-clone:${record.id}`,
          repository: {
            provider: input.repository.provider,
            connectionId: input.authority.connectionId,
            externalId: input.repository.externalId,
            owner: input.repository.owner,
            repo: input.repository.name,
            branch: input.repository.defaultBranch
          },
          snapshot
        });
        await guard(reader);
      });
    } catch (error) {
      await writes.catch(() => {});
      // A lost COMMIT response may already have published everything. Read the
      // authoritative receipt before attempting a terminal failure write.
      const observed = await this.store.get(actor, record.id);
      if (observed.status === 'completed' || observed.status === 'interrupted') return;
      requestedCancel ||= observed.status === 'canceling';
      record.status = this.lifetime.signal.aborted
        ? 'interrupted'
        : requestedCancel
          ? 'canceled'
          : 'failed';
      record.error =
        refusal ??
        (requestedCancel
          ? '克隆已取消；下载内容已保留。'
          : error instanceof ProjectError
            ? error.message
            : '克隆未完成；请核对已保留的下载内容。');
      record.updatedAt = new Date().toISOString();
      await this.store.save(record);
    } finally {
      clearInterval(timer);
      clearTimeout(deadline);
      await monitorWork;
      await lock?.release();
    }
  }
  async dispose() {
    this.lifetime.abort();
    await Promise.allSettled([...this.admissions]);
    await Promise.allSettled([...this.jobs.values()]);
    await Promise.allSettled([...this.recoveries]);
  }
}

function cloneSnapshotRevision(
  id: string,
  snapshot: Awaited<ReturnType<typeof readRepositoryCloneImport>>
) {
  const digest = createHash('sha256').update(id);
  for (const node of snapshot.nodes) {
    digest.update(JSON.stringify([node.path, node.kind, node.mode]));
    if (node.kind === 'file') {
      if (!node.content) throw new ProjectError('project_unavailable', '文件内容尚未完整读取。');
      digest.update(createHash('sha256').update(node.content).digest());
    }
  }
  return digest.digest('hex');
}
