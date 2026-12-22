import {
  systemCalendarReply,
  systemCalendarRequest,
  type SystemCalendarEvent,
  type SystemCalendarPort,
  type SystemCalendarReply,
  type SystemCalendarRequest
} from '@keeco/contracts';

export type SystemCalendarReadScope = Omit<
  Extract<SystemCalendarRequest, { action: 'read' }>,
  'cursor'
>;
export type SystemCalendarSourceScope =
  Exclude<SystemCalendarRequest, { action: 'read' }> | SystemCalendarReadScope;

/** A source adapter over the authenticated host channel, not a second calendar
 * store. The composition root binds installation, owner/device and current
 * agenda/resource authority in revalidate. OS permission remains an independent
 * upper bound. Construct per authorized caller; never share a caller's closure.
 */
export function createSystemCalendarSource(options: {
  host: SystemCalendarPort;
  revalidate(scope: SystemCalendarSourceScope): Promise<void>;
}) {
  async function call(
    scope: SystemCalendarSourceScope,
    request: SystemCalendarRequest = scope
  ): Promise<SystemCalendarReply> {
    await options.revalidate(scope);
    const reply = systemCalendarReply.parse(await options.host(request));
    await options.revalidate(scope);
    return reply;
  }
  function granted(reply: SystemCalendarReply): void {
    if (reply.permission !== 'granted') throw new Error(`system_calendar_${reply.permission}`);
  }
  async function currentOSPermission(scope: SystemCalendarSourceScope): Promise<void> {
    granted(await call(scope, { action: 'status' }));
  }
  return {
    async status(): Promise<SystemCalendarReply['permission']> {
      return (await call({ action: 'status' })).permission;
    },
    /** Called only by an explicit user action after the composition root checks
     * permission to request OS access. status/list/read never prompt implicitly. */
    async requestAccess(): Promise<SystemCalendarReply['permission']> {
      return (await call({ action: 'authorize' })).permission;
    },
    async list(): Promise<NonNullable<SystemCalendarReply['calendars']>> {
      const scope = { action: 'list' } as const;
      const reply = await call(scope);
      granted(reply);
      if (!reply.calendars || reply.events || reply.cursor)
        throw new Error('system_calendar_snapshot_invalid');
      const ids = new Set(reply.calendars.map((calendar) => calendar.id));
      if (ids.size !== reply.calendars.length) throw new Error('system_calendar_snapshot_invalid');
      await currentOSPermission(scope);
      return reply.calendars;
    },
    async read(input: Omit<SystemCalendarReadScope, 'action'>): Promise<SystemCalendarEvent[]> {
      const scope = systemCalendarRequest.parse({ ...input, action: 'read' });
      if (scope.action !== 'read' || scope.cursor) throw new Error('system_calendar_scope_invalid');
      const events: SystemCalendarEvent[] = [];
      const ids = new Set<string>();
      const cursors = new Set<string>();
      let cursor: string | undefined;
      do {
        const reply = await call(scope, { ...scope, ...(cursor ? { cursor } : {}) });
        granted(reply);
        if (!reply.events || reply.calendars || (reply.cursor && !reply.events.length))
          throw new Error('system_calendar_snapshot_invalid');
        if (events.length + reply.events.length > 5000)
          throw new Error('system_calendar_snapshot_limit');
        for (const event of reply.events) {
          if (ids.has(event.externalId)) throw new Error('system_calendar_snapshot_invalid');
          ids.add(event.externalId);
          events.push(event);
        }
        cursor = reply.cursor;
        if (cursor) {
          if (cursors.has(cursor)) throw new Error('system_calendar_pagination_invalid');
          cursors.add(cursor);
        }
      } while (cursor);
      await currentOSPermission(scope);
      return events;
    }
  };
}

export type SystemCalendarSource = ReturnType<typeof createSystemCalendarSource>;
