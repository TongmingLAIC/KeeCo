import { Context, mountServiceScope } from '@keeco/cordis';
import {
  SessionCommandRegistry,
  createSessionCommandRegistryPlugin,
  type SessionCommandPorts
} from './registry.js';
import { askCommandPlugin, askCommandDefinition } from '../command-ask/index.js';
import { planCommandPlugin, planCommandDefinition } from '../command-plan/index.js';
import { executeCommandPlugin, executeCommandDefinition } from '../command-execute/index.js';
import { goalCommandPlugin, goalCommandDefinition } from '../command-goal/index.js';
import { compactCommandPlugin, compactCommandDefinition } from '../command-compact/index.js';
import {
  permissionCommandPlugin,
  permissionCommandDefinition
} from '../permission-control/command.js';
export * from './registry.js';

const contributions = [
  { plugin: askCommandPlugin, definition: askCommandDefinition },
  { plugin: planCommandPlugin, definition: planCommandDefinition },
  { plugin: executeCommandPlugin, definition: executeCommandDefinition },
  { plugin: goalCommandPlugin, definition: goalCommandDefinition },
  { plugin: compactCommandPlugin, definition: compactCommandDefinition },
  { plugin: permissionCommandPlugin, definition: permissionCommandDefinition }
];
export const sessionCommandPlugins = Object.freeze(contributions.map((entry) => entry.plugin));
export const sessionCommandDefinitions = contributions.map((entry) => entry.definition);

/** Mount trusted command contributions below the installation's private service provider. */
export async function mountSessionCommands(
  parent: Context,
  ports: SessionCommandPorts = {},
  selected = sessionCommandPlugins
) {
  const plugins = [...selected];
  // The catalog mounts exact native modules. The programmatic entry can also
  // receive other contributions; their services and events belong to this installation.
  const branch = plugins.every((plugin) => sessionCommandPlugins.includes(plugin))
    ? undefined
    : mountServiceScope(parent, 'session command installation');
  const scope = branch?.context ?? parent.isolate('sessionCommands');
  const registry = new SessionCommandRegistry();
  const owner = scope.plugin(createSessionCommandRegistryPlugin(registry, ports));
  const dispose = branch?.dispose ?? owner.dispose;
  const fibers = new Map<string, ReturnType<Context['plugin']>>();
  try {
    await owner;
    for (const plugin of plugins) {
      const fiber = owner.ctx.plugin(plugin);
      await fiber;
      fibers.set(plugin.name!, fiber);
    }
  } catch (cause) {
    try {
      await dispose();
    } catch (cleanup) {
      throw new AggregateError([cause, cleanup], 'session command mount and cleanup failed', {
        cause: cleanup
      });
    }
    throw cause;
  }
  return { registry, fibers, dispose };
}

/** Standalone hosts own their root. Application hosts call mountSessionCommands. */
export async function createSessionCommands(
  ports: SessionCommandPorts = {},
  selected = sessionCommandPlugins
) {
  const root = new Context();
  try {
    const commands = await mountSessionCommands(root, ports, selected);
    return { ...commands, dispose: () => root.fiber.dispose() };
  } catch (cause) {
    await root.fiber.dispose();
    throw cause;
  }
}
