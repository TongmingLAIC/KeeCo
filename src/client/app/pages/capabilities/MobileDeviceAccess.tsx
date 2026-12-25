import type { ReceiptFact } from '@keeco/shared/pluginUI/deviceReceipt';
import { deviceOwner } from '@keeco/shared/pluginUI/devicePresentations';
import { findDeviceReceipt } from '../../plugins/deviceReceipts';
import { DeviceSettingsSurface } from '../../plugins/deviceSettings';
import { Fragment, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { marketPluginsPath } from '@keeco/shared/menu/marketRoutes';
import { capabilityHref } from './capabilityNavigation';
import { storedBuiltinPackageName } from '@keeco/contracts';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { androidPresentation } from '@keeco/shared/host/mobilePresentation';
import { permissionStatus } from '@keeco/shared/pluginUI/devicePermission';
import { deviceOutcome } from '../../plugins/deviceApproval';
import {
  mobileAccess,
  mobileMinimumLevel,
  mobilePermissionState,
  mobileAccessRecord,
  mobileAppRecord,
  mobileCalendarList,
  permissionsForDeviceActions,
  mobileTrackedActions,
  mobileDeviceActions,
  mobileDeviceReads,
  mobileDeviceLabels,
  mobileDeviceScoped,
  mobileDeviceScopes,
  mobileFileOperationScopes,
  mobilePermissions,
  mobileDevicePluginOrigins,
  type MobileOperationReceipt,
  type MobileDeviceAction,
  type MobileDeviceScoped,
  type MobilePermission
} from '@keeco/contracts/mobile-device';
import { Button, Checkbox, Segmented, Switch } from '@keeco/components/basic';
import { Disclosure } from '@keeco/components/basic/Disclosure';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { BottomSheet } from '@keeco/components/mobile/BottomSheet';
import {
  deviceOperationFailure,
  describeMobileDevice,
  performMobileDeviceAction
} from '@keeco/shared/api/mobileDevice';
import { interfaceCopy as copy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { useAuth } from '@keeco/shared/auth';
import { authSubjectId } from '@keeco/shared/auth/subject';
import type { PluginPackage } from '../pluginLibraryPresentation';
import type { CatalogInstall } from '../capabilityInventory';
import './MobileDeviceAccess.css';

type Scope = Record<string, unknown>;
const levelNames = { add: '仅添加', read: '仅读取', approximate: '大致位置' } as const;
const expandedLevels = { read: '读取', write: '写入', precise: '精确位置' } as const;
const expansionButtons = {
  read: '申请写入权限',
  write: '申请读取权限',
  approximate: '申请精确位置'
} as const;
function permissionOptions(permission: MobilePermission) {
  const level = mobileMinimumLevel(androidPresentation() ? 'android' : 'ios', permission);
  if (!level) return;
  const [hint, extra, description] =
    level === 'add'
      ? permission === 'photos'
        ? ['保存新照片，不读取相册。', '读取已有照片', '查找和保存照片。']
        : ['添加日程，不读取日历。', '读取已有日程', '查看、添加或修改日程。']
      : level === 'approximate'
        ? ['无需提供精确坐标。', '精确定位', '需要更具体的位置时使用。']
        : permission === 'contacts'
          ? ['查看联系人，不申请写入。', '编辑联系人', '查看、添加或修改联系人。']
          : ['查看日程，不申请写入。', '编辑日程', '查看、添加或修改日程。'];
  return {
    hint,
    extra,
    description,
    minimum: levelNames[level],
    wider: level === 'approximate' ? '精确位置' : '申请读写'
  };
}
const windows = [
  [7, '7 天'],
  [30, '30 天'],
  [90, '90 天'],
  [0, '不限']
] as const;

function unique<T>(values: (T | undefined)[]) {
  return [...new Set(values.filter((value): value is T => value !== undefined))];
}
const message = (error: unknown) =>
  error instanceof Error ? error.message : copy('手机操作未完成，请重试。');

export function deviceActionsOf(pkg: PluginPackage): MobileDeviceAction[] {
  return unique(
    (pkg.declaredCapabilities ?? []).map(
      (capability) =>
        capability.permissions.find((permission) => permission.resourceType === 'device')?.action
    )
  ).filter((action): action is MobileDeviceAction => Object.hasOwn(mobileDeviceActions, action));
}

/** Host-owned controls of a system data plugin: the system permission behind it and how far the
 * person lets it read. Both come from the plugin's declared device operations. */
export function MobileDeviceAccess({
  pkg,
  row,
  busy
}: {
  pkg: PluginPackage;
  row?: CatalogInstall;
  busy?: boolean;
}) {
  const client = useQueryClient();
  const { user } = useAuth();
  const subject = authSubjectId(user);
  const actions = deviceActionsOf(pkg);
  const domains = unique(actions.map((action) => mobileDeviceScoped[action]));
  const tracksOperations = actions.some((action) => mobileTrackedActions.includes(action));
  const supported = useQuery({
    staleTime: 0,
    queryKey: [
      'mobile-device',
      'settings-capabilities',
      subject,
      row?.installation.id,
      row?.installation.controlVersion
    ],
    queryFn: ({ signal }) => describeMobileDevice(signal),
    enabled: actions.length > 0
  });
  const can = (action: MobileDeviceAction) =>
    supported.isSuccess && supported.data.actions.includes(action);

  const permissions = permissionsForDeviceActions(actions.filter(can), androidPresentation());
  const access = useQuery({
    staleTime: 0,
    queryKey: ['mobile-device', 'access', subject],
    enabled: permissions.length > 0 && can('access.read'),
    queryFn: async ({ signal }) =>
      mobileAccess.parse((await performMobileDeviceAction('access.read', {}, signal)).data).access
  });
  // The person may have changed a permission in system settings while away.
  useEffect(() => {
    const returned = () => {
      if (!document.hidden) {
        void client.invalidateQueries({ queryKey: ['mobile-device', 'access'] });
        void client.invalidateQueries({ queryKey: ['mobile-device', 'settings-capabilities'] });
        void client.invalidateQueries({ queryKey: ['mobile-device', 'accesses'] });
      }
    };
    document.addEventListener('visibilitychange', returned);
    return () => document.removeEventListener('visibilitychange', returned);
  }, [client]);
  const request = useMutation({
    mutationFn: (
      request:
        | {
            permission: MobilePermission;
            action?: 'access.minimum' | 'access.request' | 'access.select';
          }
        | {
            action: 'access.expand';
            input: ReturnType<(typeof mobileDeviceActions)['access.expand']['parse']>;
          }
    ) =>
      request.action === 'access.expand'
        ? performMobileDeviceAction(request.action, request.input)
        : performMobileDeviceAction(request.action ?? 'access.request', {
            permission: request.permission
          }),
    onSettled: () =>
      Promise.all([
        client.invalidateQueries({ queryKey: ['mobile-device', 'access'] }),
        client.invalidateQueries({ queryKey: ['mobile-device', 'accesses'] }),
        client.invalidateQueries({ queryKey: ['mobile-device', 'settings-capabilities'] })
      ])
  });
  const rows = (can('access.read') && !access.isError ? (access.data ?? []) : []).filter((row) =>
    permissions.includes(row.permission)
  );
  const missing = permissions.length > rows.length && !access.isFetching;
  const permissionsPlugin = deviceOwner(androidPresentation() ? 'android' : 'ios', 'access.read');
  const calendar = rows.find((row) => row.permission === 'calendar');
  const scoped = can('scope.read')
    ? domains.filter(
        (domain) =>
          domain !== 'calendar' ||
          !calendar ||
          calendar.state === 'granted' ||
          (calendar.state === 'limited' &&
            calendar.limitedTo !== 'add' &&
            calendar.limitedTo !== 'write')
      )
    : [];
  return (
    <>
      {permissions.length > 0 && (
        <section className="mobile-plugin-members mobile-device-access">
          <h3>{copy('系统授权')}</h3>
          {missing && (
            <StatusNotice tone="warning">
              {copy('系统权限待核实')}
              {can('access.read') ? (
                <Button type="link" onClick={() => void access.refetch()}>
                  {copy('重试')}
                </Button>
              ) : (
                permissionsPlugin &&
                pkg.packageKey !== permissionsPlugin && (
                  <Link
                    to={capabilityHref(
                      new URLSearchParams(),
                      { plugin: permissionsPlugin },
                      marketPluginsPath
                    )}
                  >
                    {copy('查看设备状态与权限插件')}
                  </Link>
                )
              )}
            </StatusNotice>
          )}
          <div className="mobile-directory-facts mobile-plugin-facts">
            {rows.map((row) => {
              const { permission, state, canSelect } = row;
              const options =
                row.canRequestMinimum && can('access.minimum')
                  ? permissionOptions(permission)
                  : undefined;
              if (options)
                return (
                  <Fragment key={permission}>
                    <div className="mobile-device-selection">
                      <span>
                        {copy(mobilePermissions[permission])}
                        <small>{copy(options.hint)}</small>
                      </span>
                      <Button
                        htmlType="button"
                        type="primary"
                        disabled={request.isPending || access.isFetching}
                        onClick={() => request.mutate({ permission, action: 'access.minimum' })}
                      >
                        {copy(options.minimum)}
                      </Button>
                    </div>
                    {can('access.request') && (
                      <div className="mobile-device-selection">
                        <span>
                          {copy(options.extra)}
                          <small>{copy(options.description)}</small>
                        </span>
                        <Button
                          htmlType="button"
                          type="default"
                          disabled={request.isPending || access.isFetching}
                          onClick={() => request.mutate({ permission })}
                        >
                          {copy(options.wider)}
                        </Button>
                      </div>
                    )}
                  </Fragment>
                );
              const expand =
                androidPresentation() && row.canExpand && can('access.expand')
                  ? mobileDeviceActions['access.expand'].safeParse({
                      permission,
                      from: row.limitedTo
                    }).data
                  : undefined;
              const allowed = state === 'granted' || state === 'limited';
              const contacts = permission === 'contacts' && !androidPresentation();
              return (
                <Fragment key={permission}>
                  <div>
                    <span>
                      {copy(mobilePermissions[permission])}
                      <small data-state={state}>{permissionStatus(row)}</small>
                    </span>
                    {state !== 'unavailable' && can('access.request') && (
                      <Button
                        htmlType="button"
                        type={allowed ? 'default' : 'primary'}
                        disabled={request.isPending || access.isFetching}
                        onClick={() => request.mutate({ permission })}
                      >
                        {copy(
                          allowed
                            ? '在系统设置中管理'
                            : state === 'denied'
                              ? '打开系统设置'
                              : (permissionOptions(permission)?.wider ?? '允许访问')
                        )}
                      </Button>
                    )}
                  </div>
                  {expand && (
                    <div className="mobile-device-selection">
                      <span>
                        {copy(
                          expand.from === 'approximate'
                            ? '精确定位'
                            : expand.from === 'write'
                              ? permission === 'contacts'
                                ? '查看联系人'
                                : '查看日程'
                              : permission === 'contacts'
                                ? '编辑联系人'
                                : '编辑日程'
                        )}
                        <small>{copy('Android 可能直接授予权限，无需再次确认。')}</small>
                      </span>
                      <Button
                        htmlType="button"
                        type="primary"
                        disabled={request.isPending || access.isFetching}
                        onClick={() => request.mutate({ action: 'access.expand', input: expand })}
                      >
                        {copy(expansionButtons[expand.from])}
                      </Button>
                    </div>
                  )}
                  {state === 'limited' &&
                    canSelect &&
                    (permission === 'photos' || contacts) &&
                    can('access.select') && (
                      <div className="mobile-device-selection">
                        <span>
                          {copy(contacts ? '可访问的联系人' : '可访问的照片和视频')}
                          <small>
                            {copy(
                              contacts
                                ? '在系统选择器中调整可访问的联系人。'
                                : androidPresentation()
                                  ? '系统也可能提供允许全部访问的选项。'
                                  : '在系统选择器中添加或移除项目。'
                            )}
                          </small>
                        </span>
                        <Button
                          htmlType="button"
                          type="primary"
                          disabled={request.isPending || access.isFetching}
                          onClick={() => request.mutate({ permission, action: 'access.select' })}
                        >
                          {copy(contacts ? '选择联系人' : '重新选择')}
                        </Button>
                      </div>
                    )}
                </Fragment>
              );
            })}
          </div>
          {request.isError && <StatusNotice tone="error">{message(request.error)}</StatusNotice>}
        </section>
      )}
      {scoped.length > 0 && (
        <section className="mobile-plugin-members mobile-device-access">
          <h3>{copy('读取范围')}</h3>
          <div className="mobile-directory-facts mobile-plugin-facts">
            {scoped.map((domain) => (
              <ScopeRows
                key={subject + ':' + domain}
                domain={domain}
                listable={can(domain === 'notifications' ? 'apps.read' : 'calendars.read')}
                subscribable={can('signals.read') && supported.data?.signalInboxActive !== false}
                sourceGranted={rows.some(
                  ({ permission, state }) =>
                    permission === (domain === 'notifications' ? 'notification-access' : domain) &&
                    state === 'granted'
                )}
                paused={
                  (domain === 'sms' || domain === 'calls') &&
                  supported.data?.communicationSignalsPaused === true
                }
              />
            ))}
          </div>
          <p className="mobile-device-access-note">
            {copy('智能体只能在这个范围之内读取，不能自行放宽。')}
          </p>
        </section>
      )}
      {row && actions.length > 0 && (
        <DeviceSettingsSurface
          pkg={pkg}
          row={row}
          busy={!!busy}
          actions={actions}
          can={can}
          checking={supported.isFetching}
          retry={() => void supported.refetch()}
        />
      )}
      {tracksOperations && can('accesses.read') && (
        <RecentAccess
          actions={actions}
          packageKey={pkg.packageKey}
          domains={domains}
          permissions={permissions}
        />
      )}
    </>
  );
}

const outcomes = {
  opened: '已打开系统界面',
  cancelled: '已取消',
  failed: '未完成',
  completed: '已完成'
} as const;

const rangeNames = {
  calendar: '日历读取范围',
  notifications: '通知读取范围',
  sms: '短信读取范围',
  calls: '通话记录读取范围',
  recipients: '可接收个人数据的模型',
  location: '位置精度'
} as const;

function rangeName(scope: Scope) {
  return typeof scope.domain === 'string' && Object.hasOwn(rangeNames, scope.domain)
    ? copy(rangeNames[scope.domain as MobileDeviceScoped])
    : undefined;
}

function rangeValue(value: unknown) {
  if (!value || typeof value !== 'object') return;
  const { domain, selectedCount, days, approximate, subscribed, serviceOnly } = value as Scope;
  const count =
    typeof selectedCount === 'number' &&
    Number.isSafeInteger(selectedCount) &&
    selectedCount >= 0 &&
    selectedCount <= 100
      ? selectedCount
      : undefined;
  if (domain === 'location' && typeof approximate === 'boolean')
    return copy(approximate ? '大致' : '精确');
  if (domain === 'calendar')
    return selectedCount === 'all'
      ? copy('全部日历')
      : count !== undefined
        ? copy('已选 {{count}} 个日历', { count })
        : undefined;
  if (domain === 'recipients')
    return selectedCount === 'all'
      ? copy('任何模型都可以接收')
      : count !== undefined
        ? copy('已选 {{count}} 个模型', { count })
        : undefined;
  if (typeof subscribed !== 'boolean') return;
  if (domain === 'notifications' && count !== undefined)
    return [
      copy('已选 {{count}} 个应用', { count }),
      copy(subscribed ? '接收新通知' : '不接收新通知')
    ].join(' · ');
  if (domain !== 'sms' && domain !== 'calls') return;
  const window =
    days === undefined
      ? copy('不限')
      : typeof days === 'number' && Number.isSafeInteger(days) && days > 0 && days <= 3650
        ? copy('最近 {{count}} 天', { count: days })
        : undefined;
  if (!window) return;
  const parts = [window];
  if (domain === 'sms') parts.push(copy(serviceOnly ? '只读服务类号码' : '全部号码'));
  parts.push(copy(subscribed ? '接收新内容' : '不接收新内容'));
  return parts.join(' · ');
}

function permissionName(scope: Scope) {
  return typeof scope.permission === 'string' && Object.hasOwn(mobilePermissions, scope.permission)
    ? copy(mobilePermissions[scope.permission as MobilePermission])
    : undefined;
}

function receiptStatus(action: string, receipt: MobileOperationReceipt) {
  if (action === 'scope.write' && receipt.status === 'completed') return copy('已更新');
  if (receipt.status === 'opened' && action.endsWith('.settings')) return copy('已打开系统设置');
  return copy(outcomes[receipt.status]);
}

const scopeLabels = {
  'selected-file': '在系统选择器中选取的内容',
  attachment: '指定的附件',
  'public-download': '公开 HTTPS 直链和系统下载目录',
  'own-downloads': '本账户在此设备上发起的下载',
  'own-download': '本账户指定的下载任务',
  'own-print-jobs': '本账户在此设备上提交的打印任务',
  'own-print-job': '本账户指定的打印任务',
  'selected-folder': '系统选择器中的单个文件夹',
  'folder-grants': '已授权的文件夹列表',
  'granted-folder': '指定的已授权文件夹',
  'granted-file': '已授权文件夹中的单个文件',
  'shared-text': '本次分享的文字',
  'incoming-share': '其他应用分享给 KeeCo 的内容'
} satisfies Record<
  (typeof mobileFileOperationScopes)[keyof typeof mobileFileOperationScopes],
  string
>;

function OperationDetails({
  facts,
  receipt,
  action,
  scope
}: {
  facts?: ReceiptFact[];
  receipt: MobileOperationReceipt;
  action: string;
  scope: Record<string, unknown>;
}) {
  const { resource } = scope;
  const { component, source } = receipt;
  const before = action === 'scope.write' ? rangeValue(scope.previous) : undefined;
  const after = action === 'scope.write' ? rangeValue(scope) : undefined;
  const requestedPermission =
    action === 'access.request' ||
    action === 'access.select' ||
    action === 'access.minimum' ||
    action === 'access.expand'
      ? permissionName(scope)
      : undefined;
  const requestedLevel =
    action === 'access.minimum' &&
    typeof scope.requestedLevel === 'string' &&
    Object.hasOwn(levelNames, scope.requestedLevel)
      ? levelNames[scope.requestedLevel as keyof typeof levelNames]
      : action === 'access.expand' &&
          typeof scope.requestedLevel === 'string' &&
          Object.hasOwn(expandedLevels, scope.requestedLevel)
        ? expandedLevels[scope.requestedLevel as keyof typeof expandedLevels]
        : undefined;
  const actual =
    requestedPermission &&
    mobilePermissionState.safeParse({
      permission: scope.permission,
      state: scope.state,
      limitedTo: scope.limitedTo
    });
  const system = { ios: 'iOS', android: 'Android', mobile: copy('手机') }[receipt.platform];
  const label =
    source.kind === 'manual'
      ? '手动操作'
      : source.approvedInKeeCo
        ? '任务 · 已在 KeeCo 确认'
        : source.agentRead
          ? '任务 · 智能体直接查询'
          : '任务';
  return (
    <Disclosure className="mobile-device-receipt">
      <Disclosure.Summary>
        {system} · {copy(label)} · {copy('查看详情')}
      </Disclosure.Summary>
      <dl>
        {receipt.status === 'failed' && receipt.failureCode && (
          <>
            <dt>{copy('失败原因')}</dt>
            <dd>
              {deviceOutcome?.('device.' + action, {
                status: 'failed',
                code: receipt.failureCode
              }) ??
                deviceOperationFailure(receipt.failureCode, action) ??
                copy('操作失败')}
            </dd>
          </>
        )}
        {facts?.map(([label, value]) => (
          <Fragment key={label}>
            <dt>{copy(label)}</dt>
            <dd>{value}</dd>
          </Fragment>
        ))}
        {before && after && receipt.status === 'completed' && (
          <>
            <dt>{copy('变更前')}</dt>
            <dd>{before}</dd>
            <dt>{copy('变更后')}</dt>
            <dd>{after}</dd>
          </>
        )}
        {requestedPermission && (
          <>
            <dt>{copy('系统授权')}</dt>
            <dd>{requestedPermission}</dd>
            {requestedLevel && (
              <>
                <dt>{copy('申请范围')}</dt>
                <dd>{copy(requestedLevel)}</dd>
              </>
            )}
            {actual && actual.success && (
              <>
                <dt>{copy('实际授权')}</dt>
                <dd>{permissionStatus(actual.data)}</dd>
              </>
            )}
          </>
        )}
        {typeof resource === 'string' && Object.hasOwn(scopeLabels, resource) && (
          <>
            <dt>{copy('访问范围')}</dt>
            <dd>{copy(scopeLabels[resource as keyof typeof scopeLabels])}</dd>
          </>
        )}
        <dt>{copy('插件')}</dt>
        <dd>{component.packageKey}</dd>
        <dt>{copy('安装 ID')}</dt>
        <dd>{component.installationId}</dd>
        <dt>{copy('包摘要')}</dt>
        <dd className="mobile-device-digest">{component.packageDigest}</dd>
        <dt>{copy('设备 ID')}</dt>
        <dd>{receipt.deviceId}</dd>
        {source.kind === 'run' && (
          <>
            <dt>{copy('任务 ID')}</dt>
            <dd>{source.runId}</dd>
            {source.callId && (
              <>
                <dt>{copy('调用 ID')}</dt>
                <dd>{source.callId}</dd>
              </>
            )}
          </>
        )}
        <dt>
          {copy(
            receipt.jobState && receipt.jobRef === receipt.requestId
              ? '操作 ID（任务编号）'
              : '操作 ID'
          )}
        </dt>
        <dd>{receipt.requestId}</dd>
        {receipt.jobRef && receipt.jobRef !== receipt.requestId && (
          <>
            <dt>{copy('关联任务编号')}</dt>
            <dd>{receipt.jobRef}</dd>
          </>
        )}
      </dl>
    </Disclosure>
  );
}

export function RecentAccess({
  actions,
  packageKey,
  domains = [],
  permissions = []
}: {
  actions: MobileDeviceAction[];
  packageKey?: string;
  domains?: MobileDeviceScoped[];
  permissions?: MobilePermission[];
}) {
  const language = useInterfaceLanguage();
  const { user } = useAuth();
  const recent = useQuery({
    staleTime: 0,
    gcTime: 0,
    queryKey: [
      'mobile-device',
      'accesses',
      authSubjectId(user),
      actions,
      domains,
      permissions,
      packageKey
    ],
    enabled: actions.length > 0,
    queryFn: async ({ signal }) => {
      const requested = unique(actions);
      const records = [];
      const limit = 20;
      // Older bridges accept up to 128 action names. Merge with the log's (at, id) ordering.
      for (let start = 0; start < requested.length; start += 128) {
        signal.throwIfAborted();
        const result = await performMobileDeviceAction(
          'accesses.read',
          { actions: requested.slice(start, start + 128), limit },
          signal
        );
        signal.throwIfAborted();
        if (result.status !== 'completed') throw new Error('device_access_unavailable');
        records.push(...mobileAccessRecord.array().parse(result.records));
      }
      // The permission plugin executed these changes. Show only the changes belonging to
      // this data source without displacing its own records with unrelated settings.
      const related: MobileDeviceAction[] = [];
      if (domains.length && !requested.includes('scope.write')) related.push('scope.write');
      if (permissions.length && !requested.includes('access.request'))
        related.push('access.request');
      if (
        permissions.some((permission) => permissionOptions(permission)) &&
        !requested.includes('access.minimum')
      )
        related.push('access.minimum');
      if (
        androidPresentation() &&
        permissions.some((permission) => permissionOptions(permission)) &&
        !requested.includes('access.expand')
      )
        related.push('access.expand');
      if (
        permissions.some(
          (permission) =>
            permission === 'photos' || (permission === 'contacts' && !androidPresentation())
        ) &&
        !requested.includes('access.select')
      )
        related.push('access.select');
      if (related.length) {
        const history = await performMobileDeviceAction(
          'accesses.read',
          { actions: related, limit: 100 },
          signal
        );
        signal.throwIfAborted();
        if (history.status !== 'completed') throw new Error('device_access_unavailable');
        for (const record of mobileAccessRecord.array().parse(history.records)) {
          const { action, receipt, scope } = record;
          if (!receipt || !related.some((item) => item === action)) continue;
          const system = androidPresentation() ? 'android' : 'ios';
          if (
            receipt.component.packageKey !== deviceOwner(system, action as MobileDeviceAction) ||
            (receipt.platform !== 'mobile' && receipt.platform !== system)
          )
            continue;
          if (
            action === 'scope.write'
              ? domains.some((domain) => scope.domain === domain)
              : permissions.some((name) => scope.permission === name)
          )
            records.push(record);
        }
      }
      return records
        .sort((a, b) => Date.parse(b.at) - Date.parse(a.at) || b.ref.localeCompare(a.ref))
        .slice(0, limit);
    }
  });
  if (recent.isError)
    return (
      <StatusNotice tone="error">
        {copy('无法读取最近访问。')}
        <Button htmlType="button" onClick={() => void recent.refetch()}>
          {copy('重试')}
        </Button>
      </StatusNotice>
    );
  // Show the original installation binding on receipts issued before the platform split.
  const current = packageKey?.match(/^@keeco\/plugins\/((ios|android)-[a-z0-9-]+)$/u);
  const previous =
    current?.[1] && Object.hasOwn(mobileDevicePluginOrigins, current[1])
      ? mobileDevicePluginOrigins[current[1] as keyof typeof mobileDevicePluginOrigins]
      : undefined;
  const records = recent.data?.filter(({ action, receipt }) => {
    if (!packageKey || !receipt || receipt.component.packageKey === packageKey) return true;
    if (
      !actions.some((item) => item === action) &&
      (action === 'scope.write' ||
        action === 'access.request' ||
        action === 'access.select' ||
        action === 'access.minimum' ||
        action === 'access.expand')
    )
      return true;
    if (!previous || (receipt.platform !== 'mobile' && current?.[2] !== receipt.platform))
      return false;
    return (
      actions.some((item) => item === action) &&
      storedBuiltinPackageName(receipt.component.packageKey) === '@keeco/plugins/' + previous
    );
  });
  if (!records?.length) return null;
  const time = new Intl.DateTimeFormat(language, { dateStyle: 'short', timeStyle: 'short' });
  return (
    <section className="mobile-plugin-members mobile-device-access">
      <h3>{copy('最近访问')}</h3>
      <div className="mobile-directory-facts mobile-plugin-facts">
        {records.map((record) => {
          const { action, receipt, scope, count } = record;
          const render = receipt && findDeviceReceipt(action, receipt.platform);
          const view =
            receipt &&
            render?.({
              action,
              scope,
              count,
              status: receipt.status,
              platform: receipt.platform,
              failureCode: receipt.failureCode,
              jobState: receipt.jobState
            });
          return (
            <div key={record.ref}>
              <span>
                {(action === 'scope.write' && rangeName(scope)) ||
                  copy(
                    Object.hasOwn(mobileDeviceLabels, action)
                      ? mobileDeviceLabels[action as MobileDeviceAction]
                      : '其他设备操作'
                  )}
                <small>{time.format(new Date(record.at))}</small>
              </span>
              <strong>
                {receipt && (view?.status ?? receiptStatus(action, receipt))}
                {count > 1 &&
                  view?.count === 'files' &&
                  ' · ' + copy('{{count}} 个文件', { count })}
                {(!receipt ||
                  (receipt.status === 'completed' &&
                    !receipt.jobState &&
                    scope.countOnly !== true &&
                    (Object.hasOwn(mobileDeviceReads, action) || view?.count === 'records'))) && (
                  <>
                    {receipt && ' · '}
                    {copy(record.truncated ? '{{count}} 条，还有更多' : '{{count}} 条', {
                      count
                    })}
                  </>
                )}
              </strong>
              {receipt && (
                <OperationDetails
                  facts={view?.facts}
                  receipt={receipt}
                  action={action}
                  scope={scope}
                />
              )}
            </div>
          );
        })}
      </div>
      <p className="mobile-device-access-note">
        {copy('记录操作结果和读取数量，不保存文件内容或分享正文。')}
      </p>
    </section>
  );
}

const arrivals = {
  sms: ['新短信到达时收下', '短信在本机待收，读取后移出队列。任务记录可能保留已读取的内容。'],
  calls: ['有未接来电时收下', '未接来电在本机待收，读取后移出队列。任务记录可能保留来电信息。'],
  notifications: [
    '新通知到达时收下',
    '所选应用的通知在本机待收，读取后移出队列。任务记录可能保留通知内容。'
  ]
} as const;

function ScopeRows({
  domain,
  listable,
  sourceGranted,
  paused,
  subscribable
}: {
  domain: MobileDeviceScoped;
  listable: boolean;
  sourceGranted: boolean;
  paused: boolean;
  subscribable: boolean;
}) {
  const client = useQueryClient();
  const { user } = useAuth();
  const key = ['mobile-device', 'scope', authSubjectId(user), domain];
  const parse = (data: unknown) =>
    mobileDeviceScopes[domain].parse((data as { scope?: unknown } | undefined)?.scope) as Scope;
  const scope = useQuery({
    staleTime: 0,
    gcTime: 0,
    queryKey: key,
    queryFn: async ({ signal }) =>
      parse((await performMobileDeviceAction('scope.read', { domain }, signal)).data)
  });
  const save = useMutation({
    mutationFn: async (next: Scope) =>
      parse((await performMobileDeviceAction('scope.write', { domain, scope: next })).data),
    onSuccess: (saved) => {
      client.setQueryData(key, saved);
      void client.invalidateQueries({ queryKey: ['mobile-device', 'accesses'] });
    },
    onError: (error) => {
      if (error.cause === 'communication_signals_paused')
        void client.invalidateQueries({ queryKey: ['mobile-device', 'settings-capabilities'] });
    }
  });
  const [choosing, setChoosing] = useState(false);
  if (!scope.data)
    return scope.isError ? (
      <div>
        <StatusNotice tone="error">{message(scope.error)}</StatusNotice>
      </div>
    ) : null;
  const value = scope.data;
  const busy = save.isPending;
  const set = (change: Scope) => {
    const next = { ...value, ...change };
    for (const name of Object.keys(next)) if (next[name] === undefined) delete next[name];
    save.mutate(next);
  };
  const calendars = Array.isArray(value.calendars) ? (value.calendars as string[]) : undefined;
  const apps = Array.isArray(value.apps) ? (value.apps as string[]) : [];
  const arrival =
    (subscribable || value.subscribed === true) &&
    Object.hasOwn(arrivals, domain) &&
    arrivals[domain as 'sms'];
  const missingApps = domain === 'notifications' && apps.length === 0;
  const signalsPlugin = deviceOwner('android', 'signals.read');
  const arrivalHint = !subscribable
    ? '新内容接收已暂停，仍可在这里取消订阅。'
    : !sourceGranted
      ? value.subscribed === true
        ? '接收已暂停。系统授权后恢复，仍可在这里取消订阅。'
        : '请先核对上方的系统授权。'
      : missingApps
        ? '请先选择可读取的应用。'
        : arrival && arrival[1];
  return (
    <>
      {(domain === 'sms' || domain === 'calls') && (
        <div>
          <span>{copy(domain === 'sms' ? '短信回看时间' : '通话记录回看时间')}</span>
          <Segmented
            disabled={busy}
            value={typeof value.days === 'number' ? value.days : 0}
            options={windows.map(([days, label]) => ({ value: days, label: copy(label) }))}
            onChange={(days) => set({ days: days || undefined })}
          />
        </div>
      )}
      {domain === 'sms' && (
        <div>
          <span>
            {copy('只读服务类号码')}
            <small>
              {copy('仅匹配部分 106 服务号和常用客服短号。按号码格式筛选，无法验证发件人身份。')}
            </small>
          </span>
          <Switch
            aria-label={copy('只读服务类号码')}
            disabled={busy}
            checked={value.serviceOnly === true}
            onChange={(serviceOnly) => set({ serviceOnly })}
          />
        </div>
      )}
      {domain === 'location' && (
        <div>
          <span>
            {copy('位置精度')}
            <small>{copy('大致位置约精确到 1 公里')}</small>
          </span>
          <Segmented
            disabled={busy}
            value={value.approximate === true ? 'approximate' : 'precise'}
            options={[
              { value: 'approximate', label: copy('大致') },
              { value: 'precise', label: copy('精确') }
            ]}
            onChange={(precision) => set({ approximate: precision === 'approximate' })}
          />
        </div>
      )}
      {domain === 'calendar' && (
        <div>
          <span>{copy('可读取的日历')}</span>
          {listable ? (
            <Button
              htmlType="button"
              type="link"
              inline
              aria-haspopup="dialog"
              disabled={busy}
              onClick={() => setChoosing(true)}
            >
              {calendars
                ? copy('已选 {{count}} 个', { count: calendars.length })
                : copy('全部日历')}
            </Button>
          ) : (
            <strong>
              {calendars
                ? copy('已选 {{count}} 个', { count: calendars.length })
                : copy('全部日历')}
            </strong>
          )}
        </div>
      )}
      {domain === 'notifications' && (
        <div>
          <span>
            {copy('可读取的应用')}
            <small>{copy('只有选中的应用发来的通知能被读取')}</small>
          </span>
          {listable ? (
            <Button
              htmlType="button"
              type="link"
              inline
              aria-haspopup="dialog"
              disabled={busy}
              onClick={() => setChoosing(true)}
            >
              {apps.length ? copy('已选 {{count}} 个', { count: apps.length }) : copy('尚未选择')}
            </Button>
          ) : (
            <strong>{copy('已选 {{count}} 个', { count: apps.length })}</strong>
          )}
        </div>
      )}
      {!subscribable && signalsPlugin && Object.hasOwn(arrivals, domain) && (
        <div>
          <span>
            {copy('接收新内容')}
            <small>{copy('启用“Android 新到消息”后，可以在这里选择要接收的内容。')}</small>
          </span>
          <Link
            to={capabilityHref(new URLSearchParams(), { plugin: signalsPlugin }, marketPluginsPath)}
          >
            {copy('查看插件')}
          </Link>
        </div>
      )}
      {arrival && (
        <div>
          <span>
            {copy(arrival[0])}
            {!paused && arrivalHint && <small>{copy(arrivalHint)}</small>}
          </span>
          <Switch
            aria-label={copy(arrival[0])}
            disabled={
              busy ||
              ((paused || !subscribable || !sourceGranted || missingApps) &&
                value.subscribed !== true)
            }
            checked={value.subscribed === true}
            onChange={(subscribed) => set({ subscribed: subscribed || undefined })}
          />
          {paused && (
            <StatusNotice tone="warning">
              {copy(
                '后台接收已暂停。请核对系统的默认电话、短信、助理和来电筛选应用及相关权限。你仍可逐次确认读取。'
              )}
            </StatusNotice>
          )}
        </div>
      )}
      {save.isError && (
        <div>
          <StatusNotice tone="error">{message(save.error)}</StatusNotice>
        </div>
      )}
      {choosing && domain === 'calendar' && (
        <DeviceChoice
          title={copy('可读取的日历')}
          all={copy('全部日历')}
          selected={calendars}
          load={async (signal) =>
            mobileCalendarList
              .array()
              .parse(
                (await performMobileDeviceAction('calendars.read', { limit: 100 }, signal))
                  .records ?? []
              )
              .map((calendar) => ({
                ref: calendar.ref,
                title: calendar.title,
                detail: calendar.account
              }))
          }
          onClose={() => setChoosing(false)}
          onSave={(next) => {
            set({ calendars: next });
            setChoosing(false);
          }}
        />
      )}
      {choosing && domain === 'notifications' && (
        <DeviceChoice
          title={copy('可读取的应用')}
          selected={apps}
          load={async (signal) => {
            const found: { ref: string; title: string }[] = [];
            for (let cursor: string | undefined, page = 0; page < 5; page += 1) {
              const result = await performMobileDeviceAction(
                'apps.read',
                { limit: 100, ...(cursor ? { cursor } : {}) },
                signal
              );
              for (const app of mobileAppRecord.array().parse(result.records ?? []))
                found.push({ ref: app.ref, title: app.name });
              cursor = result.cursor;
              if (!cursor) break;
            }
            return found;
          }}
          onClose={() => setChoosing(false)}
          onSave={(next) => {
            set({ apps: next ?? [] });
            setChoosing(false);
          }}
        />
      )}
    </>
  );
}

type Choice = { ref: string; title: string; detail?: string | undefined };

/** Picks among what the device lists. With `all`, choosing nothing in particular means every one. */
export function DeviceChoice({
  title,
  all,
  empty,
  selected,
  load,
  onClose,
  onSave
}: {
  title: string;
  all?: string;
  empty?: string;
  selected: string[] | undefined;
  load: (signal: AbortSignal) => Promise<Choice[]>;
  onClose: () => void;
  onSave: (chosen: string[] | undefined) => void;
}) {
  const { user } = useAuth();
  const [chosen, setChosen] = useState(all ? selected : (selected ?? []));
  const list = useQuery({
    queryKey: ['mobile-device', 'choice', authSubjectId(user), title],
    gcTime: 0,
    retry: false,
    queryFn: ({ signal }) => load(signal)
  });
  return (
    <BottomSheet
      className="keeco-sheet-actions keeco-sheet-form"
      title={title}
      open
      onClose={onClose}
      footer={
        <Button mobileAction="primary" block disabled={!list.data} onClick={() => onSave(chosen)}>
          {copy('完成')}
        </Button>
      }
    >
      <div className="mobile-device-calendars">
        {all && (
          <label>
            <span>{all}</span>
            <Switch
              aria-label={all}
              checked={!chosen}
              onChange={(every) => setChosen(every ? undefined : [])}
            />
          </label>
        )}
        {list.isError && <StatusNotice tone="error">{message(list.error)}</StatusNotice>}
        {empty && list.data?.length === 0 && <StatusNotice>{empty}</StatusNotice>}
        {chosen &&
          list.data?.map((item) => (
            <label key={item.ref}>
              <span>
                {item.title}
                {item.detail && <small>{item.detail}</small>}
              </span>
              <Checkbox
                checked={chosen.includes(item.ref)}
                onChange={(event) =>
                  setChosen(
                    event.target.checked
                      ? [...chosen, item.ref]
                      : chosen.filter((ref) => ref !== item.ref)
                  )
                }
              />
            </label>
          ))}
      </div>
    </BottomSheet>
  );
}
