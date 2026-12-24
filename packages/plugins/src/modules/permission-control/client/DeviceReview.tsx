import { useEffect, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Info } from 'lucide-react';
import { devicePaths, deviceOwners } from '@keeco/plugins/composition/system-ui';
import type { Reviews, Review } from '@keeco/plugins/libraries/devices/reviews';
import { SpectrumIcon } from '@keeco/shared/icons/SpectrumIcon';
import {
  mobileAccess,
  mobilePermissions,
  permissionsForDeviceActions,
  type MobileDeviceAction,
  type MobilePermission
} from '@keeco/contracts/mobile-device';
import { Button } from '@keeco/components/basic';
import { Disclosure } from '@keeco/components/basic/Disclosure';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { permissionStatus } from '@keeco/shared/pluginUI/devicePermission';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';
import { androidPresentation } from '@keeco/shared/host/mobilePresentation';
import type { ApprovalCardOwner } from '@keeco/shared/pluginUI/permissionControl';
import {
  mobileDeviceCapabilities,
  performMobileDeviceAction
} from '@keeco/shared/api/mobileDevice';
import { DeviceReviewDialog } from '@keeco/components/mobile/DeviceReviewDialog';

type ReviewSpec = NonNullable<Review['permission']>;
const icons = import.meta.glob<string>('../../system/{android,ios}/*/icon.svg', {
  import: 'default',
  eager: true
});
const reviews = import.meta.glob<Reviews>('../../system/{android,ios}/*/client/review.tsx', {
  import: 'default',
  eager: true
});

function presentation(operation: MobileDeviceAction) {
  const primary = androidPresentation() ? deviceOwners.android : deviceOwners.ios;
  // Historical conversations can include operations unique to the other platform.
  const owner =
    primary[operation] ?? deviceOwners.android[operation] ?? deviceOwners.ios[operation];
  const path = owner && devicePaths[owner];
  if (!path) return;
  const root = '../../system/' + path;
  return {
    icon: icons[root + '/icon.svg'],
    spec: reviews[root + '/client/review.tsx']?.[operation]?.permission
  };
}

type Props = Pick<ApprovalCardOwner, 'request' | 'busy' | 'error' | 'onDecide'>;
export function DeviceActionIcon({ device }: { device: NonNullable<Props['request']['device']> }) {
  const operation = device.operation;
  const icon = operation && presentation(operation)?.icon;
  return icon ? (
    <img src={icon} width={36} height={36} alt="" />
  ) : (
    <SpectrumIcon name={device.icon} size={36} />
  );
}

export function DeviceReview(props: Props) {
  const action = props.request.device?.operation;
  const spec = action && presentation(action)?.spec;
  const [open, setOpen] = useState(false);
  if (!spec || !action) return null;
  const setting = props.request.device?.settingsPermission;
  const permissions =
    action === 'settings.set'
      ? setting
        ? [setting]
        : []
      : permissionsForDeviceActions(
          [action],
          androidPresentation(),
          props.request.device?.captureKind
        );
  if (!permissions.length) return null;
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
          permissions={permissions}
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
  permissions,
  close
}: Props & {
  operation: MobileDeviceAction;
  permissions: readonly MobilePermission[];
  spec: ReviewSpec;
  close: () => void;
}) {
  const { title, confirm = '允许本次读取', detail, whenPermissionMissing } = spec;
  const icon = presentation(operation)?.icon;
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
  const rows = local
    ? (access.data?.filter((row) => permissions.includes(row.permission)) ?? [])
    : [];
  const incomplete =
    capabilities.isError || access.isError || !local || rows.length < permissions.length;
  const blocked = rows.some((row) => row.state === 'unavailable');
  const needsSettings = capabilities.data?.includes('access.request')
    ? rows.find(
        ({ state, permission }) =>
          state === 'denied' ||
          (state === 'not-determined' &&
            (permission === 'usage' || permission === 'notification-access'))
      )?.permission
    : undefined;
  const disabled =
    busy ||
    request.unavailable ||
    blocked ||
    incomplete ||
    authorize.isPending ||
    capabilities.isFetching ||
    access.isFetching;
  const heading =
    spec.headingFromFirstField && !needsSettings ? device.fields[0]?.value : undefined;
  const summary = needsSettings
    ? copy(needsSettings === 'notification-access' ? '通知使用权已关闭' : '尚未允许访问')
    : heading || request.action;
  const details = heading ? device.fields.slice(1) : device.fields;
  return (
    <DeviceReviewDialog
      title={copy(title)}
      onCancel={close}
      cancelText={copy('返回')}
      footer={
        <Button
          block
          type="primary"
          disabled={disabled}
          loading={busy || authorize.isPending}
          onClick={() => {
            if (needsSettings) {
              authorize.mutate(needsSettings);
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
        {icon && <img src={icon} width={44} height={44} alt="" />}
        <strong dir="auto">{summary}</strong>
        <span>{request.target || request.executor || copy(title)}</span>
      </div>
      {request.reason && <p>{request.reason}</p>}
      {incomplete && !capabilities.isFetching && !access.isFetching && (
        <StatusNotice tone="warning">
          {copy('系统权限待核实')}
          <Button
            type="link"
            onClick={() => {
              void capabilities.refetch();
              if (local) void access.refetch();
            }}
          >
            {copy('重试')}
          </Button>
        </StatusNotice>
      )}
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
            <dt>{copy(spec.messageLabel ?? '内容')}</dt>
            <dd dir="auto">{device.message}</dd>
          </div>
        )}
        {detail && (
          <div>
            <dt>{copy(detail[0])}</dt>
            <dd>{copy(detail[1])}</dd>
          </div>
        )}
        {rows.map((row) => (
          <div key={row.permission}>
            <dt>{copy(mobilePermissions[row.permission])}</dt>
            <dd>{permissionStatus(row)}</dd>
          </div>
        ))}
        {needsSettings && whenPermissionMissing && (
          <div>
            <dt>{copy(whenPermissionMissing[0])}</dt>
            <dd>{copy(whenPermissionMissing[1])}</dd>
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
