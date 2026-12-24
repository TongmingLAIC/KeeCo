import { z } from 'zod';
import type { RunRecord } from '@keeco/agent-runtime';
import { sessionToolContext } from '../tool-context.js';
import type { BuiltinToolContribution } from '../types.js';
import { gitWorkbenchTools, type GitWorkbenchPort } from './git-workbench-tools.js';

import type { GitCall } from '@keeco/contracts';
export type { GitCall };

export interface GitToolsPort {
  gitWorkbench?: GitWorkbenchPort;
  gitStatus(input: GitCall): Promise<Record<string, unknown>>;
  gitDiff(input: GitCall & { path?: string; staged?: boolean }): Promise<Record<string, unknown>>;
  gitLog(input: GitCall & { limit?: number; path?: string }): Promise<unknown>;
  gitCommit(input: GitCall & { message: string; paths: string[] }): Promise<unknown>;
}

export interface GitToolHost {
  git?: GitToolsPort;
}

/** Git reads, compatibility commit and revision-bound workspace operations. */
export function gitTools(resolve: () => GitToolHost | null): BuiltinToolContribution[] {
  const port = (run: RunRecord, dispatch?: { readonly callId: string }) => {
    const ctx = sessionToolContext(run, dispatch);
    const host = resolve();
    if (!host) throw new Error('session_tool_context_required');
    if (!host.git) throw new Error('git_tools_unavailable');
    return { ctx, git: host.git };
  };
  return [
    ...gitWorkbenchTools(() => resolve()?.git?.gitWorkbench ?? null),
    {
      id: 'git.status',
      activity: 'resourceRead',
      description:
        'Show branch and working tree status in the repository selected for this session or its project repository. The host resolves the authorized directory. Results include a dirty file count and bounded porcelain entries.',
      sideEffect: 'none',
      parallelRead: true,
      schema: z.strictObject({}),
      async run(input, run, signal, dispatch) {
        const { ctx, git } = port(run, dispatch);
        return git.gitStatus({
          actor: { tenantId: ctx.scope.tenantId, userId: ctx.actor.id },
          sessionId: ctx.sessionId,
          ...(signal ? { signal } : {})
        });
      }
    },
    {
      id: 'git.diff',
      activity: 'resourceRead',
      description:
        'Show a unified diff of the session repository, optionally for one path or staged-only. Output is bounded with an honest truncation flag. Local directory projects return unstaged changes by default and staged changes when staged=true.',
      sideEffect: 'none',
      parallelRead: true,
      schema: z.strictObject({
        path: z.string().min(1).max(512).optional(),
        staged: z.boolean().optional()
      }),
      async run(input, run, signal, dispatch) {
        const { ctx, git } = port(run, dispatch);
        return git.gitDiff({
          actor: { tenantId: ctx.scope.tenantId, userId: ctx.actor.id },
          sessionId: ctx.sessionId,
          ...(input['path'] ? { path: input['path'] as string } : {}),
          staged: (input['staged'] as boolean | undefined) ?? false,
          ...(signal ? { signal } : {})
        });
      }
    },
    {
      id: 'git.log',
      activity: 'resourceRead',
      description:
        'Read back recent commit history of the session repository (oneline entries, newest first), optionally scoped to one path.',
      sideEffect: 'none',
      parallelRead: true,
      schema: z.strictObject({
        limit: z.number().int().min(1).max(50).optional(),
        path: z.string().min(1).max(512).optional()
      }),
      async run(input, run, signal, dispatch) {
        const { ctx, git } = port(run, dispatch);
        return {
          ...((await git.gitLog({
            actor: { tenantId: ctx.scope.tenantId, userId: ctx.actor.id },
            sessionId: ctx.sessionId,
            limit: (input['limit'] as number | undefined) ?? 20,
            ...(input['path'] ? { path: input['path'] as string } : {}),
            ...(signal ? { signal } : {})
          })) as Record<string, unknown>)
        };
      }
    },
    {
      id: 'git.commit',
      description:
        'Stage explicit paths and commit them in the session repository. Only the named paths are staged — other dirty files stay untouched. Returns the commit id plus before/after dirty counts. Push and remotes are out of scope.',
      sideEffect: 'external-unknown',
      schema: z.strictObject({
        message: z.string().trim().min(1).max(500),
        paths: z.array(z.string().min(1).max(512)).min(1).max(100)
      }),
      async run(input, run, signal, dispatch) {
        const { ctx, git } = port(run, dispatch);
        return {
          ...((await git.gitCommit({
            actor: { tenantId: ctx.scope.tenantId, userId: ctx.actor.id },
            sessionId: ctx.sessionId,
            message: input['message'] as string,
            paths: input['paths'] as string[],
            ...(signal ? { signal } : {})
          })) as Record<string, unknown>)
        };
      }
    }
  ];
}

const declarations = new Map(gitTools(() => null).map((tool) => [tool.id, tool]));

export const gitToolDeclaration = (id: string) => declarations.get(id);

export function gitResourcePermission(id: string) {
  const tool = gitToolDeclaration(id);
  if (tool) return tool.sideEffect === 'none' ? 'projects.files.read' : 'projects.git';
}
