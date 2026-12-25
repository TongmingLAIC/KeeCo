import { z, ZodError } from 'zod';
import { systemCalendarEvent } from '@keeco/contracts';
import type { ConnectorDefinition } from '@keeco/connections';
import { ConnectorInvokeError } from '@keeco/connections/portable';

const calendarPageLimit = () =>
  new ConnectorInvokeError(
    'feishu_page_limit',
    '飞书返回的结果超过单次读取上限，请缩小范围或增加过滤条件后重试。'
  );

/** Shared by the native connector and the legacy connection path so both can
 * trigger the read-events window bisection on the same code. */
export const feishuCalendarTooManyInstances = () =>
  new ConnectorInvokeError(
    'feishu_calendar_too_many_instances',
    '该时间范围内日程超过 1000 条，请缩小时间范围后重试。'
  );

const text = { type: 'string' };
const coverage = {
  type: 'object',
  properties: { total: { type: 'integer' }, returned: { type: 'integer' } },
  required: ['total', 'returned']
};
const listResult = (key: string, items: Record<string, unknown>) => ({
  type: 'object',
  properties: { [key]: { type: 'array', items }, coverage },
  required: [key, 'coverage']
});

/** Both credential paths expose the same validated calendar operation contract. */
export const feishuCalendarOperations: ConnectorDefinition['operations'] = [
  {
    id: 'list-calendars',
    title: '读取日历列表',
    description:
      '列出可读取的飞书日历。按 calendars[].title 确认日历，将对应的 id 作为 calendarId 传给 read-events 查询日程。',
    version: '2.0.0',
    effect: 'none',
    requiredScopes: ['calendar:calendar:read'],
    dataClasses: ['personal-read'],
    resourceType: 'feishu.calendar',
    timeoutMs: 60_000,
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    outputSchema: listResult('calendars', {
      type: 'object',
      properties: { id: text, title: text },
      required: ['id', 'title']
    })
  },
  {
    id: 'read-events',
    title: '读取日程',
    description:
      '查看飞书日程和会议安排。使用 list-calendars 返回的日历 id 作为 calendarId，按用户时区传入 ISO 8601 时间 from（含）和 to（不含），每次最多 31 天。全天日程按 calendarDates 显示日期。',
    version: '2.0.0',
    effect: 'none',
    requiredScopes: ['calendar:calendar.event:read'],
    dataClasses: ['personal-read'],
    resourceType: 'feishu.calendar',
    timeoutMs: 30_000,
    inputSchema: {
      type: 'object',
      properties: {
        calendarId: {
          type: 'string',
          minLength: 1,
          maxLength: 1024,
          description: '日历 ID，来自 list-calendars 返回的日历列表。'
        },
        from: {
          type: 'string',
          format: 'date-time',
          description: '起始时间（含），ISO 8601，支持 UTC（Z）或时区偏移（+08:00）。'
        },
        to: {
          type: 'string',
          format: 'date-time',
          description:
            '结束时间（不含），ISO 8601，支持 UTC（Z）或时区偏移（+08:00）；必须晚于 from，且跨度不超过 31 天。'
        },
        eventId: {
          type: 'string',
          minLength: 1,
          maxLength: 1024,
          description: '范围内某场日程的 externalId。填写后，这一场会带上参与者 participants。'
        }
      },
      required: ['calendarId', 'from', 'to'],
      additionalProperties: false
    },
    outputSchema: listResult('events', {
      type: 'object',
      properties: {
        externalId: text,
        title: text,
        startsAt: text,
        endsAt: text,
        allDay: { type: 'boolean' },
        calendarDates: {
          type: 'object',
          properties: { start: text, end: text },
          required: ['start', 'end']
        },
        status: { type: 'string', enum: ['scheduled', 'cancelled'] },
        revisionAt: text,
        timeZone: text,
        location: {
          type: 'object',
          properties: { name: text, address: text },
          required: ['name']
        },
        recurring: { type: 'boolean' },
        participants: { type: 'array', items: text }
      },
      required: ['externalId', 'title', 'startsAt', 'endsAt', 'allDay', 'status', 'revisionAt']
    })
  }
];
const attendeesSchema = z.object({
  event: z.object({
    attendees: z
      .array(
        z.object({
          display_name: z.string().optional(),
          third_party_email: z.string().optional(),
          rsvp_status: z.string().optional()
        })
      )
      .nullish()
  })
});
/** Every page or window was read, or the call was refused. */
const complete = (rows: readonly unknown[]) => ({ total: rows.length, returned: rows.length });

