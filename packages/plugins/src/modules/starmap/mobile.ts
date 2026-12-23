import { mobileHostPlugin, type MobilePluginFacilities } from '@keeco/plugin-metadata/host';
import { createStarmapPlugin } from './entry.js';

export function createMobilePlugin(host: MobilePluginFacilities) {
  return createStarmapPlugin({ device: mobileHostPlugin('keeco-starmap')(host) });
}
