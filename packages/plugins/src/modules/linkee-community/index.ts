import type { Plugin } from '@keeco/cordis';
import type { CredentialStore } from '@keeco/credentials';
import { LinkeeCommunity, type CommunityOptions } from '../../libraries/community/client.js';
export * from '../../libraries/community/client.js';
export const communityPackage = '@keeco/plugins/linkee-community';
export function createLinkeeCommunityPlugin(
  source: CommunityOptions,
  vault: CredentialStore | null
): Plugin.Object {
  return {
    name: 'keeco-linkee-community',
    provide: ['linkeeCommunity'],
    apply(ctx) {
      const controller = new AbortController();
      const community = new LinkeeCommunity(source, vault, controller.signal);
      ctx.provide('linkeeCommunity', community);
      ctx.effect(() => () => {
        controller.abort();
        return community.close();
      });
    }
  };
}
