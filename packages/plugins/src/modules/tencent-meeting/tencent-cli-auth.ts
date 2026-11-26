import { createCalendarCliAuth, type CalendarCliAuthOptions } from './calendar-cli-auth.js';
import { TENCENT_CLI_CALENDAR } from './tencent-cli-driver.js';
export type TencentCliAuthOptions = CalendarCliAuthOptions;
export function createTencentCliAuth(options: TencentCliAuthOptions) {
  return createCalendarCliAuth(options, {
    connectorId: 'tencent-meeting-cli',
    label: '腾讯会议',
    key: 'meeting-agenda-tencent-cli',
    calendarId: TENCENT_CLI_CALENDAR
  });
}
export type TencentCliAuth = ReturnType<typeof createTencentCliAuth>;
