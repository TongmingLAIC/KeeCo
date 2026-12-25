import type { z } from 'zod';
import type { ReadResultPolicy, SystemRecordAction } from '@keeco/contracts';
import type { HostRoute } from '@keeco/contracts/host-route';
import type { ToolOutputDefinition } from '@keeco/harness/runtime/tools';
import { KernelRefusal, type KernelInstallation } from '@keeco/harness/kernel';
import type { SqliteDriverPort } from '@keeco/storage/driver';
import type { PluginRegistration } from './composition/mount.js';
import { pluginOf } from './kernel-admission.js';

/** What a release states about a tool, in place of a manifest entry. */
export interface ShippedTool {
  /** Also the permission the tool acts under. */
  readonly id: string;
  readonly description: string;
  readonly schema: z.ZodObject;
  readonly outputSchema: z.ZodObject;
  readonly sideEffect: 'none' | 'idempotent' | 'external-unknown';
  readonly parallelRead?: boolean;
  /** Listed only where the operating system offers this action. */
  readonly needs?: SystemRecordAction;
  readonly readResult?: ReadResultPolicy;
  readonly verify?: Readonly<Record<string, string>>;
  readonly settles?: (input: unknown, output: unknown) => boolean;
  readonly presentationMeta?: NonNullable<ToolOutputDefinition['presentationMeta']>;
  readonly display?: {
    readonly provider: string;
    readonly operation: string;
    readonly summary?: string;
  };
}

/**
 * What a release states about a plugin that ships with it. The kernel answers for its tools and
 * routes from the start and mounts the plugin when one of them is first used.
 */
export interface ShippedPlugin {
  readonly packageKey: string;
  /** Its own tables. A server creates them in migrations/, a device in `migrate`. */
  readonly tables?: readonly string[];
  migrate?(database: SqliteDriverPort): Promise<void>;
  /** The prefix of the notifications it sent before the kernel named them after the plugin. */
  readonly notificationKeys?: string;
  readonly tools?: readonly ShippedTool[];
  /** The plugin itself, when it needs nothing from the host but its capabilities. */
  readonly module?: Omit<PluginRegistration, 'name'>;
  readonly routes?: readonly Omit<HostRoute<never>, 'handler'>[];
}

/** The kernel plugins mounted on one host, and what its release states about them. */
export class Installations {
  private readonly mounted = new Map<string, KernelInstallation>();
  /** Installs and starts a shipped plugin, or refuses. */
  prepare: ((plugin: string) => Promise<void>) | undefined;
  constructor(readonly shipped: readonly ShippedPlugin[]) {}

  release(plugin: string): ShippedPlugin | undefined {
    return this.shipped.find(({ packageKey }) => packageKey === plugin);
  }

  async enter(plugin: string): Promise<KernelInstallation> {
    if (!this.mounted.has(plugin)) await this.prepare?.(plugin);
    const installation = this.mounted.get(plugin);
    if (!installation) throw new KernelRefusal('unavailable', 'The plugin is not running.');
    return installation;
  }

  track(installation: KernelInstallation): void {
    const plugin = pluginOf(installation);
    if (this.mounted.get(plugin) === installation) return;
    installation.entry.effect(() => {
      this.mounted.set(plugin, installation);
      return () => {
        if (this.mounted.get(plugin) === installation) this.mounted.delete(plugin);
      };
    }, 'kernel installation');
  }
}
