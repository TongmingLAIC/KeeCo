import { scopeStoragePrefixes } from '../plugins/sessionResources';
import {
  readWorkspaceLayout,
  workspaceLayoutKey,
  writeWorkspaceLayout
} from './workspaceTabStorage';

/** First-message admission gives the same workspace a durable Session identity.
 * Move only this account's existing UI/recovery records before navigating. */
export function adoptSessionWorkspace(identity: string, search: string, sessionId: string) {
  const query = new URLSearchParams(search);
  const documentId = query.get('documentId') || query.get('attachmentId');
  const projectId = query.get('project');
  const from = documentId
    ? `${identity}:document:${documentId}`
    : `${identity}:session:${projectId ? `project:${projectId}` : 'new'}`;
  const to = `${identity}:session:${sessionId}`;
  if (from === to) return;
  const layout = readWorkspaceLayout(from);
  const existing = readWorkspaceLayout(to);
  if (layout && !existing) writeWorkspaceLayout(to, layout);
  try {
    const copies: [string, string][] = [];
    for (let index = 0; index < localStorage.length; index++) {
      const key = localStorage.key(index);
      if (!key) continue;
      for (const prefix of scopeStoragePrefixes) {
        if (key === prefix + from) copies.push([key, prefix + to]);
      }
      const prefix = 'keeco:editor-draft:v1:';
      if (key.startsWith(prefix)) {
        try {
          const [scope, resource] = JSON.parse(key.slice(prefix.length));
          if (scope === from && typeof resource === 'string')
            copies.push([key, prefix + JSON.stringify([to, resource])]);
        } catch {
          /* Keep unreadable recovery records in their original location. */
        }
      }
    }
    for (const [source, target] of copies) {
      const value = localStorage.getItem(source);
      if (value !== null && localStorage.getItem(target) === null)
        localStorage.setItem(target, value);
    }
    // A repeated admission must never replace the later Session layout.
    if (layout && readWorkspaceLayout(to)) localStorage.removeItem(workspaceLayoutKey(from));
  } catch {
    /* Keep original recovery data if browser storage is unavailable. */
  }
  return existing ? undefined : { from, to };
}
