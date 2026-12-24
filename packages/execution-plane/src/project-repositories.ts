import { personalDataOwnerRef } from '@keeco/identity';
import { mkdir, realpath } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import type { Pool } from 'pg';
import { ConnectorInvokeError } from '@keeco/connections';
import {
  type RepositoryPushContext,
  type RepositoryPushHost,
  type RepositoryPushSource
} from '@keeco/repository-hosting';
import {
  ProjectError,
  pgProjects,
  readOwnedProject,
  type ProjectGitIndexPort
} from '@keeco/session';
import {
  NativeRepositoryPushTransport,
  RepositoryPush,
  RepositoryPushStore,
  RepositoryPushVerifier,
  RepositoryFetch,
  RepositoryComparisonReader,
  RepositoryIntegration,
  type RepositoryPushAccess,
  type RepositoryPushTransportFactory
} from '@keeco/plugins/composition/libraries/repository/index';
import { ContainerRepositoryGitRuntime } from './repository-git-runtime.js';
import { ProjectWorkspaceManager, type WorkspaceSyncReport } from './project-workspace.js';

type ProjectAccess = RepositoryPushContext & { request: { projectId: string } };
type Method<K extends keyof RepositoryPushHost> = Parameters<NonNullable<RepositoryPushHost[K]>>[0];
const incomplete = (sync: WorkspaceSyncReport) =>
  sync.scanTruncated ||
  sync.conflicts.length ||
  sync.rejected.length ||
  sync.skippedOversized.length ||
  sync.skippedInvalid.length;

