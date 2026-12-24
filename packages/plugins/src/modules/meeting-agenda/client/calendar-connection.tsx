import { apiCommand } from '@keeco/shared/api/client';
import {
  CalendarLoginForm as FeishuConnectionDialog,
  type CalendarLogin
} from '@keeco/shared/pluginUI/calendarDialogs';
import { UnavailableSurface } from '@keeco/shared/pluginUI/optionalSurface';
export function CalendarConnectionDialog({
  provider: _provider,
  ...props
}: Omit<CalendarLogin, 'onSelectCalendar'> & {
  provider?: 'feishu';
}) {
  if (!FeishuConnectionDialog) return <UnavailableSurface />;
  return (
    <FeishuConnectionDialog
      {...props}
      onSelectCalendar={async (connectionId, calendarId) => {
        props.assertActive();
        await apiCommand('/api/v1/meeting-agenda', {
          action: 'connect-feishu-calendar',
          connectionId,
          calendarId
        });
      }}
    />
  );
}
