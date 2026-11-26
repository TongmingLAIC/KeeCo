import { migrateLocalOwnerTables } from '@keeco/identity/portable';
import { RepositoryIntegration } from './repository-integration.js';
import { RepositoryComparisonReader } from './repository-comparison.js';
import { RepositoryFetch, type RepositoryFetchTransport } from './repository-fetch.js';
import type { Context, Plugin } from '@keeco/cordis';
import type { SqliteDatabase } from '@keeco/storage/local';
import { ConnectorInvokeError } from '@keeco/connections';
import { type RepositoryPushHost, type RepositoryPushSource } from '@keeco/repository-hosting';
import { ProjectError, type SqliteProjects } from '../sessions/index.js';
import type { LocalProjectFolders } from '../projects/local-folders.js';
import { RepositoryPush, type RepositoryPushTransport } from './repository-push.js';
import {
  RepositoryPushStore,
  repositoryPushSubmissionsTable,
  repositoryPushVerificationsTable,
  repositoryPushVerificationsIndex,
  type RepositoryPushAccess
} from './repository-push-store.js';
import { RepositoryPushVerifier } from './repository-push-verification.js';
import {
  NativeRepositoryPushTransport,
  type NativeRepositoryPushInput
} from './repository-push-transport.js';

export type RepositoryPushTransportFactory = (
  input: NativeRepositoryPushInput
) => Promise<
  RepositoryPushTransport & Partial<RepositoryFetchTransport> & { close(): Promise<void> }
