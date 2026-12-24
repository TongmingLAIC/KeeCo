import { apiCommand } from '@keeco/shared/api/client';
import {
  CalendarAccountForm as ConnectionDialog,
  type CalendarAccount
} from '@keeco/shared/pluginUI/calendarDialogs';
import { UnavailableSurface } from '@keeco/shared/pluginUI/optionalSurface';
export function CaldavConnectionDialog({
  provider: _provider,
  ...props
}: Omit<CalendarAccount, 'onSelectCalendar'> & {
  provider: 'tencent-meeting';
}) {
  if (!ConnectionDialog) return <UnavailableSurface />;
  return (
    <ConnectionDialog
      {...props}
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
