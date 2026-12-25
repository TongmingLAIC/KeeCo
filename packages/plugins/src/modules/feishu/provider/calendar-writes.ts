import { z } from 'zod';
import {
  ConnectionInvokeError,
  ConnectorInvokeError,
  EgressError,
  type ConnectorDefinition,
  type ConnectorExec
} from '@keeco/connections';

const calendarId = z
  .string()
  .min(1)
  .max(1024)
  .regex(/^[A-Za-z0-9_.@-]+$/)
  .refine((value) => value !== '.' && value !== '..')
  .describe('日历 ID，来自 list-calendars 返回的日历列表。');
const eventId = z
  .string()
  .min(1)
  .max(1024)
  .regex(/^[A-Za-z0-9_-]+$/)
  .describe('日程 ID，来自读取日程结果。');
const timezone = z
  .string()
  .min(1)
  .max(100)
  .refine((value) => {
    try {
      new Intl.DateTimeFormat('en', { timeZone: value });
      return true;
    } catch {
      return false;
    }
  })
  .describe('IANA 时区标识，如 Asia/Shanghai。');
const time = z
  .union([
    z.object({ date: z.iso.date() }).strict().describe('全天日程：日期（YYYY-MM-DD）。'),
    z
      .object({ timestamp: z.string().regex(/^(0|[1-9]\d{0,11})$/), timezone })
      .strict()
      .describe('精确时间：Unix 秒级时间戳字符串与时区。')
  ])
  .describe('日程时间；startTime 与 endTime 必须同时提供且使用同一种形式。');
const location = z
  .object({
    name: z
      .string()
      .min(1)
      .max(512)
      .refine((value) => value.trim().length > 0)
      .describe('地点名称。'),
    address: z.string().min(1).max(255).optional().describe('地点地址（可选）。')
  })
  .strict()
  .describe('日程地点。');
const changes = z
  .object({
    summary: z
      .string()
      .min(1)
      .max(1000)
      .refine((value) => value.trim().length > 0)
      .optional()
      .describe('新的日程标题。'),
    location: location.optional().describe('新的日程地点。'),
    startTime: time.optional().describe('新的开始时间；必须与 endTime 成对修改。'),
    endTime: time.optional().describe('新的结束时间；必须与 startTime 成对修改。')
  })
  .strict()
  .superRefine((value, context) => {
    if (!Object.values(value).some((field) => field !== undefined))
      context.addIssue({ code: 'custom', message: 'An explicit event change is required.' });
    const start = value.startTime,
      end = value.endTime;
    if (Boolean(start) !== Boolean(end))
      context.addIssue({ code: 'custom', message: 'Both event times are required.' });
    if (!start || !end) return;
    if ('date' in start !== 'date' in end) {
      context.addIssue({ code: 'custom', message: 'Event time kinds must match.' });
      return;
    }
    const from = 'date' in start ? Date.parse(start.date) : Number(start.timestamp) * 1000;
    const to = 'date' in end ? Date.parse(end.date) : Number(end.timestamp) * 1000;
    if (!Number.isFinite(from) || !Number.isFinite(to) || to <= from)
      context.addIssue({ code: 'custom', message: 'Event end must follow its start.' });
  });
const updateInput = z.object({ calendarId, eventId, changes }).strict();
const deleteInput = z.object({ calendarId, eventId }).strict();
const responseTime = z.object({
  date: z.string().optional(),
  timestamp: z.string().optional(),
  timezone: z.string().optional()
});
const event = z.object({
  event_id: z.string().min(1),
  summary: z.string().optional(),
  status: z.enum(['confirmed', 'tentative', 'cancelled']).optional(),
  start_time: responseTime.optional(),
  end_time: responseTime.optional(),
  location: z.object({ name: z.string().optional(), address: z.string().optional() }).optional()
});

const unconfirmed = () =>
  new ConnectorInvokeError(
    'feishu_write_unconfirmed',
    '飞书操作结果尚未确认，请核对原日程后再决定是否重试。'
  );

