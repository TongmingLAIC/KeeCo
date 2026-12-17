import { mobileFilesPayloads } from '@keeco/contracts/mobile-native-bridge';
import type { DocumentActor, SqliteDocumentStore } from '@keeco/document/portable';
import { applyProjectMaterialsSchema } from '@keeco/local-schema';
import {
  migrateIsoTimestamps,
  SqlProjectMaterials,
  type SqlProjects
} from '@keeco/session/portable';
import { RouteError } from '@keeco/contracts/host-route';
import {
  SqliteFileCatalog,
  fileReadRoutes,
  fileRefusal,
  fileVersionRoute,
  withFileReadPolicy,
  type FileVersionRouteContext,
  type FileRouteContext
} from '@keeco/files';
import type { CapabilityPermissions } from '@keeco/execution-plane/harness-portable';
import type { SqliteDriverPort } from '@keeco/storage/driver';
import type { TrustedLocalOwnerView } from './trusted-entries.js';
import type { TrustedEntryHandler } from './trusted-engine-core.js';
import { refused, sameTrustedOwner, trustedRouteEntry } from './trusted-route-entry.js';

export function buildTrustedFilesEntries(
  driver: SqliteDriverPort,
  documents: SqliteDocumentStore,
  projects: SqlProjects,
  resolve: () => Promise<TrustedLocalOwnerView | null>,
  permissions: () => Pick<CapabilityPermissions, 'withApplicationPolicy'> | undefined
): {
  entries: Map<string, TrustedEntryHandler>;
  search: SqliteFileCatalog['search'];
  listProjectMaterials: SqlProjectMaterials['list'];
} {
  let opening: Promise<SqliteFileCatalog> | undefined;
  const catalog = () =>
    (opening ??= documents
      .initialize()
      .then(() => SqliteFileCatalog.open(driver, documents))
      .catch((error: unknown) => {
        opening = undefined;
        throw error;
      }));

  async function read<T>(
    capability: 'files.list' | 'files.read',
    task: (files: SqliteFileCatalog, actor: DocumentActor) => Promise<T>
  ) {
    const owner = await resolve();
    if (!owner) throw new RouteError(401, 'authentication_required', '请重新打开 KeeCo。');
    const authority = permissions();
    if (!authority) throw new RouteError(503, 'file_operation_failed', '文件权限服务暂不可用。');
    const check = async () => {
      if (!sameTrustedOwner(owner, await resolve()))
        throw new RouteError(403, 'file_access_revoked', '文件访问权限已变更。');
    };
    const result = await withFileReadPolicy(
      capability,
      (permission, next) => authority.withApplicationPolicy(owner.scope.userId, permission, next),
      async () => {
        const files = await catalog();
        await check();
        return task(files, owner.scope);
      }
    );
    await check();
    return result;
  }

  const entries = new Map<string, TrustedEntryHandler>();
  for (const route of [...fileReadRoutes, fileVersionRoute])
    entries.set(
      route.operation,
      trustedRouteEntry<FileRouteContext & FileVersionRouteContext>(route, {
        payload: mobileFilesPayloads[route.operation],
        invalid: refused(new RouteError(400, 'file_operation_failed', '目录或文件参数无效')),
        failure(error) {
          const failure = fileRefusal(error);
          if (!failure) throw error;
          return { ok: false, ...failure };
        },
        async context() {
          return {
            version: (capability) =>
              read(capability, (files, actor) => files.version(actor, { listedOnly: true })),
            read: (capability, action) =>
              read(capability, (files, actor) =>
                action({
                  list: async (input) => ({
                    ...(await files.list(actor, input, { syncVersion: true })),
                    access: { manage: false }
                  }),
                  get: (input) => files.get(actor, input, false)
                })
              )
          };
        }
      })
    );
  let materials: Promise<SqlProjectMaterials> | undefined;
  return {
    entries,
    search: (actor, input) =>
      read('files.list', (files, current) => {
        if (actor.tenantId !== current.tenantId || actor.userId !== current.userId)
          throw new RouteError(403, 'file_access_revoked', '文件访问权限已变更。');
        return files.search(current, input);
      }),
    async listProjectMaterials(actor, projectId) {
      materials ??= documents
        .initialize()
        .then(() => applyProjectMaterialsSchema(driver, migrateIsoTimestamps))
        .then(() => new SqlProjectMaterials(projects))
        .catch((error: unknown) => {
          materials = undefined;
          throw error;
        });
      return (await materials).list(actor, projectId);
    }
  };
}
