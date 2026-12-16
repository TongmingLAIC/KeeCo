import type {
  DeviceDiscoveryScan,
  DeviceDiscoveryResult,
  HostNetworkAddress
} from '@keeco/contracts';

/** OS facilities consumed by the portable peer owner. */
export interface HostNetworkPort {
  addresses(): HostNetworkAddress[];
  isPersonalHotspot?(address: HostNetworkAddress): boolean;
}

export interface DeviceDiscoveryDriver {
  scan(address: HostNetworkAddress, signal: AbortSignal): Promise<DeviceDiscoveryResult>;
}

export interface DeviceDiscoveryPort {
  scan(input: DeviceDiscoveryScan, signal?: AbortSignal): Promise<DeviceDiscoveryResult>;
}