>;
/** Shares project authority with local files; no caller-supplied path or Git command. */
export class LocalRepositoryPushes implements RepositoryPushHost {
  private readonly lifetime = new AbortController();
  private readonly active = new Set<Promise<unknown>>();
  private readonly store: RepositoryPushStore;
  constructor(
    private readonly db: SqliteDatabase,
    private readonly projects: SqliteProjects,
    private readonly folders: LocalProjectFolders,
    private readonly transport: RepositoryPushTransportFactory = (input) =>
      NativeRepositoryPushTransport.open(input)
  ) {
    this.store = new RepositoryPushStore(db, 'sqlite');
  }
  async initialize() {
    await this.db.migrate('repository-push-submissions', 1, [
      { sql: repositoryPushSubmissionsTable }
    ]);
    await this.db.migrate('repository-push-verifications', 1, [
      { sql: repositoryPushVerificationsTable },
      { sql: repositoryPushVerificationsIndex }
    ]);
    await migrateLocalOwnerTables(this.db, 'repository_pushes', [
      { table: 'repository_push_submissions', legacyColumn: 'account_id', ownerColumn: 'owner_id' }
    ]);
  }
  private ownerId(authority: RepositoryPushSource['authority']): string {
    if (!authority.ownerId) throw new ProjectError('project_denied', '本机所有者不可用。');
    return authority.ownerId;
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
          error.code === 'project_denied'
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
  private async execute<T>(
    input: RepositoryPushSource & {
      request: { projectId: string };
      verifyRepository?(): Promise<void>;
    },
    work: (engine: RepositoryPush, fetch: RepositoryFetch | undefined) => Promise<T>,
    readOnly = false
  ) {
    return this.operation(async () => {
      const revoked = new AbortController();
      const signal = AbortSignal.any([
        input.signal,
        input.authority.lifetime,
        this.lifetime.signal,
        revoked.signal
      ]);
      signal.throwIfAborted();
      await input.authority.revalidate();
      const actor = { tenantId: input.authority.tenantId, userId: input.authority.userId };
      return this.folders.withGit(
        actor,
        input.request.projectId,
        async (source) => {
          const validate = async () => {
            signal.throwIfAborted();
            await input.authority.revalidate();
            await source.validate();
            signal.throwIfAborted();
          };
          await validate();
          // Poll only while the bounded command runs; revoked grants cancel its process group.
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
          let remote: Awaited<ReturnType<RepositoryPushTransportFactory>> | undefined;
          try {
            remote = await this.transport({ ...input, source, signal, validate, readOnly });
            return await work(
              new RepositoryPush(
                input.request.projectId,
                input.repository,
                {
                  ownerId: this.ownerId(input.authority),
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
                    { fetch: (branch) => remote!.fetch!(branch) },
                    validate,
                    input.verifyRepository ?? validate
                  )
                : undefined
            );
          } finally {
            clearInterval(monitor);
            await remote?.close();
            await checking;
          }
        },
        signal
      );
    });
  }
  private integration<T>(
    input: Parameters<NonNullable<RepositoryPushHost['integrateReview']>>[0],
    work: (engine: RepositoryIntegration) => Promise<T>
  ) {
    return this.operation(() =>
      this.db.coordinate(`local-code:${input.request.projectId}`, async () => {
        const revoked = new AbortController();
        const signal = AbortSignal.any([
          input.signal,
          input.authority.lifetime,
          this.lifetime.signal,
          revoked.signal
        ]);
        const access = this.recordAccess(input);
        const validate = async () => {
          signal.throwIfAborted();
          await access.validate();
        };
        await validate();
        let checking: Promise<void> | undefined;
        const monitor = setInterval(() => {
          checking ??= validate()
            .catch((error) => revoked.abort(error))
            .finally(() => {
              checking = undefined;
            });
        }, 500);
        monitor.unref();
        try {
          return await this.folders.withGit(
            { tenantId: input.authority.tenantId, userId: input.authority.userId },
            input.request.projectId,
            (source) =>
              work(
                new RepositoryIntegration(
                  input.repository,
                  source,
                  validate,
                  input.markEffectStarted
                )
              ),
            signal
          );
        } finally {
          clearInterval(monitor);
          await checking;
        }
      })
    );
  }
  integrateReview(input: Parameters<NonNullable<RepositoryPushHost['integrateReview']>>[0]) {
    return this.integration(input, (engine) => engine.review(input.request));
  }
  integrate(input: Parameters<NonNullable<RepositoryPushHost['integrate']>>[0]) {
    return this.integration(input, (engine) => engine.integrate(input.request));
  }
  private comparison<T>(
    input: Parameters<NonNullable<RepositoryPushHost['compare']>>[0],
    work: (reader: RepositoryComparisonReader) => Promise<T>
  ) {
    return this.operation(async () => {
      const signal = AbortSignal.any([
        input.signal,
        input.authority.lifetime,
        this.lifetime.signal
      ]);
      const access = this.recordAccess(input);
      await access.validate();
      return this.folders.withGit(
        { tenantId: input.authority.tenantId, userId: input.authority.userId },
        input.request.projectId,
        (source) =>
          work(new RepositoryComparisonReader(input.repository, source, () => access.validate())),
        signal
      );
    });
  }
  compare(input: Parameters<NonNullable<RepositoryPushHost['compare']>>[0]) {
    return this.comparison(input, (reader) => reader.compare(input.request));
  }
  patch(input: Parameters<NonNullable<RepositoryPushHost['patch']>>[0]) {
    return this.comparison(input, (reader) => reader.patch(input.request));
  }
  fetch(input: Parameters<NonNullable<RepositoryPushHost['fetch']>>[0]) {
    return this.execute(
      input,
      async (_engine, fetch) => {
        if (!fetch) throw new ProjectError('project_unavailable', '当前宿主未提供获取更新能力。');
        return fetch.fetch(input.request);
      },
      true
    );
  }
  review(input: Parameters<RepositoryPushHost['review']>[0]) {
    return this.execute(input, (engine) => engine.review(input.request.branch));
  }
  push(input: Parameters<RepositoryPushHost['push']>[0]) {
    return this.execute(input, (engine) => engine.push(input.request));
  }
  list(input: Parameters<RepositoryPushHost['list']>[0]) {
    return this.operation(() =>
      this.store.list(this.recordAccess(input), input.provider, input.request)
    );
  }
  private recordAccess(
    input: Pick<Parameters<RepositoryPushHost['list']>[0], 'authority' | 'signal' | 'request'>
  ): RepositoryPushAccess {
    return {
      ownerId: this.ownerId(input.authority),
      connectionId: input.authority.connectionId,
      validate: async () => {
        this.lifetime.signal.throwIfAborted();
        input.signal.throwIfAborted();
        await input.authority.revalidate();
        await this.projects.get(
          { tenantId: input.authority.tenantId, userId: input.authority.userId },
          input.request.projectId
        );
      }
    };
  }
  verify(input: Parameters<RepositoryPushHost['verify']>[0]) {
    return this.operation(() =>
      new RepositoryPushVerifier(this.store).verify(
        this.recordAccess(input),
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
declare module '@keeco/cordis' {
  interface Context {
    localRepositoryPushes: LocalRepositoryPushes;
  }
}
export function createLocalRepositoryPushesPlugin(options: {
  db: SqliteDatabase;
  projects: SqliteProjects;
  folders: LocalProjectFolders;
  transport?: RepositoryPushTransportFactory;
}): Plugin.Object {
  return {
    name: 'keeco-repository-pushes',
    provide: ['localRepositoryPushes'],
    async apply(ctx: Context) {
      const service = new LocalRepositoryPushes(
        options.db,
        options.projects,
        options.folders,
        options.transport
      );
      await service.initialize();
      ctx.effect(() => () => service.dispose());
      ctx.provide('localRepositoryPushes', service);
    }
  };
}