/** Server adapter for the same repository engines and account/connection authority. */
export class ProjectRepositories implements RepositoryPushHost {
  private readonly lifetime = new AbortController();
  private readonly active = new Set<Promise<unknown>>();
  private readonly store: RepositoryPushStore;
  private readonly projects: ReturnType<typeof pgProjects>;
  private readonly transport: RepositoryPushTransportFactory;
  constructor(
    private readonly pool: Pool,
    private readonly workspace: ProjectWorkspaceManager,
    options: { directory: string; image?: string; transport?: RepositoryPushTransportFactory }
  ) {
    this.store = new RepositoryPushStore(pool, 'postgres');
    this.projects = pgProjects(pool);
    this.transport =
      options.transport ??
      (async (input) => {
        const temporaryRoot = resolve(options.directory, '.repository-transports');
        await mkdir(temporaryRoot, { recursive: true, mode: 0o700 });
        const runtime = await ContainerRepositoryGitRuntime.create({
          temporaryRoot: await realpath(temporaryRoot),
          objectDirectory: join(input.source.commonDir ?? input.source.gitDir, 'objects'),
          ...(options.image ? { image: options.image } : {})
        });
        return NativeRepositoryPushTransport.open(input, runtime);
      });
  }
  private async operation<T>(work: () => Promise<T>): Promise<T> {
    this.lifetime.signal.throwIfAborted();
    const pending = work();
    this.active.add(pending);
    try {
      return await pending;
    } catch (error) {
      if (error instanceof ProjectError)
        throw new ConnectorInvokeError(
          error.code === 'project_denied' || error.code === 'project_archived'
            ? 'repository_access_denied'
            : error.code === 'project_conflict'
              ? 'repository_review_changed'
              : 'repository_unavailable',
          error.message
        );
      throw error;
    } finally {
      this.active.delete(pending);
    }
  }
  private access(input: ProjectAccess): RepositoryPushAccess {
    return {
      ...personalDataOwnerRef(input.authority),
      connectionId: input.authority.connectionId,
      validate: async () => {
        this.lifetime.signal.throwIfAborted();
        input.signal.throwIfAborted();
        input.authority.lifetime.throwIfAborted();
        await input.authority.revalidate();
        const project = await readOwnedProject(
          this.projects,
          { tenantId: input.authority.tenantId, userId: input.authority.userId },
          input.request.projectId
        );
        if (!project) throw new ProjectError('project_denied', '项目不存在或不可访问。');
      }
    };
  }
  private withSource<T>(
    input: ProjectAccess,
    work: (
      source: ProjectGitIndexPort,
      validate: () => Promise<void>,
      signal: AbortSignal
    ) => Promise<T>
  ) {
    return this.operation(async () => {
      const revoked = new AbortController();
      const signal = AbortSignal.any([
        input.signal,
        input.authority.lifetime,
        this.lifetime.signal,
        revoked.signal
      ]);
      const access = this.access(input);
      const validate = async () => {
        signal.throwIfAborted();
        await access.validate();
        const project = await readOwnedProject(
          this.projects,
          { tenantId: input.authority.tenantId, userId: input.authority.userId },
          input.request.projectId
        );
        if (project?.lifecycle !== 'active')
          throw new ProjectError('project_archived', '项目已归档，恢复后才能操作仓库。');
        signal.throwIfAborted();
      };
      await validate();
      let checking: Promise<void> | undefined;
      const monitor = setInterval(() => {
        checking ??= validate()
          .catch((error) => {
            revoked.abort(error);
          })
          .finally(() => {
            checking = undefined;
          });
      }, 500);
      monitor.unref();
      try {
        return await this.workspace.withGit(
          { tenantId: input.authority.tenantId, userId: input.authority.userId },
          input.request.projectId,
          async (source) => {
            const current = async () => {
              await validate();
              await source.validate();
              signal.throwIfAborted();
            };
            await current();
            return work(source, current, signal);
          },
          signal
        );
      } finally {
        clearInterval(monitor);
        await checking;
      }
    });
  }
  private async execute<T>(
    input: RepositoryPushSource & {
      request: { projectId: string };
      verifyRepository?(): Promise<void>;
    },
    work: (push: RepositoryPush, fetch: RepositoryFetch | undefined) => Promise<T>,
    readOnly = false
  ) {
    const result = await this.withSource(input, async (source, validate, signal) => {
      const remote = await this.transport({ ...input, source, validate, signal, readOnly });
      try {
        return await work(
          new RepositoryPush(
            input.request.projectId,
            input.repository,
            {
              ...personalDataOwnerRef(input.authority),
              connectionId: input.authority.connectionId,
              validate
            },
            source,
            remote,
            this.store,
            input.markEffectStarted
          ),
          remote.fetch
            ? new RepositoryFetch(
                input.repository,
                source,
                { fetch: (branch) => remote.fetch!(branch) },
                validate,
                input.verifyRepository ?? validate
              )
            : undefined
        );
      } finally {
        await remote.close();
      }
    });
    if (incomplete(result.sync))
      throw new ConnectorInvokeError(
        'repository_review_changed',
        '工作区存在未同步结果，请先处理同步冲突并核对原推送记录，不要重复提交。'
      );
    return result.value;
  }
  review(input: Method<'review'>) {
    return this.execute(input, (engine) => engine.review(input.request.branch));
  }
  push(input: Method<'push'>) {
    return this.execute(input, (engine) => engine.push(input.request));
  }
  fetch(input: Method<'fetch'>) {
    return this.execute(
      input,
      async (_push, fetch) => {
        if (!fetch) throw new ProjectError('project_unavailable', '仓库运输未提供获取更新能力。');
        return fetch.fetch(input.request);
      },
      true
    );
  }
  private async comparison<T>(
    input: Method<'compare'>,
    work: (reader: RepositoryComparisonReader) => Promise<T>
  ) {
    const result = await this.withSource(input, (source, validate) =>
      work(new RepositoryComparisonReader(input.repository, source, validate))
    );
    if (incomplete(result.sync))
      throw new ConnectorInvokeError(
        'repository_review_changed',
        '工作区存在未同步结果，请先处理同步冲突。'
      );
    return result.value;
  }
  compare(input: Method<'compare'>) {
    return this.comparison(input, (reader) => reader.compare(input.request));
  }
  patch(input: Method<'patch'>) {
    return this.comparison(input, (reader) => reader.patch(input.request));
  }
  async integrateReview(input: Method<'integrateReview'>) {
    const result = await this.withSource(input, (source, validate) =>
      new RepositoryIntegration(input.repository, source, validate).review(input.request)
    );
    if (incomplete(result.sync))
      throw new ConnectorInvokeError(
        'repository_review_changed',
        '工作区存在未同步结果，请先处理同步冲突。'
      );
    return result.value;
  }
  async integrate(input: Method<'integrate'>) {
    const result = await this.withSource(input, (source, validate) =>
      new RepositoryIntegration(
        input.repository,
        source,
        validate,
        input.markEffectStarted
      ).integrate(input.request)
    );
    return incomplete(result.sync)
      ? {
          state: 'unknown' as const,
          notice:
            'Git 操作已执行，但部分文件尚未同步到项目，请在“同步冲突”中核对结果，不要重复合入。'
        }
      : result.value;
  }
  list(input: Method<'list'>) {
    return this.operation(() => this.store.list(this.access(input), input.provider, input.request));
  }
  verify(input: Method<'verify'>) {
    return this.operation(() =>
      new RepositoryPushVerifier(this.store).verify(
        this.access(input),
        input.repository,
        input.request,
        (branch) =>
          input.readHead(
            branch,
            AbortSignal.any([input.signal, input.authority.lifetime, this.lifetime.signal])
          )
      )
    );
  }
  async dispose() {
    this.lifetime.abort();
    await Promise.allSettled([...this.active]);
  }
}
