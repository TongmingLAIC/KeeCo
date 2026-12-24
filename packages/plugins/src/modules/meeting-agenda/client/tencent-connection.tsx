import { apiCommand } from '@keeco/shared/api/client';
import {
  CalendarSyncForm as ConnectionDialog,
  type CalendarSync
} from '@keeco/shared/pluginUI/calendarDialogs';
import { UnavailableSurface } from '@keeco/shared/pluginUI/optionalSurface';
export function TencentConnectionDialog(props: Omit<CalendarSync, 'onSync' | 'onSelectCalendar'>) {
  if (!ConnectionDialog) return <UnavailableSurface />;
  return (
    <ConnectionDialog
      {...props}
      onSync={async (connectionId) => {
        props.assertActive();
        await apiCommand('/api/v1/meeting-agenda', {
          action: 'connect-tencent-meetings',
          connectionId
        });
      }}
      onSelectCalendar={async (connectionId, calendarId) => {
        props.assertActive();
        await apiCommand('/api/v1/meeting-agenda', {
          action: 'connect-caldav-calendar',
          provider: 'tencent-meeting',
          connectionId,
          calendarId
        });
      }}
    />
  );
}
