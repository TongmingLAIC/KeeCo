import providers from './bindings/agent.tools.js';
import type { Context, Fiber } from '@keeco/cordis';
import { builtinCapabilityOwner } from '../modules/catalog.js';
import { ownBuiltinTools } from '../modules/owned-tools.js';
import type { BuiltinToolContribution } from '../modules/types.js';

type Intersection<T> = (T extends unknown ? (arg: T) => void : never) extends (arg: infer I) => void
  ? I
  : never;
type Options = Intersection<Parameters<(typeof providers)[number]['create']>[0]>;
type Factory = (options: Options) => BuiltinToolContribution[];

// Session control tools must precede the tools they expose to the driver.
export function createCoreToolContributions<T extends Options>(
  options: T
): BuiltinToolContribution[] {
  const factories: readonly { prepare?: Factory; create: Factory }[] = providers;
  return [
    ...factories.flatMap((entry) => entry.prepare?.(options) ?? []),
    ...factories.flatMap((entry) => entry.create(options))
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
