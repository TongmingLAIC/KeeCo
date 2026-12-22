import { createHostResourcePlugin, hostedPlugin } from '@keeco/plugin-metadata/host';
import { calendarPackage, calendarProjection } from './identity.js';

export { calendarPackage, calendarProjection };

export function createCalendarResourcePlugin(
  options: Pick<Parameters<typeof createHostResourcePlugin>[0], 'service' | 'probe'>
) {
  return createHostResourcePlugin({
    ...options,
    name: 'keeco-system-calendar',
    provide: calendarProjection.uiService
  });
}
export default hostedPlugin(calendarPackage, createCalendarResourcePlugin);
