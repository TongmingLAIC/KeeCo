import type { AppStoreOwner } from '@keeco/contracts';
import type {
  InstallationProvider,
  InstallationScope
} from '@keeco/plugin-platform/composition/portable';

// eslint-disable-next-line @typescript-eslint/no-empty-object-type -- Each provider declares the services it owns.
export interface ResourceExtensions {}

export interface PublicationSource {
  revalidate(
    owner: AppStoreOwner,
    graph: readonly { itemId: string; versionId: string }[]
  ): Promise<void>;
  dispose?(): void;
}

export interface ResourceProvider {
  services: object;
  installation?: InstallationProvider;
  publication?: {
    identity: string;
    readonly source: PublicationSource | undefined;
    isRevoked?(itemId: string, versionId: string): Promise<boolean>;
  };
}

export type ResourceFactory = (
  scope: InstallationScope,
  lookup: (identity: string) => PublicationSource | undefined
) => ResourceProvider;
