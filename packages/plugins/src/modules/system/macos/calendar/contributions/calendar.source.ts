import type { CalendarSource } from '../../../../../composition/slots/calendar.source.js';
import {
  calendarPackage,
  calendarProjection,
  createCalendarResourcePlugin
} from '../capabilities/calendar.services.js';
import { createSystemCalendarSource } from '../calendar-source.js';

const adapter: CalendarSource = {
  registration: (service) => ({
    name: calendarPackage,
    projection: calendarProjection,
    plugin: createCalendarResourcePlugin({ service })
  }),
  async invoke(host, request, revalidate) {
    const source = createSystemCalendarSource({ host, revalidate });
    switch (request.action) {
      case 'status':
        return { permission: await source.status() };
      case 'authorize':
        return { permission: await source.requestAccess() };
      case 'list':
        return { permission: 'granted', calendars: await source.list() };
      case 'read':
        if (request.cursor) throw Object.assign(new Error('plugin_invalid'), { statusCode: 400 });
        return { permission: 'granted', events: await source.read(request) };
    }
  }
};
export default { order: 0, value: adapter };
