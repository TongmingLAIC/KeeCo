import {
  projectEnvironmentPrepareSchema,
  projectEnvironmentQuerySchema,
  type ProjectEnvironmentRecord,
  type ProjectEnvironmentReview
} from '@keeco/contracts';
import { sessionToolContext } from '../tool-context.js';
import type { BuiltinToolContribution } from '../types.js';
import type { ProjectProcessCall } from './tools.js';

export interface ProjectEnvironmentToolsPort {
  review(input: ProjectProcessCall & { root?: string }): Promise<ProjectEnvironmentReview>;
  prepare(
    input: ProjectProcessCall & { root?: string; expectedDigest: string }
  ): Promise<ProjectEnvironmentRecord>;
}
export function projectEnvironmentNativeTools(
  resolve: () => ProjectEnvironmentToolsPort | undefined
): BuiltinToolContribution[] {
  return [
    {
      id: 'project.environment.review',
      sideEffect: 'none',
      parallelRead: false,
      schema: projectEnvironmentQuerySchema,
      description:
        'Inspect the current project npm manifests and prepared dependency cache. root is a project-relative package root; omit or use the returned empty string for the project root. Returns the exact digest required by prepare, current/stale state and installation policy. Does not download or run anything. Prepared means archives are cached; installation and command success must be checked in execution receipts.',
      async run(input, run, signal, dispatch) {
        const ctx = sessionToolContext(run, dispatch),
          port = resolve();
        if (!port) throw Error('project_environment_unavailable');
        const query = projectEnvironmentQuerySchema.parse(input);
        return {
          ...(await port.review({
            ...(query.root ? { root: query.root } : {}),
            actor: { tenantId: ctx.scope.tenantId, userId: ctx.actor.id },
            sessionId: ctx.sessionId,
            ...(signal ? { signal } : {})
          }))
        };
      }
    },
    {
      id: 'project.environment.prepare',
      sideEffect: 'external-unknown',
      executionTimeoutMs: 660_000,
      schema: projectEnvironmentPrepareSchema,
      description:
        'Prepare the current project locked npm dependencies from the public npm registry under a separate download authorization. First review and pass its exact expectedDigest; changed manifests are rejected. Downloads only locked HTTPS tarballs, verifies integrity and caches them under this account/project. Does not run lifecycle scripts or modify project files. Later project.process.run uses matching prepared archives for offline npm ci; private registries, Git dependencies and other package managers are not supported by this preparation operation.',
      async run(input, run, signal, dispatch) {
        const ctx = sessionToolContext(run, dispatch),
          port = resolve();
        if (!port) throw Error('project_environment_unavailable');
        const query = projectEnvironmentPrepareSchema.parse(input);
        const record = await port.prepare({
          expectedDigest: query.expectedDigest,
          ...(query.root ? { root: query.root } : {}),
          actor: { tenantId: ctx.scope.tenantId, userId: ctx.actor.id },
          sessionId: ctx.sessionId,
          runId: run.id,
          callId: ctx.callId,
          ...(signal ? { signal } : {})
        });
        if (record.status !== 'prepared')
          throw Error(
            `project_environment_${record.status}: ${record.error ?? '请读取环境状态。'}`
          );
        return { ...record };
      }
    }
  ];
}
