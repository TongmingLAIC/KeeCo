import type { Context, Plugin } from '@keeco/cordis';
import type { HostFacts } from '@keeco/contracts';
import type { RepositoryHostingOptions } from '@keeco/repository-hosting';
import type { ConnectionsOptions, EgressAuditEntry } from '@keeco/connections';
import type { StorageEngine } from '@keeco/storage';

export type WorkerConnectionProvider = (host: {
  scope: Pick<Context, 'authorization' | 'connections' | 'egress'>;
  host: HostFacts;
  engine: StorageEngine;
  audit(entry: EgressAuditEntry): Promise<unknown>;
  resolveAccountId: NonNullable<ConnectionsOptions['resolveAccountId']>;
  repository(id: string): RepositoryHostingOptions;
  mount(registration: { name: string; plugin: Plugin.Object }): Promise<void>;
}) => Promise<void>;
