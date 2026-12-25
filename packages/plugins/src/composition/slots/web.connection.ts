import type {
  ConnectionCoreStore,
  ConnectionInvocationOptions,
  ConnectionOperations,
  ConnectionsOptions,
  ConnectorRegistry
} from '@keeco/connections';
import type { HostFacts, Principal, OwnerScopeRef } from '@keeco/contracts';
import type { Context } from '@keeco/cordis';
import type { StorageEngine } from '@keeco/storage';
import type { RuntimePluginControls } from '@keeco/plugin-platform/composition/portable';
import type { PluginRegistration } from '../mount.js';

export interface WebConnectionHost {
  context: Context;
  controls: RuntimePluginControls | null;
  storage: StorageEngine;
  audit: StorageEngine;
  enabled(name: string): boolean;
  mount(registration: PluginRegistration): Promise<void>;
  resolveAccountId: NonNullable<ConnectionsOptions['resolveAccountId']>;
  ownerScopeOf(principal: Principal & { kind: 'device' }): Promise<OwnerScopeRef | null>;
  capture: NonNullable<ConnectionInvocationOptions['captureProviderUse']>;
}

export interface WebConnectionPorts {
  readonly operations: ConnectionOperations;
  /** Advertise only when the provider accepts Cordis connector registrations. */
  readonly connectors?: {
    readonly core: ConnectionCoreStore;
    readonly facts: HostFacts;
    registry(): Pick<ConnectorRegistry, 'connectorsAll' | 'providerOf'> | null;
  };
}

export type WebConnectionProvider = (host: WebConnectionHost) => Promise<WebConnectionPorts | null>;
