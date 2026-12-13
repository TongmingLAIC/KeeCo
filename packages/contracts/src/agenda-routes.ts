import { z } from 'zod';
import { RouteError, type HostRoute } from './host-route.js';

export const agendaCommandSchema = z.discriminatedUnion('action', [
  z.strictObject({
    action: z.literal('mutate-event'),
    sourceId: z.string().uuidv7(),
    eventId: z.string().uuidv7(),
    mutation: z.unknown()
  }),
  z.strictObject({
    action: z.literal('create-personal-event'),
    commandKey: z.string().min(1).max(200),
    event: z.unknown()
  }),
  z.strictObject({
    action: z.literal('connect-tencent-meetings'),
    connectionId: z.string().uuidv7()
  }),
  z.strictObject({
    action: z.literal('parse-invitation'),
    text: z.string().trim().min(1).max(20000),
    timeZone: z.string().min(1).max(100)
  }),
  z.strictObject({
    action: z.literal('save-invitation'),
    commandKey: z.string().min(1).max(200),
    draft: z.unknown()
  }),
  z.object({ action: z.literal('discover-calendars') }).strict(),
  z
    .object({
      action: z.literal('connect-calendars'),
      calendars: z
        .array(
          z.strictObject({
            provider: z.enum(['feishu', 'tencent-meeting']),
            connectionId: z.string().uuid(),
            calendarId: z.string().min(1).max(1024)
          })
        )
        .min(1)
        .max(32)
    })
    .strict(),
  z
    .object({
      action: z.literal('connect-caldav-calendar'),
      provider: z.enum(['tencent-meeting']),
      connectionId: z.string().uuid(),
      calendarId: z.string().min(1).max(1024)
    })
    .strict(),
  z
    .object({
      action: z.literal('connect-feishu-calendar'),
      connectionId: z.string().uuid(),
      calendarId: z.string().min(1).max(1024)
    })
    .strict(),
  z.object({ action: z.literal('open-project') }).strict(),
  z.object({ action: z.literal('sync-calendar'), sourceId: z.string().uuid() }).strict(),
  z
    .object({
      action: z.literal('create-event'),
      sourceId: z.string().uuid(),
      commandKey: z.string().min(1).max(200),
      event: z.unknown()
    })
    .strict(),
  z
    .object({ action: z.literal('create-source'), provider: z.string(), label: z.string() })
    .strict(),
  z
    .object({ action: z.literal('set-enabled'), sourceId: z.string().uuid(), enabled: z.boolean() })
    .strict(),
  z
    .object({ action: z.literal('import'), sourceId: z.string().uuid(), event: z.unknown() })
    .strict(),
  z
    .object({ action: z.literal('dismiss'), eventId: z.string().uuid(), until: z.string() })
    .strict(),
  z.object({ action: z.literal('join'), eventId: z.string().uuid() }).strict(),
  z.object({ action: z.literal('open-meeting'), eventId: z.string().uuid() }).strict(),
  z.object({ action: z.literal('prepare-meeting'), eventId: z.string().uuid() }).strict(),
  z
    .object({
      action: z.literal('launch-meeting'),
      eventId: z.string().uuid(),
      sessionId: z.string().uuid()
    })
    .strict()
]);
export type AgendaCommand = z.infer<typeof agendaCommandSchema>;
type PortableAction = 'mutate-event' | 'create-personal-event' | 'dismiss';

/** The bridge carries each portable command as its own operation. */
export const agendaCommandOperations = {
  'agenda.create': 'create-personal-event',
  'agenda.dismiss': 'dismiss',
  'agenda.mutate': 'mutate-event'
} as const satisfies Record<string, PortableAction>;

export const agendaRangeSchema = z
  .strictObject({ from: z.iso.date(), until: z.iso.date() })
  .refine(
    (range) =>
      range.from < range.until && Date.parse(range.until) - Date.parse(range.from) <= 62 * 86400000
  );

/** The caller's agenda, already bound to the caller and the host's policy. */
export interface AgendaRoutePort {
  snapshot(range?: z.infer<typeof agendaRangeSchema>): Promise<unknown>;
  /** What this host's agenda can do, read under the same admission as its data. */
  capabilities(): Promise<Record<string, unknown>>;
  due(): Promise<unknown>;
  mutateEvent(sourceId: string, eventId: string, mutation: unknown): Promise<unknown>;
  createPersonalEvent(commandKey: string, event: unknown): Promise<unknown>;
  dismiss(eventId: string, until: string): Promise<unknown>;
  /** The commands of a host that connects external calendars and meeting sessions. */
  connected?(command: Exclude<AgendaCommand, { action: PortableAction }>): Promise<unknown>;
}

export interface AgendaRouteContext {
  /** Resolved after the request is validated; a thrown refusal is the caller's answer. */
  agenda(): AgendaRoutePort;
}

const refuse = (status: number, message: string) =>
  new RouteError(status, 'agenda_request_failed', message);
type Route = HostRoute<AgendaRouteContext>;

export const agendaSnapshotRoute = {
  method: 'GET',
  path: '/api/v1/meeting-agenda',
  operation: 'agenda.snapshot' as const,
  async handler(ctx, { query }) {
    const range = Object.keys(query ?? {}).length ? agendaRangeSchema.safeParse(query) : undefined;
    if (range && !range.success) throw refuse(400, '日程查询范围无效。');
    return ctx.agenda().snapshot(range?.data);
  }
} satisfies Route;

export const agendaCapabilityRoute = {
  method: 'GET',
  path: '/api/v1/meeting-agenda/capability',
  operation: 'agenda.capabilities' as const,
  handler: async (ctx) => ({
    available: true,
    version: '0.1.0',
    ...(await ctx.agenda().capabilities())
  })
} satisfies Route;

export const agendaDueRoute = {
  method: 'GET',
  path: '/api/v1/meeting-agenda/due',
  operation: 'agenda.due' as const,
  handler: async (ctx) => ({ events: await ctx.agenda().due() })
} satisfies Route;

export const agendaCommandRoute = {
  method: 'POST',
  path: '/api/v1/meeting-agenda',
  operation: 'agenda.command' as const,
  sameOrigin: true,
  async handler(ctx, { body }) {
    const parsed = agendaCommandSchema.safeParse(body);
    if (!parsed.success) throw refuse(400, '日程操作参数无效。');
    const input = parsed.data;
    const agenda = ctx.agenda();
    switch (input.action) {
      case 'mutate-event':
        try {
          return await agenda.mutateEvent(input.sourceId, input.eventId, input.mutation);
        } catch (cause) {
          const review = cause as { code?: string; agendaExceptionCount?: number } | null;
          if (
            review?.code !== 'agenda_series_exception_loss' ||
            typeof review.agendaExceptionCount !== 'number'
          )
            throw cause;
          return {
            synchronization: 'confirmation-required',
            affectedOccurrences: review.agendaExceptionCount
          };
        }
      case 'create-personal-event':
        return { event: await agenda.createPersonalEvent(input.commandKey, input.event) };
      case 'dismiss':
        return { event: await agenda.dismiss(input.eventId, input.until) };
      default:
        if (!agenda.connected)
          throw new RouteError(501, 'host_capability_unavailable', '当前设备不支持此日程操作。');
        return agenda.connected(input);
    }
  }
} satisfies Route;

export const agendaRoutes = [
  agendaSnapshotRoute,
  agendaCapabilityRoute,
  agendaDueRoute,
  agendaCommandRoute
];
