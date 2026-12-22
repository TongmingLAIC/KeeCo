import { tencentMeetingLogoUrl } from '@keeco/shared/assets/logos';
import type { AccountPresentation } from '../../connections/client/AccountPresentation';
import { apiCommand } from '@keeco/shared/api';
import { TencentConnectionDialog } from './dialog';
import { CaldavConnectionDialog } from './caldav-connection';
import { TencentConnectionMethods } from './methods';
export const tencentMeetingAccountPresentation: AccountPresentation = {
  title: '腾讯会议',
  connectedDescription: '仅读取已授权的会议日程，无法修改或取消会议。',
  icon: <img src={tencentMeetingLogoUrl} alt="" />,
  domain: 'meeting.tencent.com',
  connectorIds: ['tencent-meeting-cli', 'tencent-meeting-calendar'],
  primaryConnectorId: 'tencent-meeting-cli',
  secondaryConnectorId: 'tencent-meeting-calendar',
  ConnectionMethods: TencentConnectionMethods,
  ConnectionDialog: (props) => (
    <TencentConnectionDialog
      {...props}
      returnAfterAuthorization
      onSync={async () => {}}
      onSelectCalendar={async () => {}}
    />
  ),
  SecondaryConnectionDialog: (props) => (
    <CaldavConnectionDialog
      {...props}
      open
      returnAfterAuthorization
      onSelectCalendar={async () => {}}
    />
  ),
  disconnect: (connection) =>
    apiCommand('/api/v1/connectors/tencent-meeting', {
      action:
        connection.connectorId === 'tencent-meeting-calendar'
          ? 'disconnect-calendar'
          : 'disconnect',
      connectionId: connection.connectionId
    }),
  accountName: (label) =>
    /[\p{L}\p{N}\p{Extended_Pictographic}]/u.test(label.trim()) ? label.trim() : '腾讯会议账号'
};
