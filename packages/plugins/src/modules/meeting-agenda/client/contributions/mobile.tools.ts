import type { MobileTool } from '@keeco/shared/pluginUI/mobileTools';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';
import { applicationCatalog } from '@keeco/shared/applications/catalog';
import agenda from '@keeco/shared/assets/mobile/capabilities/catalog/agenda.svg';
import { useQuery } from '@tanstack/react-query';
import type { AgendaSnapshot } from '@keeco/contracts';
import { apiGet } from '@keeco/shared/api';
import { interfaceLocale } from '@keeco/shared/interfaceLocale';
import { groupAgendaOccurrences } from '../../occurrences';

function AgendaPreview({ identity }: { identity: string }) {
  const calendar = useQuery({
    queryKey: ['home-dashboard', identity, 'agenda'],
    queryFn: ({ signal }) => apiGet<AgendaSnapshot>('/api/v1/meeting-agenda', { signal }),
    retry: false,
    staleTime: 30_000
  });
  const sources = new Set(
    calendar.data?.sources.filter((source) => source.enabled).map((source) => source.id)
  );
  const events = calendar.isSuccess
    ? groupAgendaOccurrences(calendar.data.events, calendar.data.sources)
    : [];
  const upcoming = events
    .map(({ event }) => event)
    .filter(
      (event) =>
        event.status === 'scheduled' &&
        !event.calendarMissing &&
        sources.has(event.sourceId) &&
        !event.allDay &&
        event.startsAt &&
        Date.parse(event.startsAt) >= Date.now()
    )
    .sort((a, b) => Date.parse(a.startsAt!) - Date.parse(b.startsAt!))[0];
  if (!upcoming?.startsAt) return copy('查看日程安排');
  const time = new Date(upcoming.startsAt).toLocaleString(interfaceLocale(), {
    weekday: 'short',
    hour: '2-digit',
    minute: '2-digit'
  });
  return time + '  ' + upcoming.title;
}

export default {
  order: 80,
  value: [
    {
      id: 'agenda',
      searchOrder: 30,
      group: 'common',
      icon: agenda,
      title: () => copy('我的日程'),
      to: applicationCatalog.agenda.href,
      available: (unavailable) => !unavailable.includes('meetingAgenda'),
      Description: AgendaPreview
    }
  ] satisfies MobileTool[]
};
