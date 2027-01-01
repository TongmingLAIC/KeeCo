import type { PluginInstallationRecord, PluginPackageRecord } from './types.js';

/**
 * Activation port: the boundary between the lifecycle state
 * machine and an actual execution assembly. Implementations must confirm
 * real resource acquisition/release — `release()` resolves only after the
 * plugin's resources are actually freed (per the foundation rule: a callback
 * marker alone is not disposal proof). The production implementation is the
 * Cordis activator in apps/api (official `Context.plugin` + `Fiber.dispose`);
 * untrusted packages never reach this port (blocked at enable).
 */
export interface PluginActivationHandle {
  release(): Promise<void>;
}

/** Activation must either clean up on rejection or return a retryable owner. */
export class PluginActivationCleanupError extends Error {
  constructor(
    readonly handle: PluginActivationHandle,
    cause: unknown
  ) {
    super('插件激活清理失败', { cause });
    this.name = 'PluginActivationCleanupError';
  }
}

export interface PluginActivator {
  /** A rejected activation must have released resources or throw PluginActivationCleanupError. */
  activate(
    pkg: PluginPackageRecord,
    installation: PluginInstallationRecord
  ): Promise<PluginActivationHandle>;
}
