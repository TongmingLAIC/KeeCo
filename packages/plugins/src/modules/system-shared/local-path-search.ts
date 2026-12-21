import { z } from 'zod';
import type { RunRecord } from '@keeco/agent-runtime';
import { sessionToolContext } from '../tool-context.js';
import type { BuiltinToolContribution } from '../types.js';
import { localPathSearchId } from './desktop-file-copy.js';
import type { DesktopToolDisplay } from './desktop-file-copy.js';

export const localPathQuery = z.strictObject({
  name: z
    .string()
    .trim()
    .min(1)
    .max(180)
    .regex(/^[^./\\\p{Cc}][^/\\\p{Cc}]*$/u),
  kind: z.enum(['file', 'directory']).optional()
});
export type LocalPathQuery = z.infer<typeof localPathQuery>;
type Actor = { tenantId: string; userId: string };
type PathSearch = {
  canSearchPaths(actor: Actor, sessionId: string): Promise<boolean>;
  searchPaths(
    actor: Actor,
    sessionId: string,
    query: LocalPathQuery,
    signal?: AbortSignal
  ): Promise<{
    matches: { path: string; kind: 'file' | 'directory' }[];
    partial: boolean;
    scope: string;
  }>;
};

export function localPathSearchAccess(
  folders: Pick<PathSearch, 'canSearchPaths'>,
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
  folders: Pick<PathSearch, 'searchPaths'>,
  plugin: {
    display: DesktopToolDisplay;
    read<T>(
      identity: { tenantId: string; userId: string; ownerId: string; deviceId: string },
      task: () => Promise<T>
    ): Promise<T>;
  },
  allowed: (run: RunRecord) => Promise<boolean>
): BuiltinToolContribution {
  return {
    id: localPathSearchId,
    display: plugin.display,
    description:
      'Find local files or directories by literal name in this desktop owner’s home when the conversation has no selected folder. Use for requests to locate a folder or file. Returns matching absolute paths and kinds only. A partial result covers only visited locations.',
    schema: localPathQuery,
    sideEffect: 'none',
    async run(args, run, signal, dispatch) {
      const ctx = sessionToolContext(run, dispatch);
      const proof = ctx.actor.authorityCeiling.localOwnerAuthentication;
      if (!proof || !(await allowed(run)))
        throw new Error('local_path_search_desktop_owner_required');
      const actor = { tenantId: ctx.scope.tenantId, userId: ctx.actor.id };
      const result = await plugin.read(
        { ...actor, ownerId: proof.ownerId, deviceId: proof.deviceId },
        () => folders.searchPaths(actor, ctx.sessionId, localPathQuery.parse(args), signal)
      );
      if (!(await allowed(run))) throw new Error('local_path_search_desktop_owner_required');
      return result;
    }
  };
}
