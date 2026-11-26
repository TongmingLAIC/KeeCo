import { apiCommand } from '@keeco/shared/api/client';
import { TencentConnectionDialog as ConnectionDialog } from '../../tencent-meeting/client/dialog';
export function TencentConnectionDialog(
  props: Omit<Parameters<typeof ConnectionDialog>[0], 'onSync' | 'onSelectCalendar'>
) {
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
