import { z } from 'zod';
import { systemCalendarEvent } from '@keeco/contracts';
import type { ConnectorDefinition } from '@keeco/connections';

/** Both credential paths expose the same validated calendar operation contract. */
export const feishuCalendarOperations: ConnectorDefinition['operations'] = [
  {
    id: 'list-calendars',
    title: '读取日历列表',
    version: '2.0.0',
    effect: 'none',
    requiredScopes: ['calendar:calendar:read'],
    dataClasses: ['personal-read'],
    resourceType: 'feishu.calendar',
    timeoutMs: 60_000,
    inputSchema: { type: 'object', properties: {}, additionalProperties: false }
  },
  {
    id: 'read-events',
    title: '读取日程',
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
        from: { type: 'string', format: 'date-time', description: '起始时间（含）。' },
        to: {
          type: 'string',
          format: 'date-time',
          description: '结束时间（不含）；必须晚于 from，且跨度不超过 31 天。'
        }
      },
      required: ['calendarId', 'from', 'to'],
      additionalProperties: false
    }
  }
];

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
        from: z.iso.datetime(),
        to: z.iso.datetime()
      })
      .strict()
      .refine(
        (item) =>
          Date.parse(item.to) > Date.parse(item.from) &&
          Date.parse(item.to) - Date.parse(item.from) <= 31 * 86400000,
        { message: 'to 必须晚于 from，且查询跨度不超过 31 天。' }
      )
      .parse(input);
    await protocol.revalidate?.();
    const query = new URLSearchParams({
      start_time: String(Math.floor(Date.parse(request.from) / 1000)),
      end_time: String(Math.floor(Date.parse(request.to) / 1000))
    });
    const raw = await protocol.request(
      `calendar/v4/calendars/${encodeURIComponent(request.calendarId)}/events/instance_view?${query}`
    );
    const events = parseFeishuCalendarEvents(raw, protocol.now());
    await protocol.revalidate?.();
    return { events };
  }
  if (operation !== 'list-calendars' || Object.keys(input).length) throw new Error('日历操作无效');
  const calendars: { id: string; title: string }[] = [];
  const seen = new Set<string>();
  let cursor = '';
  let pages = 0;
  do {
    if (++pages > 100) throw new Error('飞书日历分页超过限制');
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
    if (calendars.length > 1000) throw new Error('飞书日历数量超过限制');
    cursor = data.has_more ? (data.page_token ?? '') : '';
    if (data.has_more && (!cursor || seen.has(cursor))) throw new Error('飞书日历分页不完整');
    if (cursor) seen.add(cursor);
  } while (cursor);
  await protocol.revalidate?.();
  return { calendars };
}

export function parseFeishuCalendarEvents(raw: Record<string, unknown>, observedAt: number) {
  const time = z
    .object({
      timestamp: z.string().regex(/^\d+$/).optional(),
      date: z.iso.date().optional()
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
            location: z.object({ name: z.string().optional() }).optional()
          })
        )
        .max(999)
    })
    .parse(raw['data']);
  const instant = (item: z.infer<typeof time>) =>
    item.timestamp
      ? new Date(Number(item.timestamp) * 1000).toISOString()
      : `${item.date}T00:00:00.000Z`;
  const events = data.items.map((item) =>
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
      status: item.status === 'cancelled' ? 'cancelled' : 'scheduled'
    })
  );

  return events;
}
