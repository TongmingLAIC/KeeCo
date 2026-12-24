import type { Plugin } from '@keeco/cordis';
import type { PeerAdvertisementPort } from '@keeco/connections';
import type { DeviceTrustStore, PeerTrustStore } from '@keeco/identity';
import type { DeviceAuthorizationFlowDeps } from '@keeco/identity/portable';

export interface ConnectionLink {
  authorization?(options: DeviceAuthorizationFlowDeps): Plugin.Object;
  peer?(trust: PeerTrustStore, publisher?: PeerAdvertisementPort): Plugin.Object;
  device?(
    trust: DeviceTrustStore,
    accountId: (token: string) => Promise<string | null>
  ): Plugin.Object;
}
