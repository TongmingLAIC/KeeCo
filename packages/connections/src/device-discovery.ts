import { Service, type Context, type Plugin } from '@keeco/cordis';
import {
  DeviceDiscoveryScanSchema,
  type DeviceDiscoveryScan,
  type DeviceDiscoveryResult
} from '@keeco/contracts';
import type {
  DeviceDiscoveryDriver,
  DeviceDiscoveryPort,
  HostNetworkPort
} from './network-facilities.js';
export type { DeviceDiscoveryDriver } from './network-facilities.js';

export class DeviceDiscoveryError extends Error {
  constructor(
    readonly code:
      | 'discovery_invalid_request'
      | 'discovery_interface_unavailable'
      | 'discovery_busy'
      | 'discovery_closed'
      | 'discovery_cancelled'
      | 'discovery_network_failed'
      | 'discovery_limit_exceeded'
  ) {
    super(code);
  }
}

/** No durable records: the identity owner must verify each selected candidate later. */
export class DeviceDiscoveryService implements DeviceDiscoveryPort {
  private closed = false;
  private active: { controller: AbortController; done: Promise<DeviceDiscoveryResult> } | undefined;

  constructor(
    private readonly network: HostNetworkPort,
    private readonly driver: DeviceDiscoveryDriver
  ) {}

  addresses() {
    if (this.closed) throw new DeviceDiscoveryError('discovery_closed');
    return this.network.addresses();
  }

  async scan(input: DeviceDiscoveryScan, signal?: AbortSignal): Promise<DeviceDiscoveryResult> {
    if (this.closed) throw new DeviceDiscoveryError('discovery_closed');
    if (this.active) throw new DeviceDiscoveryError('discovery_busy');
    const parsed = DeviceDiscoveryScanSchema.safeParse(input);
    if (!parsed.success) throw new DeviceDiscoveryError('discovery_invalid_request');
    const selected = this.addresses().find(
      (item) =>
        item.interfaceName === parsed.data.interfaceName &&
        item.address === parsed.data.address &&
        item.discoveryAvailable &&
        !item.internal &&
        item.family === 'IPv4' &&
        item.cidr
    );
    if (!selected) throw new DeviceDiscoveryError('discovery_interface_unavailable');
    if (signal?.aborted) throw new DeviceDiscoveryError('discovery_cancelled');
    const controller = new AbortController();
    const cancel = () => controller.abort(new DeviceDiscoveryError('discovery_cancelled'));
    signal?.addEventListener('abort', cancel, { once: true });
    const checkInterface = () => {
      try {
        if (
          !this.addresses().some(
            (item) =>
              item.interfaceName === selected.interfaceName &&
              item.address === selected.address &&
              item.cidr === selected.cidr &&
              item.discoveryAvailable
          )
        ) {
          controller.abort(new DeviceDiscoveryError('discovery_interface_unavailable'));
        }
      } catch {
        controller.abort(new DeviceDiscoveryError('discovery_interface_unavailable'));
      }
    };
    const timer = setInterval(checkInterface, 250);
    const done = Promise.resolve().then(() => this.driver.scan(selected, controller.signal));
    this.active = { controller, done };
    try {
      const result = await done;
      checkInterface();
      if (controller.signal.aborted) throw controller.signal.reason;
      return result;
    } finally {
      clearInterval(timer);
      signal?.removeEventListener('abort', cancel);
      this.active = undefined;
    }
  }

  async close(): Promise<void> {
    this.closed = true;
    const active = this.active;
    active?.controller.abort(new DeviceDiscoveryError('discovery_closed'));
    await active?.done.catch(() => undefined);
  }
}

declare module '@keeco/cordis' {
  interface Context {
    deviceDiscovery: DeviceDiscoveryHost;
  }
}

export class DeviceDiscoveryHost extends Service {
  readonly service: DeviceDiscoveryService;
  constructor(ctx: Context, driver: DeviceDiscoveryDriver) {
    super(ctx, 'deviceDiscovery');
    this.service = new DeviceDiscoveryService(ctx.hostNetwork, driver);
    ctx.effect(() => () => this.service.close());
  }
  addresses() {
    return this.service.addresses();
  }
  scan(input: DeviceDiscoveryScan, signal?: AbortSignal) {
    return this.service.scan(input, signal);
  }
}

export function createDeviceDiscoveryPlugin(driver: DeviceDiscoveryDriver): Plugin.Object {
  return {
    name: 'keeco-device-discovery',
    inject: ['hostNetwork'],
    apply(ctx) {
      new DeviceDiscoveryHost(ctx, driver);
    }
  };
}
