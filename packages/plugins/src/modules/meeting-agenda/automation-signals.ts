import type { AutomationSignalReader, OwnerSignalSource } from '@keeco/contracts';

export function agendaAutomationSignals(
  read: AutomationSignalReader
): Record<string, OwnerSignalSource> {
  return {
    'calendar.changes@1': {
      trust: 'owner',
      read: async ({ ownerId }, now, view) => {
        const startOfDay = new Date(now);
        startOfDay.setUTCHours(0, 0, 0, 0);
        const start = view === 'current' ? startOfDay : now;
        const until = new Date(start.valueOf() + (view === 'current' ? 1 : 7) * 86_400_000);
        // Provider calendar rows require their own live connection and resource authorization.
        const rows = await read(
          `SELECT e.id,e.body->>'title' AS title,e.body->>'status' AS status,e.body->>'allDay' AS all_day,
          e.body->>'startsAt' AS starts_at,e.body->>'endsAt' AS ends_at,e.body->>'revisionAt' AS revision
        FROM meeting_agenda_events e JOIN meeting_agenda_sources s ON s.owner_id=e.owner_id AND s.id=e.source_id
        WHERE e.owner_id=$1 AND e.body->>'startsAt' < $3
          AND COALESCE(e.body->>'endsAt',e.body->>'startsAt') > $2
          AND s.body->>'provider'='keeco' AND s.body->>'connection'='manual'
          AND CAST(s.body->>'enabled' AS TEXT) IN ('true','1')
        ORDER BY e.body->>'startsAt',e.id LIMIT 200`,
          [ownerId, start.toISOString(), until.toISOString()]
        );
        const times = rows.flatMap(({ id, status, all_day, starts_at, ends_at }) => {
          if (status !== 'scheduled' || all_day === 1 || all_day === 'true') return [];
          const start = Date.parse(String(starts_at));
          const end = Date.parse(String(ends_at));
          return start < end ? [{ id, start, end }] : [];
        });
        return rows.map((row) => {
          const current = times.find(({ id }) => id === row.id);
          return {
            ...row,
            link: '/session/agenda?event=' + encodeURIComponent(String(row.id)),
            conflicts: current
              ? times
                  .filter(
                    (event) =>
                      event !== current && event.start < current.end && current.start < event.end
                  )
                  .map(({ id }) => id)
              : []
          };
        });
      }
    }
  };
}
