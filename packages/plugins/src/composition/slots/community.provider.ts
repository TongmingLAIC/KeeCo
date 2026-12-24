import type { PluginRegistration } from '../mount.js';
import type { CredentialStore } from '@keeco/credentials';
import type { CommunityOptions, LinkeeCommunity } from '../../libraries/community/client.js';

declare module '@keeco/cordis' {
  interface Context {
    linkeeCommunity: LinkeeCommunity;
  }
}

export interface CommunityProvider {
  packageKey: string;
  register(
    options: CommunityOptions | undefined,
    vault: CredentialStore | null
  ): PluginRegistration;
}
