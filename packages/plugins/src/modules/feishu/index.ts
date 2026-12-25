import type { HostNetworkResolver } from '@keeco/contracts';
import type { Plugin } from '@keeco/cordis';
import type { OrgSnapshot } from '@keeco/identity';
import { createFeishuConnectionPlugin } from './connection/index.js';
import {
  createFeishuProviderManifestPlugin,
  createFeishuProviderPlugin
} from './provider/index.js';

type DirectoryReader = (tenantId: string, loginHostname?: string) => Promise<OrgSnapshot>;
declare module '@keeco/cordis' {
  interface Context {
    feishuDirectory: DirectoryReader;
  }
}
type FeishuHost =
  | {
      kind: 'desktop';
      resolveSystemProxy?: HostNetworkResolver;
      connection: Parameters<typeof createFeishuConnectionPlugin>[0];
    }
  | { kind: 'web'; connections: boolean; channel?: Plugin.Object; directory?: DirectoryReader };

/** One Loader entry. Its child scopes register features, never credentials or grants. */
export function createFeishuPlugin(host: FeishuHost & { appAuth: Plugin }): Plugin.Object {
  return {
    name: 'keeco-feishu',
    async apply(ctx) {
      if (host.kind === 'desktop' || host.connections) await ctx.plugin(host.appAuth);
      if (host.kind === 'desktop') {
        await ctx.plugin(createFeishuConnectionPlugin(host.connection));
        await ctx.plugin(createFeishuProviderManifestPlugin(host.resolveSystemProxy, 'mounted'));
      } else {
        if (host.connections) await ctx.plugin(createFeishuProviderPlugin());
        if (host.channel) await ctx.plugin(host.channel);
        if (host.directory) ctx.provide('feishuDirectory', host.directory);
      }
    }
  };
}

export { createFeishuDirectoryLoader } from './directory.js';
