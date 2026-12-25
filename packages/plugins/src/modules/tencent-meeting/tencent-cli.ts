import { z } from 'zod';
import { meetingJoinUrl, type SystemCalendarEvent } from '@keeco/contracts';
export type { CalendarCliDriver as TencentCliDriver } from './calendar-cli-driver.js';

export const TENCENT_CLI_CALENDAR = 'tencent-cli-meetings';
export const TENCENT_CLI_COMMAND = 'tencent-meeting';
export const TENCENT_CLI_VERSION = '1.0.19';
export const tencentCliFailure = (message: string) =>
  Object.assign(new Error(message), { statusCode: 409, calendarCliPublicMessage: message });
export function tencentAuthorizationUrl(value: string) {
  const url = new URL(value);
  if (
    url.origin !== 'https://meeting.tencent.com' ||
    url.pathname !== '/marketplace/tencentmeeting-cli-auth.html' ||
    url.username ||
    url.password ||
    url.searchParams.getAll('code').length !== 1 ||
    !/^[A-Za-z0-9_-]{6,128}$/.test(url.searchParams.get('code') ?? '') ||
    [...url.searchParams.keys()].some((key) => key !== 'code') ||
    url.hash
  )
    throw tencentCliFailure('腾讯会议返回了无效授权地址。');
  return url.toString();
}

const listSchema = z.object({
  data: z.object({
    meeting_info_list: z
      .array(
        z.object({
          meeting_id: z.string().min(1).max(200),
          sub_meeting_id: z.string().max(200).optional(),
          current_sub_meeting_id: z.string().max(200).optional(),
          has_more_sub_meeting: z.number().optional(),
          sub_meetings: z
            .array(
              z.object({
                sub_meeting_id: z.string().min(1).max(200),
                start_time: z.iso.datetime({ offset: true }),
                end_time: z.iso.datetime({ offset: true }),
                status: z.number()
              })
            )
            .max(5000)
            .optional(),
          subject: z.string().min(1).max(500),
          start_time: z.iso.datetime({ offset: true }),
          end_time: z.iso.datetime({ offset: true }),
          join_url: z.string().optional(),
          meeting_code: z
            .string()
            .regex(/^\d{9,12}$/)
            .optional(),
          status: z.string()
        })
      )
      .max(5000),
    next_page_token: z.string().max(4096).optional(),
    has_more: z.boolean().optional()
  })
});

export function parseTencentMeetings(raw: string, observedAt: string) {
  const { data } = listSchema.parse(JSON.parse(raw));
  const events: SystemCalendarEvent[] = data.meeting_info_list.flatMap((item) => {
    if (item.has_more_sub_meeting)
      throw tencentCliFailure('腾讯会议周期实例未返回完整，请稍后重试。');
    const instances = item.sub_meetings?.length
      ? item.sub_meetings.filter((value) => value.status === 0 || value.status === 1)
      : [item];
    return instances.map((instance) => {
      const startsAt = new Date(instance.start_time).toISOString(),
        endsAt = new Date(instance.end_time).toISOString();
      if (endsAt <= startsAt) throw tencentCliFailure('腾讯会议返回了无效时间。');
      const url = item.join_url ? meetingJoinUrl(item.join_url) : null;
      return {
        externalId: JSON.stringify([
          item.meeting_id,
          instance.sub_meeting_id ?? item.current_sub_meeting_id ?? null
        ]),
        title: item.subject,
        startsAt,
        endsAt,
        text: url && new URL(url).hostname === 'meeting.tencent.com' ? url : '',
        ...(item.meeting_code ? { meetingCode: item.meeting_code } : {}),
        status: 'scheduled' as const,
        revisionAt: observedAt,
        allDay: false
      };
    });
  });
  return { events, next: data.next_page_token ?? '', hasMore: data.has_more === true };
}
