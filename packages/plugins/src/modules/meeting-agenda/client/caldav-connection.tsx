import { apiCommand } from '@keeco/shared/api/client';
import { CaldavConnectionDialog as ConnectionDialog } from '../../tencent-meeting/client/caldav-connection';
export function CaldavConnectionDialog({
  provider: _provider,
  ...props
}: Omit<Parameters<typeof ConnectionDialog>[0], 'onSelectCalendar'> & {
  provider: 'tencent-meeting';
}) {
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