/** Shared calendar protocol; authentication and current authority belong to the caller. */
export async function invokeFeishuCalendar(
  operation: string,
  input: Record<string, unknown>,
  protocol: {
    request(path: string): Promise<Record<string, unknown>>;
    now(): number;
    revalidate?(): Promise<void>;
  }
): Promise<Record<string, unknown>> {
  if (operation === 'read-events') {
    const request = z
      .object({
        calendarId: z.string().min(1).max(1024),
        from: z.iso.datetime({ offset: true }),
        to: z.iso.datetime({ offset: true }),
        eventId: z.string().min(1).max(1024).optional()
      })
      .strict()
      .refine(
        (item) =>
          Date.parse(item.to) > Date.parse(item.from) &&
          Date.parse(item.to) - Date.parse(item.from) <= 31 * 86400000,
        { message: 'to 必须晚于 from，且查询跨度不超过 31 天。' }
      )
      .parse(input);
    // instance_view returns every instance in the window at once and refuses
    // windows holding more than 1000 (code 193104). Bisect at the midpoint
    // until each half fits; events spanning the midpoint appear in both
    // halves and are dropped on merge.
    const fetchWindow = async (
      from: number,
      to: number,
      depth: number
    ): Promise<z.infer<typeof systemCalendarEvent>[]> => {
      await protocol.revalidate?.();
      let raw: Record<string, unknown>;
      try {
        raw = await protocol.request(
          `calendar/v4/calendars/${encodeURIComponent(request.calendarId)}/events/instance_view?${new URLSearchParams(
            {
              start_time: String(from),
              end_time: String(to)
            }
          )}`
        );
      } catch (error) {
        if (
          error instanceof ConnectorInvokeError &&
          error.code === 'feishu_calendar_too_many_instances' &&
          depth < 10 &&
          to - from > 2 * 3600
        ) {
          const mid = from + Math.floor((to - from) / 2);
          return [
            ...(await fetchWindow(from, mid, depth + 1)),
            ...(await fetchWindow(mid, to, depth + 1))
          ];
        }
        throw error;
      }
      await protocol.revalidate?.();
      try {
        return parseFeishuCalendarEvents(raw, protocol.now());
      } catch (error) {
        if (error instanceof ZodError)
          throw new ConnectorInvokeError(
            'feishu_response_invalid',
            '飞书返回的日程数据格式无效，请稍后重试。'
          );
        throw error;
      }
    };
    const events: (z.infer<typeof systemCalendarEvent> & { participants?: string[] })[] = [];
    const seen = new Set<string>();
    for (const event of await fetchWindow(
      Math.floor(Date.parse(request.from) / 1000),
      Math.floor(Date.parse(request.to) / 1000),
      0
    )) {
      const key = `${event.externalId}|${event.startsAt}|${event.endsAt}`;
      if (seen.has(key)) continue;
      seen.add(key);
      events.push(event);
    }
    events.sort((a, b) => a.startsAt.localeCompare(b.startsAt));
    const selected = events.find((event) => event.externalId === request.eventId);
    if (selected) {
      const raw = await protocol.request(
        `calendar/v4/calendars/${encodeURIComponent(request.calendarId)}/events/${encodeURIComponent(selected.externalId)}?need_attendee=true&max_attendee_num=100`
      );
      await protocol.revalidate?.();
      const parsed = attendeesSchema.safeParse(raw['data']);
      if (!parsed.success)
        throw new ConnectorInvokeError(
          'feishu_response_invalid',
          '飞书返回的参与者数据格式无效，请稍后重试。'
        );
      selected.participants = (parsed.data.event.attendees ?? [])
        .filter((attendee) => attendee.rsvp_status !== 'removed')
        .map((attendee) => attendee.display_name || attendee.third_party_email || '未命名')
        .sort();
    }
    return { events, coverage: complete(events) };
  }
  if (operation !== 'list-calendars' || Object.keys(input).length) throw new Error('日历操作无效');
  const calendars: { id: string; title: string }[] = [];
  const seen = new Set<string>();
  let cursor = '';
  let pages = 0;
  do {
    if (++pages > 100) throw calendarPageLimit();
    await protocol.revalidate?.();
    const raw = await protocol.request(
      `calendar/v4/calendars?page_size=100${cursor ? `&page_token=${encodeURIComponent(cursor)}` : ''}`
    );
    const data = z
      .object({
        calendar_list: z.array(
          z.object({
            calendar_id: z.string().min(1),
            summary: z.string(),
            type: z.string(),
            role: z.string()
          })
        ),
        has_more: z.boolean(),
        page_token: z.string().optional()
      })
      .parse(raw['data']);
    for (const item of data.calendar_list) {
      if (
        ['primary', 'shared', 'resource'].includes(item.type) &&
        ['reader', 'writer', 'owner'].includes(item.role)
      )
        calendars.push({ id: item.calendar_id, title: item.summary || '未命名日历' });
    }
    if (calendars.length > 1000) throw calendarPageLimit();
    cursor = data.has_more ? (data.page_token ?? '') : '';
    if (data.has_more && (!cursor || seen.has(cursor))) throw calendarPageLimit();
    if (cursor) seen.add(cursor);
  } while (cursor);
  await protocol.revalidate?.();
  return { calendars, coverage: complete(calendars) };
}

