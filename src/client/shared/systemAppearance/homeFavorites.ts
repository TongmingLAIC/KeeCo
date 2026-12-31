import { assetI18nSchema, type AssetI18n } from '@keeco/contracts';
import { useCallback, useMemo, useSyncExternalStore } from 'react';
import { applicationCatalog, type ApplicationId } from '../applications/catalog';

/** A plugin pinned from its capability card onto the home. */
export interface HomeFavorite {
  packageKey: string;
  name: string;
  i18n?: AssetI18n;
  href: string;
  hostKey?: string;
  icon?: string;
  applicationId?: ApplicationId;
  installationIds?: string[];
}

const changed = 'keeco:home-favorites';
const keyOf = (subjectId?: string) => `keeco.home-favorites.v1:${subjectId ?? 'guest'}`;
const applicationIds = new Set(Object.keys(applicationCatalog));

function text(value: unknown, limit: number) {
  return typeof value === 'string' && value.trim() && value.length <= limit ? value.trim() : '';
}
function iconOf(value: unknown) {
  const icon = text(value, 2000);
  return /^(?:https?:\/\/|\/(?!\/)|data:image\/)/i.test(icon) ? icon : undefined;
}
function keysOf(value: unknown) {
  if (!Array.isArray(value)) return undefined;
  const ids = [
    ...new Set(value.filter((id) => typeof id === 'string' && id.length > 0 && id.length <= 200))
  ].slice(0, 20);
  return ids.length ? ids : undefined;
}

/** Drops incomplete or unsafe records. Order and the first copy of a package are kept. */
export function homeFavoriteRecord(value: Partial<HomeFavorite> | null): HomeFavorite | null {
  const packageKey = text(value?.packageKey, 300);
  const name = text(value?.name, 300);
  const href = text(value?.href, 2000);
  if (!packageKey || !name || !href.startsWith('/') || href.startsWith('//')) return null;
  const hostKey = text(value?.hostKey, 120);
  const applicationId =
    typeof value?.applicationId === 'string' && applicationIds.has(value.applicationId)
      ? (value.applicationId as ApplicationId)
      : hostKey && applicationIds.has(hostKey)
        ? (hostKey as ApplicationId)
        : undefined;
  const installationIds = keysOf(value?.installationIds);
  const i18n = assetI18nSchema.safeParse(value?.i18n);
  return {
    packageKey,
    name,
    ...(i18n.success ? { i18n: i18n.data } : {}),
    href,
    ...(hostKey ? { hostKey } : {}),
    ...(iconOf(value?.icon) ? { icon: iconOf(value?.icon) } : {}),
    ...(applicationId ? { applicationId } : {}),
    ...(installationIds ? { installationIds } : {})
  };
}

function readSnapshot(subjectId?: string) {
  try {
    return localStorage.getItem(keyOf(subjectId));
  } catch {
    return null;
  }
}
export function parseHomeFavorites(snapshot: string | null): HomeFavorite[] {
  try {
    const parsed = JSON.parse(snapshot ?? 'null') as unknown;
    if (!Array.isArray(parsed)) return [];
    const favorites: HomeFavorite[] = [];
    for (const value of parsed) {
      const favorite = homeFavoriteRecord(
        value && typeof value === 'object' ? (value as Partial<HomeFavorite>) : null
      );
      if (favorite && !favorites.some((item) => item.packageKey === favorite.packageKey))
        favorites.push(favorite);
    }
    return favorites;
  } catch {
    return [];
  }
}
export function readHomeFavorites(subjectId?: string): HomeFavorite[] {
  return parseHomeFavorites(readSnapshot(subjectId));
}
export function setHomeFavorites(favorites: readonly HomeFavorite[], subjectId?: string) {
  const next: HomeFavorite[] = [];
  for (const value of favorites) {
    const favorite = homeFavoriteRecord(value);
    if (favorite && !next.some((item) => item.packageKey === favorite.packageKey))
      next.push(favorite);
  }
  localStorage.setItem(keyOf(subjectId), JSON.stringify(next));
  window.dispatchEvent(new Event(changed));
}
/** Returns whether the plugin is favorited after the change. */
export function toggleHomeFavorite(favorite: HomeFavorite, subjectId?: string) {
  const record = homeFavoriteRecord(favorite);
  if (!record) throw new Error('无效的首页收藏');
  const current = readHomeFavorites(subjectId);
  const exists = current.some((item) => item.packageKey === record.packageKey);
  setHomeFavorites(
    exists ? current.filter((item) => item.packageKey !== record.packageKey) : [...current, record],
    subjectId
  );
  return !exists;
}
export function replaceHomeFavorite(favorite: HomeFavorite, subjectId?: string) {
  const record = homeFavoriteRecord(favorite);
  if (!record) throw new Error('无效的首页收藏');
  const current = readHomeFavorites(subjectId);
  if (!current.some((item) => item.packageKey === record.packageKey)) return;
  setHomeFavorites(
    current.map((item) => (item.packageKey === record.packageKey ? record : item)),
    subjectId
  );
}

function identityKeys(favorite: Pick<HomeFavorite, 'packageKey' | 'hostKey' | 'installationIds'>) {
  const keys = new Set<string>([favorite.packageKey]);
  const expand = (value?: string) => {
    if (!value) return;
    keys.add(value);
    if (value.startsWith('keeco.')) keys.add(value.slice('keeco.'.length));
    else if (/^[\w.-]+$/u.test(value)) keys.add(`keeco.${value}`);
  };
  expand(favorite.hostKey);
  for (const id of favorite.installationIds ?? []) keys.add(id);
  return keys;
}
/** A home panel belongs to the favorited plugin when the slot source names that plugin. */
export function favoriteOwnsPanel(
  favorite: Pick<HomeFavorite, 'packageKey' | 'hostKey' | 'installationIds'>,
  panel: { pluginKey?: string | undefined; moduleId?: string | undefined }
) {
  const keys = identityKeys(favorite);
  return [panel.pluginKey, panel.moduleId].some((value) => !!value && keys.has(value));
}

function subscribe(listener: () => void) {
  window.addEventListener(changed, listener);
  window.addEventListener('storage', listener);
  return () => {
    window.removeEventListener(changed, listener);
    window.removeEventListener('storage', listener);
  };
}
export function useHomeFavorites(subjectId?: string) {
  const snapshot = useSyncExternalStore(
    subscribe,
    () => readSnapshot(subjectId),
    () => null
  );
  const favorites = useMemo(() => parseHomeFavorites(snapshot), [snapshot]);
  const save = useCallback(
    (next: readonly HomeFavorite[]) => setHomeFavorites(next, subjectId),
    [subjectId]
  );
  return [favorites, save] as const;
}
