import { z } from 'zod';
import type { RunRecord } from '@keeco/agent-runtime';
import { sessionToolContext } from '../tool-context.js';
import type { BuiltinToolContribution } from '../types.js';

export interface ProjectCall {
  actor: { tenantId: string; userId: string };
  sessionId: string;
  signal?: AbortSignal;
}

export interface ProjectToolsPort {
  searchSessions(
    input: ProjectCall & { query: string; limit: number }
  ): Promise<Record<string, unknown>>;
}

export interface ProjectToolHost {
  projects?: ProjectToolsPort;
}

export function projectContextTools(
  resolve: () => ProjectToolHost | null
): BuiltinToolContribution[] {
  const port = (run: RunRecord, dispatch?: { readonly callId: string }) => {
    const ctx = sessionToolContext(run, dispatch);
    const host = resolve();
    if (!host) throw new Error('session_tool_context_required');
    if (!host.projects) throw new Error('project_tools_unavailable');
    return { ctx, projects: host.projects };
  };
  return [
    {
      id: 'project.sessions.search',
      sideEffect: 'none',
      parallelRead: true,
      activity: 'resourceRead',
      description:
        "Search the user's other sessions linked to this session's project for a phrase, returning locatable excerpts with session and item ids. Use it when project history is relevant; current-session history is already in context.",
      schema: z.strictObject({
        query: z.string().trim().min(2).max(200),
        limit: z.number().int().min(1).max(20).optional()
      }),
      async run(input, run, signal, dispatch) {
        const { ctx, projects } = port(run, dispatch);
        return projects.searchSessions({
          actor: { tenantId: ctx.scope.tenantId, userId: ctx.actor.id },
          sessionId: ctx.sessionId,
          query: input['query'] as string,
          limit: (input['limit'] as number | undefined) ?? 10,
          ...(signal ? { signal } : {})
        });
      }
    }
  ];
}