export function parseFeishuCalendarEvents(raw: Record<string, unknown>, observedAt: number) {
  const time = z
    .object({
      timestamp: z.string().regex(/^\d+$/).optional(),
      date: z.iso.date().optional(),
      timezone: z.string().optional()
    })
    .refine((item) => Boolean(item.timestamp) !== Boolean(item.date));
  const data = z
    .object({
      items: z
        .array(
          z.object({
            event_id: z.string().min(1).max(1024),
            summary: z.string().optional(),
            description: z.string().optional(),
            status: z.enum(['confirmed', 'tentative', 'cancelled']),
            start_time: time,
            end_time: time,
            vchat: z.object({ meeting_url: z.string().optional() }).optional(),
            location: z
              .object({ name: z.string().optional(), address: z.string().optional() })
              .optional(),
            recurring_event_id: z.string().optional()
          })
        )
        .max(1000)
        .nullish()
    })
    .parse(raw['data']);
  const instant = (item: z.infer<typeof time>) =>
    item.timestamp
      ? new Date(Number(item.timestamp) * 1000).toISOString()
      : `${item.date}T00:00:00.000Z`;
  // Feishu can omit the instance list when the query succeeds with no events.
  const events = (data.items ?? []).map((item) =>
    systemCalendarEvent.parse({
      externalId: item.event_id,
      title: (item.summary?.trim() || '日程').slice(0, 500),
      text: [item.vchat?.meeting_url, item.location?.name, item.description]
        .filter(Boolean)
        .join('\n')
        .slice(0, 4000),
      startsAt: instant(item.start_time),
      endsAt: instant(item.end_time),
      revisionAt: new Date(observedAt).toISOString(),
      allDay: !!item.start_time.date,
      // Date-only boundaries must not shift with the viewing timezone.
      ...(item.start_time.date && item.end_time.date
        ? { calendarDates: { start: item.start_time.date, end: item.end_time.date } }
        : {}),
      ...(item.start_time.timestamp && item.start_time.timezone
        ? { timeZone: item.start_time.timezone }
        : {}),
      ...(item.location?.name
        ? {
            location: {
              name: item.location.name,
              ...(item.location.address ? { address: item.location.address } : {})
            }
          }
        : {}),
      // The ID of a series occurrence ends in its original start; any other ends in _0.
      ...(item.recurring_event_id || /_[1-9]\d{8,}$/.test(item.event_id)
        ? { recurring: true as const }
        : {}),
      status: item.status === 'cancelled' ? 'cancelled' : 'scheduled'
    })
  );

  return events;
}
