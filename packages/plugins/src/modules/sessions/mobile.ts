import { mobileHostPlugin, type MobilePluginFacilities } from '@keeco/plugin-metadata/host';
import { scriptSession } from './script-capability.js';

export function createMobilePlugin(host: MobilePluginFacilities) {
  return { ...mobileHostPlugin('keeco-sessions')(host), session: scriptSession };
}
