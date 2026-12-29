import {
  supportedAgendaProviders,
  isSupportedAgendaProvider,
  type AgendaCalendarReference,
  type AgendaDiscovery,
  type AgendaProvider,
  type AgendaSource
} from '@keeco/contracts';

export interface CalendarDiscoveryPort {
  status(accountId: string): Promise<{
    configured?: boolean;
    connections: { id: string; label: string; status: string }[];
  }>;
  calendars(
    accountId: string,
    connectionId: string
  ): Promise<{ calendars: { id: string; title: string }[] }>;
}
// External references are comparison keys only, never entity IDs or credentials.
export function calendarReferenceKey(value: AgendaCalendarReference) {
  return JSON.stringify([
    value.provider,
    'connectionId' in value ? value.connectionId : null,
    value.calendarId
  ]);
}
export async function discoverCalendars(options: {
  accountId: string;
  validate: () => Promise<void>;
  sources: AgendaSource[];
  providers: Partial<
    Record<Exclude<AgendaProvider, 'system-calendar'>, CalendarDiscoveryPort | undefined>
  >;
}): Promise<AgendaDiscovery> {
  await options.validate();
  const known = new Map<string, AgendaSource>();
  for (const source of options.sources) {
    if (source.providerCalendar && isSupportedAgendaProvider(source.provider))
      known.set(
        calendarReferenceKey({ provider: source.provider, ...source.providerCalendar }),
        source
      );
  }
  // Provider failures are independent; no calendar events are read during discovery.
  const groups = await Promise.all(
    supportedAgendaProviders.map(async (provider) => {
      const calendars: AgendaDiscovery['calendars'] = [];
      let state: AgendaDiscovery['providers'][number]['state'] = 'ready';
      const add = (reference: AgendaCalendarReference, title: string, accountLabel: string) => {
        const source = known.get(calendarReferenceKey(reference));
        calendars.push({
          reference,
          title,
          accountLabel,
          enabled: source?.enabled ?? false,
          ...(source ? { sourceId: source.id } : {})
        });
      };
      try {
        const remote = options.providers[provider];
        if (!remote) state = 'unavailable';
        else {
          const status = await remote.status(options.accountId);
          const connections = status.connections.filter(
            (connection) => connection.status === 'active'
          );
          if (!connections.length) state = status.configured === false ? 'configure' : 'authorize';
          if (connections.length > 16) throw new Error('发现连接数超出上限。');
          for (const connection of connections) {
            await options.validate();
            try {
              const result = await remote.calendars(options.accountId, connection.id);
              if (calendars.length + result.calendars.length > 1000)
                throw new Error('发现日历数超出上限。');
              for (const calendar of result.calendars)
                add(
                  { provider, connectionId: connection.id, calendarId: calendar.id },
                  calendar.title,
                  connection.label
                );
            } catch {
              state = 'failed';
            }
          }
        }
      } catch {
        state = 'failed';
      }
      return { calendars, provider: { provider, state } };
    })
  );
  // Revocation while a slow provider was queried invalidates the entire result.
  await options.validate();
  return {
    calendars: groups.flatMap((group) => group.calendars),
    providers: groups.map((group) => group.provider)
  };
}
