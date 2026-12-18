import { useEffect, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Info } from 'lucide-react';
import alarmsIcon from '@keeco/plugins/system-alarms/icon.svg';
import bluetoothIcon from '@keeco/plugins/system-bluetooth/icon.svg';
import calendarIcon from '@keeco/plugins/system-calendar/icon.svg';
import remindersIcon from '@keeco/plugins/system-reminders/icon.svg';
import usageIcon from '@keeco/plugins/system-app-usage/icon.svg';
import foldersIcon from '@keeco/plugins/system-folders/icon.svg';
import motionIcon from '@keeco/plugins/system-motion/icon.svg';
import homeIcon from '@keeco/plugins/system-home/icon.svg';
import photosIcon from '@keeco/plugins/system-photos/icon.svg';
import { SpectrumIcon } from '@keeco/shared/icons/SpectrumIcon';
import weatherIcon from '@keeco/plugins/system-weather/icon.svg';
import locationIcon from '@keeco/plugins/system-location/icon.svg';
import smsIcon from '@keeco/plugins/system-sms/icon.svg';
import musicIcon from '@keeco/plugins/system-music/icon.svg';
import callsIcon from '@keeco/plugins/system-calls/icon.svg';
import actionsIcon from '@keeco/plugins/system-device-actions/icon.svg';
import settingsIcon from '@keeco/plugins/system-phone-settings/icon.svg';
import contactsIcon from '@keeco/plugins/system-contacts/icon.svg';
import notificationIcon from '@keeco/plugins/system-notification-access/icon.svg';
import {
  mobileAccess,
  mobileDeviceAccess,
  mobilePermissions,
  type MobileDeviceAction,
  type MobilePermission
} from '@keeco/contracts/mobile-device';
import { Button } from '@keeco/components/basic';
import { Disclosure } from '@keeco/components/basic/Disclosure';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';
import type { ApprovalCardOwner } from '@keeco/shared/pluginUI/permissionControl';
import {
  mobileDeviceCapabilities,
  performMobileDeviceAction
} from '@keeco/shared/api/mobileDevice';
import { DeviceReviewDialog } from '@keeco/components/mobile/DeviceReviewDialog';

const read = '允许本次读取';
const actions: Partial<Record<MobileDeviceAction, [string, string, string]>> = {
  'location.read': ['位置', locationIcon, read],
  'weather.read': ['天气', weatherIcon, read],
  'calendar.read': ['系统日历', calendarIcon, read],
  'calendars.read': ['系统日历', calendarIcon, read],
  'contacts.read': ['系统通讯录', contactsIcon, read],
  'reminders.read': ['提醒事项', remindersIcon, read],
  'albums.read': ['相册', photosIcon, read],
  'photo.fetch': ['相册', photosIcon, '在手机上预览'],
  'timer.start': ['计时器', alarmsIcon, '打开系统时钟'],
  'calendar.create': ['系统日历', calendarIcon, '添加到日历'],
  'event.create': ['系统日历', calendarIcon, '添加到日历'],
  'reminder.create': ['提醒事项', remindersIcon, '确认添加'],
  'home.set': ['家庭设备', homeIcon, '确认调节'],
  'steps.read': ['运动与健身', motionIcon, read],
  'music.read': ['音乐库', musicIcon, read],
  'media.pick': ['相册', photosIcon, '选择照片或视频'],
  'photos.read': ['相册', photosIcon, read],
  'contact.pick': ['系统通讯录', contactsIcon, '打开通讯录'],
  'bluetooth.read': ['蓝牙设备', bluetoothIcon, read],
  'usage.read': ['应用使用情况', usageIcon, read],
  'calls.read': ['通话记录', callsIcon, read],
  'sms.compose': ['短信', smsIcon, '打开短信应用'],
  'systemNotifications.read': ['系统通知', notificationIcon, read],
  'settings.set': ['手机设置', settingsIcon, '确认调整'],
  'alarm.set': ['闹钟与通知', alarmsIcon, '设置闹钟'],
  'folder.grant': ['文件夹', foldersIcon, '选择文件夹'],
  'file.share': ['系统操作', actionsIcon, '打开分享面板'],
  'share.text': ['系统操作', actionsIcon, '打开分享面板']
};

type Props = Pick<ApprovalCardOwner, 'request' | 'busy' | 'error' | 'onDecide'>;
export function DeviceActionIcon({ device }: { device: NonNullable<Props['request']['device']> }) {
  const icon = device.operation && actions[device.operation]?.[1];
  return icon ? (
    <img src={icon} width={36} height={36} alt="" />
  ) : (
    <SpectrumIcon name={device.icon} size={36} />
  );
}

export function DeviceReview(props: Props) {
  const action = props.request.device?.operation;
  const spec = action && actions[action];
  const [open, setOpen] = useState(false);
  if (!spec || !action) return null;
  const permission =
    action === 'settings.set'
      ? props.request.device?.settingsPermission
      : mobileDeviceAccess[action];
  if (!permission) return null;
  return (
    <>
      <Button
        type="link"
        className="device-settings"
        aria-haspopup="dialog"
        onClick={() => setOpen(true)}
      >
        {copy('系统权限')}
      </Button>
      {open && (
        <DevicePage
          {...props}
          operation={action}
          permission={permission}
          spec={spec}
          close={() => setOpen(false)}
        />
      )}
    </>
  );
}

