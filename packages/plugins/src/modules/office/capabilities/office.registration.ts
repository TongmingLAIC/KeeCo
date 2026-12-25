import type { PluginRegistration } from '../../../composition/mount.js';
import { createOfficePlugin } from '@keeco/plugins/documents';
import type { RuntimePluginControls } from '@keeco/plugin-platform/composition/portable';
import {
  createDocumentOfficePlugin,
  officeManagement,
  officeProjection,
  type OfficePluginOptions
} from '../plugin.js';

export function officeRegistration(options: OfficePluginOptions): PluginRegistration {
  return {
    name: '@keeco/plugins/documents',
    plugin: createOfficePlugin(options),
    projection: officeProjection
  };
}

export function officeDocumentRegistration(
  options: Omit<OfficePluginOptions, 'store'>,
  controls: RuntimePluginControls | null
): PluginRegistration {
  const registration = {
    name: '@keeco/plugins/documents',
    plugin: createDocumentOfficePlugin(options),
    projection: controls ? { ...officeProjection, management: officeManagement } : officeProjection
  };
  return controls ? controls.registration(officeProjection.key, registration) : registration;
}

export function localOfficeRegistration(
  options: Omit<OfficePluginOptions, 'store'>
): PluginRegistration {
  return { ...officeDocumentRegistration(options, null), id: 'keeco-office' };
}
