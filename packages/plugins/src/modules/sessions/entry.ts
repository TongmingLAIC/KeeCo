import { createHostResourcePlugin, hostedPlugin } from '@keeco/plugin-metadata/host';
import { scriptSession } from './script-capability.js';

export function createSessionsResourcePlugin(
  options: Pick<Parameters<typeof createHostResourcePlugin>[0], 'service' | 'probe'>
) {
  return {
    ...createHostResourcePlugin({
      ...options,
      name: 'keeco-sessions',
      provide: 'sessionsPluginHost'
    }),
    session: scriptSession
  };
}
export { createMobilePlugin } from './mobile.js';
export default {
  ...hostedPlugin('@keeco/plugins/sessions', createSessionsResourcePlugin),
  session: scriptSession
};
export * from './index.js';
export * from '@keeco/session';
