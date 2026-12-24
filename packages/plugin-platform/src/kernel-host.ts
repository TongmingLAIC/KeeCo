import type { OwnerScopeRef, Principal } from '@keeco/contracts';
import {
  KernelRefusal,
  type CallSource,
  type HostCapability,
  type KernelInstallation,
  type KernelPort,
  type KernelPorts
} from '@keeco/harness/kernel';
import type { Call, Notifications } from '@keeco/kernel-api';
import type { SqliteDriverPort } from '@keeco/storage/driver';
import { OpenTransactions, pluginOf } from './kernel-admission.js';
import { KernelJobs, type KernelJobsTarget } from './kernel-jobs.js';
import { KernelRoutes } from './kernel-routes.js';
import { KernelStorage, type KernelStorageTarget } from './kernel-storage.js';
import { KernelTools } from './kernel-tools.js';

export { KernelJobs, KernelRoutes, KernelStorage, KernelTools };
export type { AdmissionRequest, KernelAdmission, KernelOwner } from './kernel-admission.js';
export { kernelPluginJobsTable, type KernelJobsTarget } from './kernel-jobs.js';
export {
  kernelPluginRecordsTable,
  type KernelStorageTarget,
  type KernelVault
} from './kernel-storage.js';
export type { KernelRouteTarget, ServedRoute } from './kernel-routes.js';
export type { KernelTool, KernelToolTarget } from './kernel-tools.js';

/** Where a host delivers a notification. The owner comes from the Call, never from the plugin. */
export interface KernelNotificationTarget {
  create(
    notification: OwnerScopeRef & {
      sourceKey: string;
      title: string;
      body: string;
      level: string;
      actionLabel: string;
      actionRoute: string;
    }
  ): Promise<unknown>;
}

const notificationOwner = (principal: Principal): OwnerScopeRef => {
  if (principal.kind === 'device' || principal.kind === 'service')
    throw new KernelRefusal('denied', 'A notification needs a person to receive it.');
  return principal.scope;
};

class KernelNotifications implements KernelPort<'notifications'> {
  private target: KernelNotificationTarget | undefined;
  constructor(
    private readonly transactions: OpenTransactions,
    private readonly prefix: (installation: KernelInstallation) => string
  ) {}
  connect(target: KernelNotificationTarget): void {
    if (this.target) throw new Error('kernel notifications are already connected');
    this.target = target;
  }
  open(installation: KernelInstallation): Notifications {
    const prefix = this.prefix(installation);
    return {
      send: async (call, { key, title, body, level = 'info', open }) => {
        if (!this.target)
          throw new KernelRefusal('unavailable', 'Notifications have no store here.');
        if (this.transactions.of(call))
          throw new TypeError('Send a notification after the transaction it reports on.');
        if (open && !/^\/(?!\/)/.test(open.route))
          throw new TypeError('A notification opens a page of this application.');
        const { tenantId, userId } = notificationOwner(call.principal);
        await this.target.create({
          tenantId,
          userId,
          sourceKey: `${prefix}:${key}`,
          title,
          body,
          level,
          actionLabel: open?.label ?? '',
          actionRoute: open?.route ?? ''
        });
      }
    };
  }
}

/** What a release states about a plugin that ships with it. */
export interface ShippedPlugin {
  readonly packageKey: string;
  /** Its own tables. A server creates them in migrations/, a device in `migrate`. */
  readonly tables: readonly string[];
  migrate(database: SqliteDriverPort): Promise<void>;
  /** The prefix of the notifications it sent before the kernel named them after the plugin. */
  readonly notificationKeys?: string;
}

/** One per host process. Its stores and registries connect as the host assembles them. */
export class KernelHost {
  private readonly transactions = new OpenTransactions();
  private readonly installed = new Map<string, KernelInstallation>();
  private data: (KernelStorageTarget & KernelJobsTarget) | undefined;
  readonly tools = new KernelTools();
  readonly routes = new KernelRoutes(() => this.data?.admission);
  readonly storage = new KernelStorage(
    this.transactions,
    (plugin) => this.release(plugin)?.tables ?? []
  );
  readonly jobs = new KernelJobs(this.transactions);
  readonly notifications = new KernelNotifications(
    this.transactions,
    (installation) =>
      this.release(pluginOf(installation))?.notificationKeys ??
      installation.entry.fiber.entry!.options.id
  );
  readonly ports: KernelPorts;
  constructor(
    offers: readonly (HostCapability & keyof KernelHost)[],
    readonly shipped: readonly ShippedPlugin[] = []
  ) {
    this.ports = Object.fromEntries(
      offers.map((name) => {
        const port = this[name];
        const open = (installation: KernelInstallation) => {
          this.track(installation);
          return port.open(installation);
        };
        return [name, Object.assign(Object.create(port), { open })];
      })
    );
  }

  /** Connects what this host keeps for its plugins, under one admission. */
  connect(data: KernelStorageTarget & KernelJobsTarget): void {
    this.storage.connect(data);
    this.jobs.connect(data);
    this.data = data;
  }

  /** Enters a plugin from host code that still serves some of its operations. */
  async run<T>(plugin: string, source: CallSource, work: (call: Call) => Promise<T>): Promise<T> {
    if (!this.installed.has(plugin)) await this.data?.admission.prepare?.(plugin);
    const installation = this.installed.get(plugin);
    if (!installation) throw new KernelRefusal('unavailable', 'The plugin is not running.');
    return installation.calls.run(source, work);
  }

  private release(plugin: string): ShippedPlugin | undefined {
    return this.shipped.find(({ packageKey }) => packageKey === plugin);
  }

  private track(installation: KernelInstallation): void {
    const plugin = pluginOf(installation);
    if (this.installed.get(plugin) === installation) return;
    installation.entry.effect(() => {
      this.installed.set(plugin, installation);
      return () => {
        if (this.installed.get(plugin) === installation) this.installed.delete(plugin);
      };
    }, 'kernel installation');
  }
}
