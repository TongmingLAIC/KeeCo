import type { Slots } from '@keeco/client-ui';
import type { Dispose } from './call.js';
import type { Files, Resources, Storage } from './data.js';
import type { Jobs, Models, Sessions, SystemPrompt, Tools } from './execution.js';
import type { Device, Notifications, Routes, SystemRecords } from './surface.js';
import type { Authorization, Channels, Connections } from './trust.js';

export type * from './call.js';
export type * from './data.js';
export type * from './execution.js';
export type * from './surface.js';
export type * from './trust.js';

/**
 * Everything the kernel offers a plugin. A plugin names what it needs in `inject` and finds those
 * services, bound to its own installation, on the context its `apply` receives.
 */
export interface KernelCapabilities {
  authorization: Authorization;
  connections: Connections;
  channels: Channels;
  storage: Storage;
  files: Files;
  resources: Resources;
  tools: Tools;
  systemPrompt: SystemPrompt;
  sessions: Sessions;
  models: Models;
  jobs: Jobs;
  routes: Routes;
  /** Browser modules only. Entries, copy, search sources and settings are declared in keeco.yaml. */
  ui: Slots;
  notifications: Notifications;
  device: Device;
  systemRecords: SystemRecords;
}
export type KernelCapability = keyof KernelCapabilities;

export interface PluginModule<Name extends KernelCapability, Config> {
  readonly name: string;
  readonly inject: readonly Name[];
  apply(
    ctx: Pick<KernelCapabilities, Name> & {
      /** Work to undo when the installation stops. */
      effect(start: () => Dispose, label?: string): unknown;
    },
    config: Config
  ): unknown;
}
/** The module a Loader mounts. A plugin written without this helper sets `kernel: true` itself. */
export function definePlugin<const Name extends KernelCapability, Config = unknown>(
  plugin: PluginModule<Name, Config>
) {
  return {
    name: plugin.name,
    kernel: true as const,
    inject: [...plugin.inject],
    apply: (ctx: never, config: never): unknown => plugin.apply(ctx, config)
  };
}

/** Contract major version of each capability. 0 is a draft that two plugins do not yet use. */
export const kernelCapabilityVersions = {
  authorization: 0,
  connections: 0,
  channels: 0,
  storage: 0,
  files: 0,
  resources: 0,
  tools: 0,
  systemPrompt: 0,
  sessions: 0,
  models: 0,
  jobs: 0,
  routes: 0,
  ui: 0,
  notifications: 0,
  device: 0,
  systemRecords: 0
} as const satisfies Readonly<Record<KernelCapability, number>>;
