import { AsyncLocalStorage } from 'node:async_hooks';
import { pluginOwnerSchema, type PluginOwner } from '@keeco/contracts';
import type { SqliteDatabase } from '@keeco/storage';

const ownerScopes = new AsyncLocalStorage<WeakMap<object, Map<string, Promise<unknown>>>>();
const defaultOwnerScope = {};

/** Reuse one owner lookup for every binding resolved by a single submission. */
export function withPluginOwnerScope<T>(action: () => T): T {
  return ownerScopes.run(new WeakMap(), action);
}

/** Share an in-flight owner read inside the active submission scope, isolated by authority. */
export function memoizePluginOwner<T>(
  authority: object,
  key: string,
  load: () => Promise<T>
): Promise<T>;
export function memoizePluginOwner<T>(key: string, load: () => Promise<T>): Promise<T>;
export function memoizePluginOwner<T>(
  authorityOrKey: object | string,
  keyOrLoad: string | (() => Promise<T>),
  maybeLoad?: () => Promise<T>
): Promise<T> {
  const authority = typeof authorityOrKey === 'string' ? defaultOwnerScope : authorityOrKey;
  const key = typeof authorityOrKey === 'string' ? authorityOrKey : (keyOrLoad as string);
  const load = typeof authorityOrKey === 'string' ? (keyOrLoad as () => Promise<T>) : maybeLoad!;
  const scope = ownerScopes.getStore();
  if (!scope) return load();
  let bucket = scope.get(authority);
  if (!bucket) {
    bucket = new Map();
    scope.set(authority, bucket);
  }
  const cached = bucket.get(key) as Promise<T> | undefined;
  if (cached) return cached;
  const pending = load().catch((error: unknown) => {
    if (bucket.get(key) === pending) bucket.delete(key);
    throw error;
  });
  bucket.set(key, pending);
  return pending;
}

/** The authenticated host owner is the data owner; the resource tenant is only an authorization coordinate. */
export function localPluginOwner(db: SqliteDatabase, tenantId: string): Promise<PluginOwner> {
  return memoizePluginOwner(db, `tenant:${tenantId}`, async () => {
    const row = (
      await db.query(
        `SELECT h.owner_id FROM host_owners h
    JOIN identity_users u ON u.id=h.owner_user_id AND u.status='active'
    JOIN identity_tenants t ON t.id=h.tenant_id AND t.status='active'
    WHERE h.tenant_id=?`,
        [tenantId]
      )
    ).rows[0];
    if (!row) throw new Error('Plugin owner is unavailable');
    return pluginOwnerSchema.parse({ kind: 'local-owner', id: row.owner_id });
  });
}
