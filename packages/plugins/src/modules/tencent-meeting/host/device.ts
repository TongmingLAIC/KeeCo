import type { Plugin } from '@keeco/cordis';
import { createTencentMeetingConnectionPlugin, type TencentCliDriver } from '../index.js';
import { TENCENT_CLI_COMMAND } from '../tencent-cli.js';
import { createTencentCliDriver } from './tencent-cli-driver.js';
import { createVaultTencentCliDriver } from './vault-driver.js';

type Options = Parameters<typeof createTencentMeetingConnectionPlugin>[0];

/** Only the trusted desktop registration chooses the profile root and process adapter. */
export function createDesktopTencentMeetingPlugin(
  options: Omit<Options, 'device'> & { root: string; driver?: TencentCliDriver }
): Plugin.Object {
  return {
    name: 'keeco-tencent-meeting-device',
    inject: ['credentials', 'connections', ...(options.driver ? [] : ['hostFacts'])],
    async apply(ctx) {
      const { root, driver, ...provider } = options;
      let device = driver;
      if (!device) {
        const facts = ctx.hostFacts.facts;
        if (facts.profile !== 'desktop') throw new Error('Desktop host required');
        let active = true;
        const processDriver = createTencentCliDriver(root, (fact) => {
          if (!active) return;
          if (fact) facts.clis[TENCENT_CLI_COMMAND] = fact;
          else delete facts.clis[TENCENT_CLI_COMMAND];
        });
        ctx.effect(() => () => {
          active = false;
          delete facts.clis[TENCENT_CLI_COMMAND];
        });
        await processDriver.probe();
        device = createVaultTencentCliDriver(root, {
          store: ctx.credentials,
          actor: provider.actor,
          processDriver
        });
      }
      await ctx.plugin(createTencentMeetingConnectionPlugin({ ...provider, device }));
    }
  };
}
