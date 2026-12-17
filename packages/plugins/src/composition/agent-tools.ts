import {
  projectFileNativeTools,
  type ProjectFileToolHost
} from '../modules/workspace-files/index.js';
import type { Context, Fiber } from '@keeco/cordis';
import { builtinCapabilityOwner } from '../modules/catalog.js';
import { ownBuiltinTools } from '../modules/owned-tools.js';
import type { BuiltinToolContribution } from '../modules/types.js';
import {
  agentRuntimeTools,
  sessionRuntimeTools,
  type SessionRuntimeHost
} from '../modules/sessions/index.js';
import { memoryTools } from '../modules/memory/index.js';
import { websearchTools } from '../modules/websearch/index.js';
import { skillTools } from '../modules/skills/index.js';
import { interactionNativeTools } from '../modules/interactions/index.js';
import { projectManagementTools, projectContextTools } from '../modules/projects/index.js';
import { gitTools, type GitToolHost } from '../modules/git/index.js';
import type { ProjectToolHost } from '../modules/projects/tools.js';
import { projectProcessNativeTools } from '../modules/project-files/index.js';
import type { ProjectProcessToolHost } from '../modules/project-files/tools.js';
import { sessionManagementTools } from '../modules/session-management/index.js';
import type { WorkManagement } from '../modules/work-management/index.js';

/** Composition owns business selection; the execution target owns sealed dispatch only. */
export function createCoreToolContributions(options: {
  runtime: Parameters<typeof agentRuntimeTools>[0];
  memory: Parameters<typeof memoryTools>[0];
  web?: Parameters<typeof websearchTools>[0];
  skills: Parameters<typeof skillTools>[0];
  session: () =>
    | (SessionRuntimeHost &
        ProjectToolHost &
        GitToolHost &
        ProjectFileToolHost &
        ProjectProcessToolHost & { management?: WorkManagement })
    | null;
}): BuiltinToolContribution[] {
  const beforePublish: NonNullable<typeof options.runtime.beforeFinish> = async (run, checks) => {
    await options.runtime.beforeFinish?.(run, checks);
    await options.session()?.revisionTasks?.beforePublish(run);
  };
  return [
    ...agentRuntimeTools({
      ...options.runtime,
      resourceAccess: options.session,
      moduleForCapability: builtinCapabilityOwner,
      beforeFinish: beforePublish
    }),
    ...memoryTools(options.memory),
    ...(options.web ? websearchTools(options.web) : []),
    ...skillTools(options.skills),
    ...sessionRuntimeTools({
      resolve: options.session,
      interactions: interactionNativeTools(options.session)
    }),
    ...sessionManagementTools(() => options.session()?.management),
    ...projectManagementTools(() => options.session()?.management),
    ...projectContextTools(options.session),
    ...gitTools(options.session),
    ...projectFileNativeTools(options.session, async (run) => {
      await options.session()?.revisionTasks?.beforePublish(run);
    }),
    ...projectProcessNativeTools(options.session)
  ];
}

/** Each module is a Cordis child fiber, sharing the existing target/registry. */
export async function mountBuiltinToolOwners(
  context: Context,
  tools: readonly BuiltinToolContribution[]
) {
  const groups = new Map<string, BuiltinToolContribution[]>();
  for (const tool of tools) {
    if (tool.lifecycle) continue; // Already owned by its service plugin.
    const module = builtinCapabilityOwner(tool.id) ?? 'host';
    const group = groups.get(module) ?? [];
    group.push(tool);
    groups.set(module, group);
  }
  const fibers: Fiber[] = [];
  const owned = new Map<BuiltinToolContribution, BuiltinToolContribution>();
  const close = async () => {
    const results = await Promise.allSettled(
      fibers
        .splice(0)
        .reverse()
        .map((fiber) => fiber.dispose())
    );
    const errors = results
      .filter((result) => result.status === 'rejected')
      .map((result) => result.reason);
    if (errors.length) throw new AggregateError(errors, 'builtin_tool_owners_cleanup_failed');
  };
  try {
    for (const [module, contributions] of groups) {
      const fiber = context.plugin({
        name: `keeco-builtin-tools-${module}`,
        apply(ctx) {
          ownBuiltinTools(ctx, contributions).forEach((tool, index) =>
            owned.set(contributions[index]!, tool)
          );
        }
      });
      fibers.push(fiber);
      await fiber;
    }
    return { tools: tools.map((tool) => owned.get(tool) ?? tool), close };
  } catch (cause) {
    try {
      await close();
    } catch (cleanup) {
      throw new AggregateError([cause, cleanup], 'builtin_tool_owners_prepare_failed', {
        cause: cleanup
      });
    }
    throw cause;
  }
}
