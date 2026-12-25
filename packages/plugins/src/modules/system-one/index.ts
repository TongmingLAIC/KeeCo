import type { RuntimePluginControls } from '@keeco/plugin-platform/composition/portable';
import type { PluginRegistration } from '../../composition/mount.js';
import { systemOneProjection } from './public.js';

export { systemOneProjection };

export function systemOneRegistration(
  harness: { setSystemOneEnabled(enabled: boolean): Promise<void> },
  controls: RuntimePluginControls | null
): PluginRegistration {
  const registration: PluginRegistration = {
    name: '@keeco/plugins/system-one',
    projection: systemOneProjection,
    plugin: {
      name: 'keeco-system-one',
      async apply(ctx) {
        await harness.setSystemOneEnabled(true);
        ctx.effect(() => () => harness.setSystemOneEnabled(false));
      }
    }
  };
  return controls
    ? controls.registration(systemOneProjection.key, registration, {
        disable: () => harness.setSystemOneEnabled(false)
      })
    : registration;
}
