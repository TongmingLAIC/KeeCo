import { lstat, opendir, realpath } from 'node:fs/promises';
import { join, sep } from 'node:path';
import { z } from 'zod';
import type { RunRecord } from '@keeco/agent-runtime';
import { sessionToolContext } from '../tool-context.js';
import type { BuiltinToolContribution } from '../types.js';
import type { LocalProjectFolders } from '../projects/local-folders.js';

const search = z.strictObject({
  name: z
    .string()
    .trim()
    .min(1)
    .max(180)
    .regex(/^[^./\\\p{Cc}][^/\\\p{Cc}]*$/u),
  kind: z.enum(['file', 'directory']).optional()
});
export type LocalPathQuery = z.infer<typeof search>;
const skip = new Set(['node_modules', 'Library', 'AppData', '$RECYCLE.BIN']);

/** Enumerate names only, breadth first. Both roots are supplied by the desktop host. */
export async function searchLocalPathNames(
  home: string,
  data: string,
  input: LocalPathQuery,
  signal: AbortSignal
) {
  const query = search.parse(input);
  const needle = query.name.toLowerCase();
  const root = await realpath(home);
  const privateRoot = await realpath(data);
  const pending = [root];
  const matches: { path: string; kind: 'file' | 'directory' }[] = [];
  let partial = false;
  let seen = 0;
  let cursor = 0;
  const deadline = Date.now() + 4000;
  while (cursor < pending.length) {
    signal.throwIfAborted();
    if (Date.now() >= deadline || seen >= 60000 || matches.length >= 40) {
      partial = true;
      break;
    }
    const dir = pending[cursor++]!;
    try {
      if ((await realpath(dir)) !== dir || dir === privateRoot || dir.startsWith(privateRoot + sep))
        continue;
      const entries = await opendir(dir);
      for await (const entry of entries) {
        signal.throwIfAborted();
        if (++seen > 60000 || matches.length >= 40 || Date.now() >= deadline) {
          partial = true;
          break;
        }
        if (entry.name.startsWith('.') || entry.name.endsWith('.app') || skip.has(entry.name))
          continue;
        const path = join(dir, entry.name);
        if (path === privateRoot || entry.isSymbolicLink()) continue;
        const kind = entry.isDirectory() ? 'directory' : entry.isFile() ? 'file' : undefined;
        if (!kind) continue;
        if (kind === 'directory') {
          if (pending.length < 2048) pending.push(path);
          else partial = true;
        }
        if ((!query.kind || query.kind === kind) && entry.name.toLowerCase().includes(needle)) {
          if ((await realpath(path)) === path && !(await lstat(path)).isSymbolicLink())
            matches.push({ path, kind });
        }
      }
    } catch (error) {
      signal.throwIfAborted();
      if (dir === root) throw error;
      partial = true;
    }
  }
  signal.throwIfAborted();
  return {
    matches,
    partial,
    scope: 'visible names under the desktop user home, excluding private and system locations'
  };
}

export function localPathSearchAccess(
  folders: Pick<LocalProjectFolders, 'canSearchPaths'>,
  residentFor?: (
    tenantId: string,
    sessionId: string
  ) => Promise<{
    agentId: string;
    installationId: string;
    ownerId: string;
    ownerUserId: string;
  } | null>
) {
  return async (run: RunRecord) => {
    const principal = run.input.principal;
    const session = run.input.sessionContext;
    if (
      !session ||
      !run.binding ||
      !principal?.localOwnerAuthentication ||
      principal.subject.kind !== 'user' ||
      principal.source !== 'trusted-local' ||
      principal.delegatedBy ||
      principal.peerAccess ||
      run.parentRunId ||
      session.parentRunId ||
      run.binding.agentDebug ||
      run.binding.catalogConsultation
    )
      return false;
    const agent = run.binding.agent;
    if (agent) {
      if (agent.capabilityPolicy !== 'session' || agent.storeInstallation || run.binding.graph)
        return false;
      const resident = await residentFor?.(principal.tenantId, session.sessionId);
      if (
        !resident ||
        resident.ownerId !== principal.localOwnerAuthentication.ownerId ||
        resident.ownerUserId !== principal.subject.id ||
        resident.agentId !== agent.agentId ||
        resident.installationId !== agent.installationId
      )
        return false;
    }
    return folders.canSearchPaths(
      { tenantId: principal.tenantId, userId: principal.subject.id },
      session.sessionId
    );
  };
}

export function localPathSearchTool(
  folders: LocalProjectFolders,
  allowed = localPathSearchAccess(folders)
): BuiltinToolContribution {
  return {
    id: 'local.paths.search',
    description:
      'Find local files or directories by literal name in this desktop owner’s home when the conversation has no selected folder. Use for requests to locate a folder or file. Returns matching absolute paths and kinds only. A partial result covers only visited locations.',
    schema: search,
    sideEffect: 'none',
    async run(args, run, signal, dispatch) {
      const ctx = sessionToolContext(run, dispatch);
      if (!(await allowed(run))) throw new Error('local_path_search_desktop_owner_required');
      const result = await folders.searchPaths(
        { tenantId: ctx.scope.tenantId, userId: ctx.actor.id },
        ctx.sessionId,
        search.parse(args),
        signal
      );
      if (!(await allowed(run))) throw new Error('local_path_search_desktop_owner_required');
      return result;
    }
  };
}