function DevicePage({
  request,
  busy,
  error,
  onDecide,
  operation,
  spec,
  permission,
  close
}: Props & {
  operation: MobileDeviceAction;
  permission: MobilePermission;
  spec: [string, string, string];
  close: () => void;
}) {
  const [title, icon, confirm] = spec;
  const device = request.device!;
  const client = useQueryClient();
  const capabilities = useQuery({
    queryKey: ['mobile-device', 'capabilities'],
    queryFn: ({ signal }) => mobileDeviceCapabilities(signal)
  });
  // A browser reviewing another phone's task must never request local system permission.
  const local =
    !!capabilities.data?.includes(operation) && capabilities.data.includes('access.read');
  const access = useQuery({
    queryKey: ['mobile-device', 'access'],
    enabled: local,
    queryFn: async ({ signal }) =>
      mobileAccess.parse((await performMobileDeviceAction('access.read', {}, signal)).data).access
  });
  const refresh = () => client.invalidateQueries({ queryKey: ['mobile-device', 'access'] });
  useEffect(() => {
    if (!local) return;
    const active = () => {
      if (!document.hidden)
        void client.invalidateQueries({ queryKey: ['mobile-device', 'access'] });
    };
    document.addEventListener('visibilitychange', active);
    return () => document.removeEventListener('visibilitychange', active);
  }, [client, local]);
  const authorize = useMutation({
    mutationFn: (name: MobilePermission) =>
      performMobileDeviceAction('access.request', { permission: name }),
    onSettled: refresh
  });
  const state = local
    ? access.data?.find((row) => row.permission === permission)?.state
    : undefined;
  const blocked = state === 'unavailable';
  const needsSettings =
    capabilities.data?.includes('access.request') &&
    (state === 'denied' ||
      (state === 'not-determined' &&
        (permission === 'usage' || permission === 'notification-access')));
  const statuses = {
    granted: '已允许',
    denied: '未允许',
    limited: '部分允许',
    'not-determined': '尚未询问',
    unavailable: '此设备不支持'
  };
  const disabled =
    busy || request.unavailable || blocked || authorize.isPending || (local && access.isFetching);
  const calendarTitle =
    operation === 'calendar.create' && !needsSettings ? device.fields[0]?.value : undefined;
  const summary = needsSettings
    ? copy(permission === 'notification-access' ? '通知使用权已关闭' : '尚未允许访问')
    : calendarTitle || request.action;
  const details = calendarTitle ? device.fields.slice(1) : device.fields;
  return (
    <DeviceReviewDialog
      title={copy(title)}
      onCancel={close}
      footer={
        <Button
          block
          type="primary"
          disabled={disabled}
          loading={busy || authorize.isPending}
          onClick={() => {
            if (needsSettings) {
              authorize.mutate(permission);
              return;
            }
            onDecide('approved');
          }}
        >
          {needsSettings ? copy('打开系统设置') : (device.confirmLabel ?? copy(confirm))}
        </Button>
      }
    >
      <div className="device-action-summary">
        <img src={icon} width={72} height={72} alt="" />
        <strong dir="auto">{summary}</strong>
        <span>{request.target || request.executor || copy(title)}</span>
      </div>
      {request.reason && <p>{request.reason}</p>}
      <h3>{copy('详情')}</h3>
      <dl className="device-action-details">
        {details.map(({ label, value, masked }, index) => (
          <div key={index}>
            <dt>{label}</dt>
            <dd>
              {masked && masked !== value ? (
                <Disclosure>
                  <Disclosure.Summary aria-label={copy('核对完整号码')}>
                    <bdi dir="ltr">{masked}</bdi>
                  </Disclosure.Summary>
                  <bdi dir="ltr">{value}</bdi>
                </Disclosure>
              ) : (
                value
              )}
            </dd>
          </div>
        ))}
        {device.message && (
          <div>
            <dt>
              {copy(
                operation === 'sms.compose'
                  ? '短信正文'
                  : operation === 'alarm.set'
                    ? '标签'
                    : '内容'
              )}
            </dt>
            <dd dir="auto">{device.message}</dd>
          </div>
        )}
        {operation === 'sms.compose' && (
          <div>
            <dt>{copy('发送方式')}</dt>
            <dd>{copy('手动发送')}</dd>
          </div>
        )}
        {state && (
          <div>
            <dt>{copy(mobilePermissions[permission])}</dt>
            <dd>{copy(statuses[state])}</dd>
          </div>
        )}
        {needsSettings && operation === 'systemNotifications.read' && (
          <div>
            <dt>{copy('当前请求')}</dt>
            <dd>{copy('已暂停')}</dd>
          </div>
        )}
      </dl>
      <p className="device-action-note">
        <Info aria-hidden size={19} />
        <span>
          {needsSettings
            ? copy('请在系统设置中为 KeeCo 开启权限，返回后再确认这次请求。')
            : device.hint}
        </span>
      </p>
      {(error || authorize.isError || authorize.data?.status === 'failed') && (
        <StatusNotice tone="error" role="alert">
          {error || copy('未能打开系统设置，请在手机设置中检查权限。')}
        </StatusNotice>
      )}
    </DeviceReviewDialog>
  );
}
