import type { Fiber } from '@keeco/cordis';
import type { BuiltinToolContribution } from '../modules/types.js';
import type { PluginRegistration } from './mount.js';
import resources, {
  type BusinessOptions,
  type BusinessResource,
  type BusinessServices
} from './bindings/business.resource.js';

export async function mountBusinessCapabilities<T extends BusinessOptions>(options: T) {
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
    const result: {
      tools: BuiltinToolContribution[];
      close: typeof close;
    } & Partial<BusinessServices> = { tools, close };
    for (const register of resources as readonly BusinessResource[]) {
      const resource = await register(options, mount);
      if (!resource) continue;
      tools.push(...resource.tools);
      for (const key of Object.keys(resource.services ?? {}))
        if (key in result) throw new Error('duplicate_business_service：重复的业务服务 ' + key);
      Object.assign(result, resource.services);
    }
    return result;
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