/** No fallback, retry, or success inference from a missing/deleted remote resource. */
async function responseData(response: Response, signal: AbortSignal): Promise<unknown> {
  if (response.status !== 200) {
    await response.body?.cancel().catch(() => {});
    throw unconfirmed();
  }
  const reader = response.body?.getReader();
  if (!reader) throw unconfirmed();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let remaining = 2 * 1024 * 1024,
    text = '';
  const abort = () => {
    void reader.cancel().catch(() => {});
  };
  signal.addEventListener('abort', abort, { once: true });
  try {
    signal.throwIfAborted();
    while (true) {
      const chunk = await reader.read();
      signal.throwIfAborted();
      if (chunk.done) break;
      remaining -= chunk.value.byteLength;
      if (remaining < 0) throw unconfirmed();
      text += decoder.decode(chunk.value, { stream: true });
    }
    const envelope = z
      .object({ code: z.literal(0), data: z.unknown() })
      .parse(JSON.parse(text + decoder.decode()));
    return envelope.data;
  } finally {
    signal.removeEventListener('abort', abort);
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

function confirmTime(
  expected: z.infer<typeof time> | undefined,
  actual: z.infer<typeof responseTime> | undefined
) {
  if (!expected) return;
  if (!actual) throw unconfirmed();
  if ('date' in expected) {
    if (actual.date !== expected.date || actual.timestamp) throw unconfirmed();
  } else if (
    actual.timestamp !== expected.timestamp ||
    actual.timezone !== expected.timezone ||
    actual.date
  ) {
    throw unconfirmed();
  }
}

export interface FeishuCalendarWriteBinding {
  readonly identity: 'user' | 'app';
  readonly dataClasses: readonly ('personal-write' | 'enterprise-write')[];
}

/** Protocol adapter only; deliberately not registered on the existing read lane.
 * The binding is trusted installation/resource provenance, not token verification.
 * The original invocation authority must check selected calendar/event, the current
 * domain grant and owner before the egress gateway's final send fence.
 *
 * PATCH and DELETE have no documented idempotency-key contract. They remain
 * external-unknown: the original run ledger owns effect/receipt recovery, and
 * a lost response does not authorize replay. The adapter does not mark early:
 * EgressService marks at send, after transport preparation and current authority.
 *
 * Official specifications: calendar-v4/calendar-event/{patch,delete}.md.
 * need_notification=false suppresses API Bot notices; ordinary calendar updates
 * remain visible to participants. Rich-text description replacement, recurrence,
 * participant changes and meeting settings are outside this limited writer.
 */
export function createFeishuCalendarWriter(
  options: FeishuCalendarWriteBinding
): ConnectorDefinition {
  const binding = z
    .object({
      identity: z.enum(['user', 'app']),
      dataClasses: z
        .array(z.enum(['personal-write', 'enterprise-write']))
        .min(1)
        .max(2)
    })
    .strict()
    .parse(options);
  const dataClasses = [...new Set(binding.dataClasses), 'external-write' as const];
  return {
    id: 'feishu-calendar-write',
    provider: 'feishu',
    version: '1.0.0',
    operations: [
      {
        id: 'update-event',
        title: '更新飞书日程',
        version: '1.0.0',
        effect: 'external-unknown',
        requiredScopes: ['calendar:calendar.event:update'],
        dataClasses,
        resourceType: 'feishu.calendar-event',
        businessOperation: {
          scope: 'feishu.calendar-event',
          objectFields: ['calendarId', 'eventId'],
          checkTool: ''
        },
        inputSchema: z.toJSONSchema(updateInput),
        timeoutMs: 30_000
      },
      {
        id: 'delete-event',
        title: '删除飞书日程',
        version: '1.0.0',
        effect: 'external-unknown',
        requiredScopes: ['calendar:calendar.event:delete'],
        dataClasses,
        resourceType: 'feishu.calendar-event',
        businessOperation: {
          scope: 'feishu.calendar-event',
          objectFields: ['calendarId', 'eventId'],
          checkTool: ''
        },
        inputSchema: z.toJSONSchema(deleteInput),
        timeoutMs: 30_000
      }
    ],
    async invoke(operation, input, exec: ConnectorExec) {
      exec.signal.throwIfAborted();
      const parsed =
        operation === 'update-event'
          ? updateInput.safeParse(input)
          : operation === 'delete-event'
            ? deleteInput.safeParse(input)
            : null;
      if (!parsed?.success)
        throw new ConnectorInvokeError('feishu_invalid_input', '飞书日程修改参数无效。');
      const selected = parsed.data;
      const patch = operation === 'update-event' ? updateInput.parse(input).changes : undefined;
      const url = new URL(
        `https://open.feishu.cn/open-apis/calendar/v4/calendars/${encodeURIComponent(selected.calendarId)}/events/${encodeURIComponent(selected.eventId)}`
      );
      if (patch) url.searchParams.set('user_id_type', 'open_id');
      else url.searchParams.set('need_notification', 'false');
      try {
        const response = await exec.fetch(url, {
          method: patch ? 'PATCH' : 'DELETE',
          signal: exec.signal,
          headers: {
            accept: 'application/json',
            'content-type': 'application/json; charset=utf-8'
          },
          ...(patch
            ? {
                body: JSON.stringify({
                  ...(patch.summary === undefined ? {} : { summary: patch.summary }),
                  ...(patch.location === undefined ? {} : { location: patch.location }),
                  ...(patch.startTime === undefined
                    ? {}
                    : { start_time: patch.startTime, end_time: patch.endTime }),
                  need_notification: false
                })
              }
            : {})
        });
        const data = await responseData(response, exec.signal);
        exec.signal.throwIfAborted();
        const resource = { calendarId: selected.calendarId, eventId: selected.eventId };
        if (!patch) {
          z.object({}).parse(data);
          return { ...resource, outcome: 'deleted' };
        }
        const updated = z.object({ event }).parse(data).event;
        if (updated.event_id !== selected.eventId) throw unconfirmed();
        if (patch.summary !== undefined && updated.summary !== patch.summary) throw unconfirmed();
        if (
          patch.location &&
          (updated.location?.name !== patch.location.name ||
            (patch.location.address !== undefined &&
              updated.location?.address !== patch.location.address))
        )
          throw unconfirmed();
        confirmTime(patch.startTime, updated.start_time);
        confirmTime(patch.endTime, updated.end_time);
        return { ...resource, outcome: 'updated', event: updated };
      } catch (error) {
        // Cancellation cannot erase a required audit failure after dispatch.
        if (error instanceof EgressError && error.code === 'egress_audit_failed') throw error;
        exec.signal.throwIfAborted();
        if (
          error instanceof ConnectionInvokeError ||
          error instanceof EgressError ||
          error instanceof ConnectorInvokeError
        )
          throw error;
        throw unconfirmed();
      }
    }
  };
}
