import type { Plugin } from '@keeco/cordis';
import { calendarPackage, calendarProjection } from '../identity';

export { calendarProjection };

export function createCalendarUIPlugin(): Plugin.Object {
  return {
    name: 'keeco-system-calendar-ui',
    inject: ['uiSurfaces'],
    apply(ctx) {
      ctx.uiSurfaces.register(ctx, {
        id: 'system-calendar.launch',
        slot: 'plugin.launch',
        pluginKey: calendarProjection.key,
        version: calendarProjection.version,
        contractVersion: 1,
        matches: ({ pluginPackage, installationId }) =>
          pluginPackage === calendarPackage && !!installationId,
        load: async () => (await import('./SystemCalendar')).default
      });
    }
  };
}
