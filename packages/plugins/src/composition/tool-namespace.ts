import entries from './bindings/session.namespace.js';
import { reservedIds, type SessionNamespace } from './slots/session.namespace.js';

function activeNamespaces(providers: readonly SessionNamespace[]) {
  const namespaces: Record<string, readonly string[]> = Object.create(null);
  const active = new Set<string>();
  for (const { owner, ids } of providers) {
    if (Object.hasOwn(namespaces, owner)) throw new Error('duplicate_session_namespace:' + owner);
    for (const id of ids) {
      if (!reservedIds.has(id) || active.has(id)) throw new Error('invalid_session_tool:' + id);
      active.add(id);
    }
    namespaces[owner] = Object.freeze([...ids]);
  }
  return Object.freeze(namespaces);
}
export const sessionToolNamespaces = activeNamespaces(entries);
const reservedTools = new Set<string>(Object.values(sessionToolNamespaces).flat());

export const isSessionTool = (id: string) => reservedTools.has(id);

export function assertSessionToolNamespace(id: string) {
  if (/^session[._]/.test(id) && !reservedTools.has(id))
    throw new Error(`reserved_session_tool_namespace:${id}`);
}
