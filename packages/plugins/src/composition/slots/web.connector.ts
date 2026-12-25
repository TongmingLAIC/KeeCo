import type { Context, Plugin } from '@keeco/cordis';
import type { DeviceTrustStore, OrgSnapshot, OrgSyncSourceProof } from '@keeco/identity';
import type { PluginRegistration } from '../mount.js';
import type { RuntimePluginControls } from '@keeco/plugin-platform/composition/portable';

type DirectoryReader = (tenantId: string, hostname?: string) => Promise<OrgSnapshot>;
export interface DirectorySource {
  externalOrgId: string;
  tenantName: string;
  clientId: string;
  clientSecret: string;
  complete(externalOrgId: string): OrgSyncSourceProof;
  check?: (() => Promise<void>) & { key: string };
}
export interface WebConnectorContribution {
  provider: string;
  account?: {
    packageKey: string;
    label: string;
    aliases?: readonly string[];
    enterpriseConfiguration?: true;
    directory?: {
      read(context: Context): DirectoryReader | undefined;
      create(
        capture: (tenantId: string, hostname?: string) => Promise<DirectorySource>
      ): DirectoryReader;
      platformLoginEnabled?(host: Readonly<Record<string, unknown>>): boolean;
    };
  };
  pairingPackage?(): string | undefined;
  link?(options: {
    standardPluginsAvailable: boolean;
    device?: {
      trust: DeviceTrustStore;
      accountId(token: string): Promise<string | null>;
    };
  }): PluginRegistration | undefined;
  application?(options: {
    connections: boolean;
    controls: RuntimePluginControls | null;
    channel?: Plugin.Object;
    directory?(tenantId: string, hostname?: string): Promise<OrgSnapshot>;
  }): PluginRegistration;
}
