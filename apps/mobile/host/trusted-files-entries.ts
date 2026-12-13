import { mobileFilesPayloads } from '@keeco/contracts/mobile-native-bridge';
import type { DocumentActor, SqliteDocumentStore } from '@keeco/document/portable';
import { RouteError } from '@keeco/contracts/host-route';
import {
  SqliteFileCatalog,
  fileReadRoutes,
  fileRefusal,
  type FileRouteContext
} from '@keeco/files';
import type { SqliteDriverPort } from '@keeco/storage/driver';
import type { TrustedLocalOwnerView } from './trusted-entries.js';
import type { TrustedEntryHandler } from './trusted-engine-core.js';
import { refused, trustedRouteEntry } from './trusted-route-entry.js';

export function buildTrustedFilesEntries(
  driver: SqliteDriverPort,
  documents: SqliteDocumentStore,
  resolve: () => Promise<TrustedLocalOwnerView | null>
): Map<string, TrustedEntryHandler> {
  let opening: Promise<SqliteFileCatalog> | undefined;
  const catalog = () =>
    (opening ??= documents
      .initialize()
      .then(() => SqliteFileCatalog.open(driver, documents))
      .catch((error: unknown) => {
        opening = undefined;
        throw error;
      }));

  const entries = new Map<string, TrustedEntryHandler>();
  for (const route of fileReadRoutes)
    entries.set(
      route.operation,
      trustedRouteEntry<FileRouteContext>(route, {
        payload: mobileFilesPayloads[route.operation],
        invalid: refused(new RouteError(400, 'file_operation_failed', '目录或文件参数无效')),
        failure: (error) => ({ ok: false, ...fileRefusal(error) }),
        async context() {
          const owner = await resolve();
          if (!owner) throw new RouteError(401, 'authentication_required', '请重新打开 KeeCo。');
          const files = await catalog();
          const actor: DocumentActor = owner.scope;
          return {
            async read(_capability, action) {
              const result = await action({
                list: async ({ parentId, view, ...input }) => ({
                  ...(await files.list(actor, {
                    ...input,
                    ...(parentId ? { parentId } : {}),
                    ...(view ? { view } : {})
                  })),
                  access: { manage: false }
                }),
                get: (input) => files.get(actor, input, false)
              });
              const current = await resolve();
              // A read that outlives the owner it started under is not delivered.
              if (
                current?.ownerId !== owner.ownerId ||
                current.deviceId !== owner.deviceId ||
                current.scope.tenantId !== owner.scope.tenantId ||
                current.scope.userId !== owner.scope.userId
              )
                throw new RouteError(403, 'file_access_revoked', '文件访问权限已变更。');
              return result;
            }
          };
        }
      })
    );
  return entries;
}
