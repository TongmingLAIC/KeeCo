import { KernelConnections } from './kernel-connections.js';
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
import { OpenTransactions, pluginOf } from './kernel-admission.js';
import { KernelJobs, type KernelJobsTarget } from './kernel-jobs.js';
import { KernelRoutes } from './kernel-routes.js';
import { Installations, type ShippedPlugin } from './kernel-shipped.js';
import { KernelStorage, type KernelStorageTarget } from './kernel-storage.js';
import { KernelSystemRecords } from './kernel-system-records.js';
import { KernelTools } from './kernel-tools.js';

export { KernelJobs, KernelRoutes, KernelStorage, KernelSystemRecords, KernelTools };
export type { AdmissionRequest, KernelAdmission, KernelOwner } from './kernel-admission.js';
export { kernelPluginJobsTable, type KernelJobsTarget } from './kernel-jobs.js';
export {
  kernelPluginRecordsTable,
  type KernelStorageTarget,
  type KernelVault
} from './kernel-storage.js';
export type { KernelRouteTarget, ServedRoute } from './kernel-routes.js';
export type { ShippedPlugin, ShippedTool } from './kernel-shipped.js';
export type { KernelSystemRecordsTarget } from './kernel-system-records.js';
export type { KernelTool, KernelToolDispatch, KernelToolTarget } from './kernel-tools.js';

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

/** One per host process. Its stores and registries connect as the host assembles them. */
export class KernelHost {
  private readonly transactions = new OpenTransactions();
  private readonly installations: Installations;
  private data: (KernelStorageTarget & KernelJobsTarget) | undefined;
  readonly tools: KernelTools;
  readonly connections: KernelConnections;
  readonly routes: KernelRoutes;
  readonly storage: KernelStorage;
  readonly jobs: KernelJobs;
  readonly notifications: KernelNotifications;
  readonly systemRecords = new KernelSystemRecords();
  readonly ports: KernelPorts;
  constructor(
    offers: readonly (HostCapability & keyof KernelHost)[],
    readonly shipped: readonly ShippedPlugin[] = []
  ) {
    const installations = (this.installations = new Installations(shipped));
    this.tools = new KernelTools(
      installations,
      ({ needs }) => !needs || this.systemRecords.offers(needs)
    );
    this.connections = new KernelConnections(this.transactions, () => this.data?.admission);
    this.routes = new KernelRoutes(installations, () => this.data?.admission);
    this.storage = new KernelStorage(
      this.transactions,
      (plugin) => installations.release(plugin)?.tables ?? []
    );
    this.jobs = new KernelJobs(this.transactions);
    this.notifications = new KernelNotifications(
      this.transactions,
      (installation) =>
        installations.release(pluginOf(installation))?.notificationKeys ??
        installation.entry.fiber.entry!.options.id
    );
    this.ports = Object.fromEntries(
      offers.map((name) => {
        const port = this[name];
        const open = (installation: KernelInstallation) => {
          installations.track(installation);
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
    this.installations.prepare = (plugin) => data.admission.prepare?.(plugin) ?? Promise.resolve();
    this.data = data;
  }

  /** False for a plugin whose every tool needs a system record this device does not offer. */
  serves(plugin: string): boolean {
    const tools = this.installations.release(plugin)?.tools ?? [];
    return !tools.length || tools.some((tool) => this.tools.offered(tool));
  }

  /** Enters a plugin from host code that serves other plugins with its operations. */
  async run<T>(plugin: string, source: CallSource, work: (call: Call) => Promise<T>): Promise<T> {
    return (await this.installations.enter(plugin)).calls.run(source, work);
  }
}
