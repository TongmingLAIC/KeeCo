import type {
  ConnectionsOptions,
  ConnectionCoreStore,
  ConnectionInvocationOptions,
  HostNetworkPort,
  HttpRemoteIndexOptions
} from '@keeco/connections';
import type { HostFacts } from '@keeco/contracts';
import type { Context } from '@keeco/cordis';
import type { SqliteDatabase } from '@keeco/storage';
import type { RuntimePluginControls } from '@keeco/plugin-platform/composition/portable';
import type { Composition } from '../mount.js';

export type LocalConnectionProvider = (host: {
  database: SqliteDatabase;
  context: Context;
  composition: Composition;
  controls: RuntimePluginControls | null;
  platform: 'desktop' | 'mobile';
  peerNetwork?: HostNetworkPort | undefined;
  hasCredentials: boolean;
  confidentialAppStorage: boolean;
  remote: Pick<HttpRemoteIndexOptions, 'targetFor' | 'linkIdsFor'>;
  capture: NonNullable<ConnectionInvocationOptions['captureProviderUse']>;
  legacyOwner: NonNullable<ConnectionsOptions['legacyOwner']>;
  resolveOwnerId: NonNullable<ConnectionsOptions['resolveOwnerId']>;
  enabled(name: string): boolean;
}) => Promise<{ core: ConnectionCoreStore; facts: HostFacts; mountTools(): Promise<void> } | null>;
