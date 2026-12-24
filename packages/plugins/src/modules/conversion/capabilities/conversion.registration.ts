import type { PluginRegistration } from '../../../composition/mount.js';
import {
  conversionConfigSchema,
  createConversionPlugin,
  type ConversionServiceDeps
} from '@keeco/conversion';

export function conversionRegistration(deps: ConversionServiceDeps): PluginRegistration {
  return {
    name: '@keeco/conversion',
    plugin: createConversionPlugin(deps),
    config: conversionConfigSchema.parse({})
  };
}
