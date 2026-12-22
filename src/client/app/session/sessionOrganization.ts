import { useCallback, useMemo, useSyncExternalStore } from 'react';
import { useAuth } from '@keeco/shared/auth';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import {
  announceProjectsChanged,
  assignSessionProject
} from '@keeco/plugins/projects/client/projectApi';
import { getSessionDetail } from './sessionApi';

export const SESSION_DRAG_TYPE = 'application/x-keeco-session';
export const PROJECT_DRAG_TYPE = 'application/x-keeco-project';
export function organizationIdentity(user: { id: string; tenantId?: string } | null | undefined) {
  return user ? `${user.tenantId}:${user.id}` : '';
}
export function readDraggedId(
  transfer: DataTransfer,
  type: string,
  identity: string
): string | null {
  try {
    const value = JSON.parse(transfer.getData(type));
    return identity &&
      value.identity === identity &&
      typeof value.id === 'string' &&
      value.id.length <= 200
      ? value.id
      : null;
  } catch {
    return null;
  }
}
export function reorderedIds(
  ids: string[],
  source: string,
  target: string,
  after: boolean
): string[] {
  if (source === target || !ids.includes(source) || !ids.includes(target)) return ids;
  const next = ids.filter((id) => id !== source);
  next.splice(next.indexOf(target) + (after ? 1 : 0), 0, source);
  return next;
}

export function announceSessionMetadataChanged(sessionId: string) {
  announceProjectsChanged();
  window.dispatchEvent(
    new CustomEvent('keeco-session-metadata-changed', { detail: { sessionId } })
  );
}
export async function moveSessionToProject(
  sessionId: string,
  projectId: string | null,
  expectedProjectId?: string | null,
  unchangedProjectIds: readonly string[] = []
) {
  const detail = await getSessionDetail(sessionId);
  if ((detail.session.projectId ?? null) === projectId) return;
  if (expectedProjectId !== undefined && (detail.session.projectId ?? null) !== expectedProjectId) {
    announceSessionMetadataChanged(sessionId);
    throw new Error('会话的项目归属已变化，请关闭后重新选择。');
  }
  // Dropping into the same folder group must not move between its underlying projects.
  if (detail.session.projectId && unchangedProjectIds.includes(detail.session.projectId)) return;
  await assignSessionProject(sessionId, projectId, detail.session.revision);
  announceSessionMetadataChanged(sessionId);
}

function readPins(key: string) {
  try {
    return localStorage.getItem(key) ?? '[]';
  } catch {
    return '[]';
  }
}
function parsePins(raw: string): string[] {
  try {
    const ids: unknown = JSON.parse(raw);
    return Array.isArray(ids)
      ? [...new Set(ids.filter((id): id is string => typeof id === 'string'))]
      : [];
  } catch {
    return [];
  }
}
function subscribe(listener: () => void) {
  window.addEventListener('keeco-session-pins-changed', listener);
  window.addEventListener('storage', listener);
  return () => {
    window.removeEventListener('keeco-session-pins-changed', listener);
    window.removeEventListener('storage', listener);
  };
}
/** Local navigation preferences only; never changes ownership or conversation drafts. */
export function useSessionPins() {
  const { user } = useAuth();
  const identity = organizationIdentity(user);
  const key = `keeco.session.pins.${identity}`;
  const raw = useSyncExternalStore(
    subscribe,
    useCallback(() => (identity ? readPins(key) : '[]'), [identity, key]),
    () => '[]'
  );
  const ids = useMemo(() => parsePins(raw), [raw]);
  function update(targets: readonly string[], pinned?: boolean) {
    if (!identity) throw new Error(interfaceCopy('请先登录。'));
    const latest = new Set(parsePins(readPins(key)));
    let changed = false;
    for (const id of targets) {
      const add = pinned ?? !latest.has(id);
      if (latest.has(id) === add) continue;
      if (add) latest.add(id);
      else latest.delete(id);
      changed = true;
    }
    if (!changed) return;
    try {
      localStorage.setItem(key, JSON.stringify([...latest]));
    } catch {
      throw new Error(interfaceCopy('无法保存置顶设置，请检查浏览器存储后重试。'));
    }
    window.dispatchEvent(new Event('keeco-session-pins-changed'));
  }
  return {
    ids,
    identity,
    toggle: (id: string) => update([id]),
    setPinned: (targets: readonly string[], pinned: boolean) => update(targets, pinned)
  };
}
