import type { SystemCalendarPort, SystemCalendarRequest } from '@keeco/contracts';
import type { PluginRegistration } from '../mount.js';

export interface CalendarSource {
  registration(port: SystemCalendarPort): PluginRegistration;
  invoke(
    host: SystemCalendarPort,
    request: SystemCalendarRequest,
    revalidate: () => Promise<void>
  ): Promise<unknown>;
}
