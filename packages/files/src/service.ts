import type { DocumentConsumerGuard } from '@keeco/document';
import type { Plugin } from '@keeco/cordis';
import type { ResourceEvaluator } from '@keeco/identity';
export type { ApplicationInvocation } from '@keeco/contracts';
import type { ApplicationInvocation } from '@keeco/contracts';
import { newEntityId } from '@keeco/ids';
import { FileError, fileOperation } from './operations.js';
import type { SqlFileCatalog } from './sql-catalog.js';

type Actor = { tenantId: string; userId: string };
type FileReadCapability = 'files.list' | 'files.read';
type FilePolicy = <R>(permission: FileReadCapability, task: () => Promise<R>) => Promise<R>;
/** Directory entries disclose file names and search excerpts under both grants. */
export function fileReadGrant(capability: FileReadCapability, authorize: FilePolicy) {
  const run = <R>(read: () => Promise<R>) =>
    authorize(
      'files.read',
      capability === 'files.list' ? () => authorize('files.list', read) : read
    );
  return { run, check: () => run(async () => undefined) };
}

export async function withFileReadPolicy<T>(
  capability: FileReadCapability,
  authorize: FilePolicy,
  task: () => Promise<T>
): Promise<T> {
  const grant = fileReadGrant(capability, authorize);
  const result = await grant.run(task);
  // A read can outlive a grant without ever reaching a write fence.
  await grant.check();
  return result;
}

export type FileAdmission = <T>(
  invocation: ApplicationInvocation,
  owner: Actor,
  capability: string,
  args: Record<string, unknown>,
  action: () => Promise<T>
) => Promise<T>;
/** Cordis owns this access port; all effects remain in the original catalog and Document owners. */
export class PersonalFilesService {
  private closed = false;
  private readonly incarnation = newEntityId();
  constructor(
    private readonly catalog: SqlFileCatalog,
    private readonly admission: FileAdmission,
    private readonly available: () => Promise<void>,
    private readonly canManage: (
      invocation: ApplicationInvocation,
      actor: Actor
    ) => Promise<boolean>,
    private readonly documentAccess?: DocumentConsumerGuard
  ) {}
  private checkActive() {
    if (this.closed) throw new FileError(503, '文件服务暂不可用。');
  }
  async probe() {
    this.checkActive();
    await this.available();
    this.checkActive();
    return { version: '0.1.0', abi: 'keeco-files-local-v1', incarnation: this.incarnation };
  }
  dispose() {
    this.closed = true;
  }
  /**
   * The catalog's live name for a document, for hosts that render a file's
   * title outside the catalog (session artifacts, editor tabs). A rename only
   * rewrites the catalog placement; revision `sourceName` stays frozen per
   * version, so the catalog is the only current name. Absent means the
   * document is not placed in the catalog (removed or never created there).
   */
  async displayName(actor: Actor, documentId: string): Promise<string | null> {
    this.checkActive();
    try {
      const entry = await this.catalog.get(actor, { kind: 'document', id: documentId }, false);
      return entry.name || null;
    } catch {
      return null;
    }
  }
  forInvocation(invocation: ApplicationInvocation) {
    const call = async <T>(
      actor: Actor,
      capability: string,
      args: Record<string, unknown>,
      action: (catalog: SqlFileCatalog) => Promise<T>
    ) => {
      this.checkActive();
      const result = await this.admission(invocation, actor, capability, args, async () => {
        this.checkActive();
        const value = await action(
          this.documentAccess
            ? this.catalog.withDocumentAccess((owner, operation, work) =>
                this.documentAccess!(
                  owner,
                  operation,
                  () => this.admission(invocation, actor, capability, args, async () => {}),
                  work
                )
              )
            : this.catalog
        );
        this.checkActive();
        return value;
      });
      this.checkActive();
      return result;
    };
    return {
      search: (actor: Actor, input: Parameters<SqlFileCatalog['search']>[1]) =>
        call(actor, 'files.list', input, (catalog) => catalog.search(actor, input)),
      list: (
        actor: Actor,
        input: {
          [K in keyof Parameters<SqlFileCatalog['list']>[1]]?:
            Parameters<SqlFileCatalog['list']>[1][K] | undefined;
        }
      ) =>
        call(actor, 'files.list', input, async (catalog) => ({
          // Authorize the exact admitted arguments; defaults belong to the
          // implementation, not a rewritten native dispatch identity.
          ...(await catalog.list(actor, {
            query: input.query ?? '',
            type: input.type ?? 'all',
            offset: input.offset ?? 0,
            ...(input.parentId !== undefined ? { parentId: input.parentId } : {}),
            ...(input.view !== undefined ? { view: input.view } : {})
          })),
          access: { manage: await this.canManage(invocation, actor), commands: true }
        })),
      get: (actor: Actor, input: Parameters<SqlFileCatalog['get']>[1], includePreview = true) =>
        call(actor, 'files.read', input, async (catalog) => {
          const entry = await catalog.get(actor, input, includePreview);
          if (
            entry.localDigest &&
            (invocation.kind !== 'human' || !(await this.canManage(invocation, actor)))
          )
            delete entry.localDigest;
          return entry;
        }),
      writeLocalText: (actor: Actor, input: Parameters<SqlFileCatalog['writeLocalText']>[1]) =>
        call(actor, 'files.manage', { id: input.id, requiresRead: true }, (catalog) =>
          catalog.writeLocalText(actor, input)
        ),
      createFolder: (actor: Actor, input: Parameters<SqlFileCatalog['createFolder']>[1]) =>
        call(
          actor,
          'files.manage',
          {
            operation: {
              action: 'create-folder',
              parentId: input.parentId ?? null,
              name: input.name
            }
          },
          (catalog) => catalog.createFolder(actor, input)
        ),
      place: (actor: Actor, input: Parameters<SqlFileCatalog['place']>[1]) =>
        call(actor, 'files.manage', { placement: input }, (catalog) => catalog.place(actor, input)),
      operate: (actor: Actor, input: Parameters<SqlFileCatalog['operate']>[1]) =>
        call(actor, 'files.manage', { operation: fileOperation.parse(input) }, (catalog) =>
          catalog.operate(actor, input)
        ),
      nativeOperate: (
        actor: Actor,
        input: Parameters<SqlFileCatalog['operate']>[1],
        commandId: string
      ) =>
        call(actor, 'files.manage', { operation: input }, (catalog) =>
          catalog.nativeOperate(actor, input, commandId)
        ),
      version: (actor: Actor) => call(actor, 'files.read', {}, (catalog) => catalog.version(actor)),
      command: (actor: Actor, input: Parameters<SqlFileCatalog['command']>[1]) =>
        call(actor, 'files.manage', { operation: input.operation }, (catalog) =>
          catalog.command(actor, input)
        ),
      lookupReceipt: (actor: Actor, commandId: string) =>
        call(actor, 'files.manage', { commandId }, (catalog) =>
          catalog.lookupReceipt(actor, commandId)
        )
    };
  }
}
declare module '@keeco/cordis' {
  interface Context {
    personalFiles: PersonalFilesService;
  }
}
export function createCoreFileService(
  service: PersonalFilesService,
  evaluator: ResourceEvaluator
): Plugin.Object {
  return {
    name: 'keeco-core-files',
    provide: ['personalFiles'],
    inject: ['authorization'],
    apply(ctx) {
      ctx.effect(() => ctx.authorization.evaluator('files', evaluator));
      ctx.effect(() => () => service.dispose());
      ctx.provide('personalFiles', service);
    }
  };
}
