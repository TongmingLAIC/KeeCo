import { useEffect, useMemo, useSyncExternalStore } from 'react';
import { z } from 'zod';
import { memoryConnectionServerName } from '../pluginUI/memoryConnection';
import type { AuthUser } from '../auth/AuthContext';
import { authSubjectId } from '../auth/subject';

const identity = z.string().min(1);
const named = { name: identity };
const workspaceId = z.enum(['kee', 'meeting-records']);
const entrySchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('workspace'), id: workspaceId }),
  z.object({
    kind: z.literal('plugin'),
    packageKey: identity,
    installationId: identity.optional(),
    entry: z.literal('workspace').optional()
  }),
  z.object({
    kind: z.literal('agent'),
    id: identity,
    installationId: identity.optional(),
    installationRevisionId: identity.optional(),
    entry: z.enum(['card', 'workspace']).optional(),
    ...named
  })
]);
export type HomeRecentEntry = z.infer<typeof entrySchema>;
const storedEntrySchema = entrySchema.or(
  z
    .object({ kind: z.literal('application'), id: z.literal('memory') })
    .transform((): HomeRecentEntry => ({
      kind: 'plugin',
      packageKey: memoryConnectionServerName,
      entry: 'workspace'
    }))
);

const limit = 6;
const changed = 'keeco:home-recent-usage';

export function homeRecentScope(user: AuthUser | null | undefined) {
  const subject = authSubjectId(user);
  return subject
    ? `keeco.home-recent-usage.v1:${JSON.stringify([subject, user?.tenantId])}`
    : undefined;
}

export function homeRecentKey(entry: HomeRecentEntry) {
  switch (entry.kind) {
    case 'workspace':
      return JSON.stringify([entry.kind, entry.id]);
    case 'plugin':
      return JSON.stringify([entry.kind, entry.packageKey]);
    case 'agent':
      return JSON.stringify([entry.kind, entry.id, entry.installationId, entry.entry]);
  }
}

export function useRecordHomeWorkspace(
  user: AuthUser | null | undefined,
  id: z.infer<typeof workspaceId>,
  ready: boolean
) {
  const scope = ready ? homeRecentScope(user) : undefined;
  useEffect(() => {
    if (scope) recordHomeUsage(scope, [{ kind: 'workspace', id }]);
  }, [id, scope]);
}

function readSnapshot(scope?: string) {
  try {
    return scope ? localStorage.getItem(scope) : null;
  } catch {
    return null;
  }
}

function parseSnapshot(snapshot: string | null) {
  try {
    const value: unknown = JSON.parse(snapshot ?? 'null');
    if (Array.isArray(value)) {
      const entries = new Map<string, HomeRecentEntry>();
      for (const item of value) {
        const entry = storedEntrySchema.safeParse(item);
        if (!entry.success) continue;
        const key = homeRecentKey(entry.data);
        if (!entries.has(key)) entries.set(key, entry.data);
      }
      return [...entries.values()];
    }
  } catch {
    // A malformed shortcut cache can be replaced by the next successful use.
  }
  return [];
}

export function recordHomeUsage(scope: string | undefined, entries: readonly HomeRecentEntry[]) {
  if (!scope || !entries.length) return;
  const snapshot = readSnapshot(scope);
  const recent = new Map<string, HomeRecentEntry>();
  for (const value of [...entries, ...parseSnapshot(snapshot)]) {
    const parsed = entrySchema.safeParse(value);
    if (!parsed.success) continue;
    const entry = parsed.data;
    const key = homeRecentKey(entry);
    if (!recent.has(key)) recent.set(key, entry);
    if (recent.size === limit) break;
  }
  const next = JSON.stringify([...recent.values()]);
  if (next === snapshot) return;
  try {
    localStorage.setItem(scope, next);
    window.dispatchEvent(new Event(changed));
  } catch {
    // Shortcut storage must not interfere with the completed action.
  }
}

function subscribe(listener: () => void) {
  window.addEventListener(changed, listener);
  window.addEventListener('storage', listener);
  return () => {
    window.removeEventListener(changed, listener);
    window.removeEventListener('storage', listener);
  };
}

export function useHomeRecentUsage(scope?: string) {
  const snapshot = useSyncExternalStore(
    subscribe,
    () => readSnapshot(scope),
    () => null
  );
  return useMemo(() => parseSnapshot(snapshot), [snapshot]);
}
