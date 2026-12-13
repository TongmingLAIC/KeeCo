import type { Context, Fiber } from '@keeco/cordis';
import type { Pool } from 'pg';
import { postgresEngine } from '@keeco/storage';
import type { KnowledgeService } from '@keeco/knowledge';
import type { CapabilityPermissionPort } from '@keeco/plugin-permissions';
import type { BuiltinToolContribution } from '../modules/types.js';
import { directoryRegistration, knowledgeRegistration } from './rows.js';
import type { PluginRegistration } from './mount.js';

/** API and Worker use the same service instances and Cordis-owned tool handlers. */
export async function mountBusinessCapabilities(options: {
  context: Context;
  pool: Pool;
  permissions: CapabilityPermissionPort;
  knowledge: KnowledgeService | null;
  mount?: (registration: PluginRegistration) => Promise<Fiber>;
  onPollError?: (error: unknown) => void;
}) {
  const fibers: Fiber[] = [];
  const tools: BuiltinToolContribution[] = [];
  const mount = async (registration: PluginRegistration) => {
    const fiber = options.mount
      ? await options.mount(registration)
      : options.context.plugin(registration.plugin);
    fibers.push(fiber);
    await fiber;
    return fiber;
  };
  const close = async () => {
    const results = await Promise.allSettled(
      fibers
        .splice(0)
        .reverse()
        .map((fiber) => fiber.dispose())
    );
    const failures = results
      .filter((result) => result.status === 'rejected')
      .map((result) => result.reason);
    if (failures.length) throw new AggregateError(failures, 'business_plugin_cleanup_failed');
  };
  try {
    if (options.knowledge) {
      const fiber = await mount(
        knowledgeRegistration({
          engine: postgresEngine(options.pool, { detached: true }),
          permissions: options.permissions,
          service: options.knowledge,
          ...(options.onPollError ? { onPollError: options.onPollError } : {})
        })
      );
      tools.push(...fiber.ctx.knowledge.tools);
    }
    const directory = await mount(directoryRegistration(options.pool, options.permissions));
    tools.push(...directory.ctx.directory.tools);
    return { tools, directory: directory.ctx.directory.service, close };
  } catch (cause) {
    try {
      await close();
    } catch (cleanup) {
      throw new AggregateError([cause, cleanup], 'business_plugin_prepare_failed', {
        cause: cleanup
      });
    }
    throw cause;
  }
}
