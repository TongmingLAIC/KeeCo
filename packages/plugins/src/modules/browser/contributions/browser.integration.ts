import type { BrowserIntegration } from '../../../composition/slots/browser.integration.js';
import { BROWSER_TOOL_WHITELIST, createBrowserUseToolAccess } from '../tools.js';
import { defineBrowserUsePlugin } from '../plugin.js';
import { browserRegistration } from '../capabilities/browser.registration.js';
import { browserModelSchema, browserNativeToolSpecs } from '../capabilities/browser.native.js';
import {
  PLAYWRIGHT_PROVIDER_ID,
  PlaywrightProvider,
  pinnedPlaywrightVersion
} from '@keeco/browser-use-playwright';
const value: BrowserIntegration = {
  tools: BROWSER_TOOL_WHITELIST,
  nativeTools: browserNativeToolSpecs,
  bind: createBrowserUseToolAccess,

  modelSchema: browserModelSchema,
  providerId: PLAYWRIGHT_PROVIDER_ID,
  version: pinnedPlaywrightVersion,
  driver: (options) => new PlaywrightProvider(options),
  async create(options, registry) {
    const plugin = await defineBrowserUsePlugin(options, registry);
    return Object.assign(plugin, { registration: () => browserRegistration(plugin) });
  }
};
export default { order: 0, value };
