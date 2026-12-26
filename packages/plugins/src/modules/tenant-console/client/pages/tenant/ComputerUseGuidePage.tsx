import { RecordOverlayTitle } from './RecordOverlayTitle';
import { MousePointer2 } from 'lucide-react';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { Fragment, useContext, useState, type ReactNode } from 'react';
import { Link, useLocation } from 'react-router-dom';
import {
  Drawer,
  Switch,
  Button,
  ContentState,
  CopyableText,
  Skeleton
} from '@keeco/components/basic';
import { PagePanel } from '@keeco/components/advanced/PageSkeletons';
import { FieldGrid } from '@keeco/components/advanced/DetailLayout';
import { ProPageContainer } from '@keeco/components/advanced/ProPageContainer';
import { formatFullDateTime } from '@keeco/shared/domain';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { AuthContext } from '@keeco/shared/auth/AuthContext';
import { hasPermission } from '@keeco/shared/auth/rbac';
import { ManagementScopeContext } from '@keeco/shared/auth/ManagementScopeContext';
import { rebaseAdminHref, tenantRoute } from '@keeco/shared/menu/consoleRoutes';
import { ApiError } from '@keeco/shared/api/errors';
import {
  computerUseApi,
  interactionOpsApi,
  type ComputerUseStatus
} from '@keeco/shared/api/interactions';
import { useActiveTenantScope } from '@keeco/shared/api/tenantScope';
import { availableInSpace } from '../../applications';
import { DeviceConsolePage, DeviceStatusTag } from './DeviceConsolePage';
import { EnterpriseResult } from './EnterpriseResult';
import { AvailabilityFacts, computerGates, type CapacityFact } from './InteractionAvailability';
import './ComputerUseGuidePage.css';

const permissionNames: Record<string, string> = {
  accessibility: '辅助功能',
  screen_capture: '屏幕录制',
  input_monitoring: '输入监控',
  notifications: '通知',
  filesystem_scoped: '受限文件访问',
  other: '其他权限'
};
const stateNames: Record<string, string> = {
  granted: '已授予',
  denied: '已拒绝',
  prompt: '待授权',
  not_applicable: '不适用',
  unknown: '未知'
};
const permissionDescriptions: Record<string, string> = {
  accessibility: '允许读取和操作界面',
  screen_capture: '允许获取屏幕图像',
  input_monitoring: '允许监听输入事件',
  notifications: '允许发送系统通知',
  filesystem_scoped: '允许访问指定文件'
};
const capabilityNames: Record<string, string> = {
  ax: '辅助功能树',
  image: '屏幕图像',
  dom: '网页结构',
  activate: '激活',
  set_text: '输入',
  select: '选择',
  scroll: '滚动',
  key: '按键',
  pointer: '指针',
  drag: '拖动',
  switch_page: '切换页面',
  respond_dialog: '响应对话框',
  web: '网页',
  document: '文档',
  'mobile-screen': '手机屏幕',
  'native-window': '原生窗口',
  macos: 'macOS',
  windows: 'Windows',
  linux: 'Linux',
  ios: 'iOS',
  android: 'Android'
};
const labels = (values: string[]) =>
  values.map((value) => capabilityNames[value] ?? '其他能力').join('、') || '无';
const permissionName = (key: string) => permissionNames[key] ?? '其他权限';

const driverFailureNames: Record<string, string> = {
  not_a_regular_file: '驱动文件不可用，请核对驱动文件路径。',
  not_executable: '驱动文件没有执行权限，请核对驱动文件权限。',
  unreadable: '无法读取驱动文件，请核对驱动文件权限。',
  digest_mismatch: '驱动文件的 SHA-256 不一致，请核对驱动版本后重启服务。',
  computer_provider_unavailable: '电脑操作组件不可用，请检查服务配置后重启。'
};

function driverFailureText(failure: string | null | undefined): string {
  if (!failure) return '请核对驱动文件、版本和 SHA-256 后重启服务。';
  const reason = failure.split(':', 1)[0]?.trim() ?? '';
  return driverFailureNames[reason] ?? '请核对驱动文件、版本和 SHA-256 后重启服务。';
}

function probeErrorText(probeError: string | null | undefined): string {
  if (!probeError) return '尚未取得有效权限状态，请刷新复检。';
  if (probeError === 'driver transport failure')
    return '无法连接电脑操作驱动，请检查服务后刷新复检。';
  return '能力探测失败，请检查电脑操作服务后刷新复检。';
}

function availabilityText(reason: string | null | undefined): string | undefined {
  if (!reason) return undefined;
  if (reason.startsWith('cua-driver TCC gate:'))
    return '请在系统设置的「隐私与安全性」中为 KeeComputerUse 授予辅助功能和屏幕录制权限。';
  if (reason === 'driver transport failure') return '无法连接电脑操作驱动，请检查服务后刷新复检。';
  if (reason === 'no interaction provider composed in this profile')
    return '当前部署尚未加载电脑操作能力，请检查服务配置。';
  return '电脑操作暂不可用，请检查系统权限后刷新复检。';
}

function systemPermissions(status: ComputerUseStatus) {
  const { driver, composed, probeError } = status;
  const caps = driver?.verified && composed && !probeError ? status.capabilities : null;
  const branded =
    driver?.verified &&
    status.permissionHost?.name === 'KeeComputerUse' &&
    status.permissionHost.settingsUrl === 'keeco-computer-use://permissions';
  const mac = branded || caps?.platform.os === 'macos';
  const device = mac ? '驱动所在的 Mac' : '驱动所在的设备';
  const reported = new Map(caps?.permissionStates.map((row) => [row.permission, row.state]));
  const permissions = [...new Set(['accessibility', 'screen_capture', ...reported.keys()])];
  const pending = permissions.filter((key) =>
    ['prompt', 'denied'].includes(reported.get(key) ?? '')
  );
  const uncertain = permissions.some(
    (key) => !reported.has(key) || reported.get(key) === 'unknown'
  );
  const target = branded ? 'KeeComputerUse' : driver?.binaryPath;
  const pendingNames = pending.map((key) => permissionName(key)).join('、');
  const keeco = computerGates(status).keecoAuthorization;
  const blocked = keeco === 'denied' || keeco === 'revoked' || keeco === 'unset';
  return {
    caps,
    branded,
    mac,
    device,
    reported,
    permissions,
    pending,
    pendingNames,
    uncertain,
    target,
    keeco,
    blocked,
    missing: status.configured && !blocked && pending.length > 0
  };
}

function ComputerStatus({
  status,
  capacity,
  refreshing,
  refresh,
  setting,
  reenable,
  onShowPermissions
}: {
  status: ComputerUseStatus;
  capacity: CapacityFact;
  refreshing: boolean;
  refresh: () => void;
  setting: ReactNode;
  reenable: ReactNode;
  onShowPermissions: (() => void) | undefined;
}) {
  const [details, setDetails] = useState<'driver' | 'account'>();
  const user = useContext(AuthContext)?.user;
  const account = user?.name || '当前账号';
  const management = useContext(ManagementScopeContext);
  const { pathname } = useLocation();
  const canViewGrants =
    management?.tenantId &&
    availableInSpace('resource-grants', management.kind) &&
    (hasPermission(user?.roles ?? [], 'capability.policy.manage') ||
      hasPermission(user?.roles ?? [], 'model.grant'));
  const { driver, composed, probeError } = status;
  const {
    caps,
    branded,
    mac,
    device,
    reported,
    permissions,
    pending,
    pendingNames,
    uncertain,
    target,
    keeco,
    blocked,
    missing
  } = systemPermissions(status);

  let message = '',
    detail = '';
  if (!status.configured) {
    message = '本部署未配置电脑操作';
    detail = '请在服务端配置驱动路径、版本和 SHA-256 后重启服务。';
  } else if (!driver?.verified) {
    message = '驱动未通过校验';
    detail = driverFailureText(driver?.failure);
  } else if (!composed) {
    message = '电脑操作能力尚未加载';
    detail = status.composeBlockers?.join('；') || '请检查服务配置后重启。';
  } else if (probeError || !caps) {
    message = '能力探测失败';
    detail = probeErrorText(probeError);
  } else if (keeco === 'denied') {
    message = 'KeeCo 授权已拒绝';
    detail = '电脑操作已停止。';
  } else if (keeco === 'revoked') {
    message = 'KeeCo 授权已撤销';
    detail = '电脑操作已停止。';
  } else if (keeco === 'unset') {
    message = '尚未获得 KeeCo 授权';
    detail = '电脑操作不会执行。';
  } else if (pending.length) {
    message = `需要${pendingNames}权限`;
    detail = `请在${device}上为 ${target} 开启${pendingNames}权限。`;
  } else if (uncertain || !caps.available) {
    message = uncertain ? '权限状态尚未确认' : '电脑操作暂不可用';
    detail = `请在${device}上检查权限设置，然后刷新复检。`;
  }

  const permissionFields = permissions.map((key) => (
    <Fragment key={key}>
      <dt>{permissionName(key)}</dt>
      <dd>{stateNames[reported.get(key) ?? ''] ?? '未确认'}</dd>
    </Fragment>
  ));
  const inspectDriver = (text: string) =>
    driver && (
      <Button type="link" inline onClick={() => setDetails('driver')}>
        {text}
      </Button>
    );
  const headings = ['检查项', '说明', '当前状态', '操作'];
  const checks: [string, ReactNode, ReactNode, ReactNode][] = [
    [
      '操作能力',
      '电脑操作执行服务',
      <DeviceStatusTag color={composed ? 'success' : 'warning'}>
        {composed ? '已加载' : '未加载'}
      </DeviceStatusTag>,
      setting && status.setting ? (
        <Button
          type="link"
          inline
          aria-label="查看当前账号授权详情"
          onClick={() => setDetails('account')}
        >
          查看详情
        </Button>
      ) : (
        inspectDriver('查看详情')
      )
    ],
    [
      '驱动与平台',
      driver ? (
        <>
          {branded ? 'KeeComputerUse' : (caps?.providerId ?? driver.binaryPath)}
          {caps && ` · ${labels([caps.platform.os])} / ${caps.platform.arch}`}
        </>
      ) : (
        '驱动尚未配置'
      ),
      <DeviceStatusTag color={driver?.verified ? 'success' : 'warning'}>
        {driver ? (driver.verified ? '校验通过' : '校验失败') : '未配置'}
      </DeviceStatusTag>,
      inspectDriver('驱动详情')
    ]
  ];
  for (const key of permissions) {
    const state = reported.get(key);
    checks.push([
      permissionName(key),
      permissionDescriptions[key] ?? '驱动报告的系统权限',
      <DeviceStatusTag
        color={
          state === 'granted'
            ? 'success'
            : state === 'denied' || state === 'prompt'
              ? 'warning'
              : undefined
        }
      >
        {stateNames[state ?? ''] ?? '未确认'}
      </DeviceStatusTag>,
      !message && driver?.verified ? (
        <Button
          type="link"
          inline
          aria-label={`${permissionName(key)} · 刷新复检`}
          loading={refreshing}
          onClick={refresh}
        >
          刷新复检
        </Button>
      ) : null
    ]);
  }
  if (caps)
    checks.push([
      '观察方式与操作',
      `${labels(caps.observationModes)} / ${labels(caps.actions)}`,
      <DeviceStatusTag color={caps.available ? 'success' : 'warning'}>
        {caps.available ? '可用' : '不可用'}
      </DeviceStatusTag>,
      inspectDriver('查看详情')
    ]);
  if (setting && status.setting)
    checks.push([
      '当前账号授权',
      '允许当前账号使用电脑操作',
      <DeviceStatusTag color={status.setting.enabled ? 'success' : undefined}>
        {status.setting.enabled ? '已允许' : '已关闭'}
      </DeviceStatusTag>,
      setting
    ]);
  return (
    <>
      {message && (
        <StatusNotice
          as="div"
          tone={pending.length || blocked ? 'warning' : 'info'}
          className="computer-guide-notice"
          role="status"
        >
          {missing && <strong>系统权限不足</strong>}
          <strong>{message}</strong>
          <p>{detail}</p>
          {mac && driver?.verified && pending.length > 0 && (
            <ol className="computer-guide-steps">
              {pending.map((key) => (
                <li key={key}>
                  系统设置 → 隐私与安全性 → {permissionName(key)} → {target}
                </li>
              ))}
            </ol>
          )}
          {(branded || driver?.verified) && (
            <div className="computer-guide-actions">
              {missing && onShowPermissions && (
                <Button onClick={onShowPermissions}>查看权限详情</Button>
              )}
              {branded && (
                <Button variant="outlined" href="keeco-computer-use://permissions">
                  打开本机 KeeComputerUse 权限设置
                </Button>
              )}
            </div>
          )}
        </StatusNotice>
      )}
      <PagePanel title="电脑操作权限" flush>
        <table className="device-console-table computer-guide-checks" aria-label="电脑操作权限">
          <thead>
            <tr>
              {headings.map((label) => (
                <th key={label} scope="col">
                  {label}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {checks.map((row) => (
              <tr key={row[0]}>
                {row.map((cell, index) => (
                  <td key={headings[index]}>
                    <span className="device-console-cell-label" aria-hidden>
                      {headings[index]}
                    </span>
                    {index === 0 ? (
                      <span className="device-registry-label">
                        <MousePointer2 size={18} aria-hidden />
                        {cell}
                      </span>
                    ) : (
                      (cell ?? '—')
                    )}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
        <p className="device-console-footnote">当前显示 {checks.length} 条记录</p>
      </PagePanel>
      <PagePanel
        title="运行条件"
        description={
          <span className="computer-guide-meta">
            <span>
              执行设备 · {mac ? '驱动所在的 Mac' : caps ? labels([caps.platform.os]) : '未确认'}
            </span>
            {caps && status.probedAt && <span>探测于 {formatFullDateTime(status.probedAt)}</span>}
          </span>
        }
      >
        <AvailabilityFacts
          className="device-console-facts computer-guide-columns"
          capacity={capacity}
          status={status}
        />
        {!message && branded && (
          <div className="computer-guide-actions">
            <Button variant="outlined" href="keeco-computer-use://permissions">
              打开本机 KeeComputerUse 权限设置
            </Button>
          </div>
        )}
        {setting && (
          <p className="computer-guide-setting-hint">
            电脑操作开关仅影响当前登录的账号。关闭后，当前账号的电脑操作立即停止，系统权限保持不变。
          </p>
        )}
      </PagePanel>
      {setting && status.setting && (
        <Drawer
          title={
            <RecordOverlayTitle icon={MousePointer2}>
              当前账号授权
              <span className="device-console-subtitle">
                {status.setting.enabled ? '已允许电脑操作' : '已停止电脑操作'}
              </span>
            </RecordOverlayTitle>
          }
          overlaySize="standard"
          open={details === 'account'}
          destroyOnHidden
          footer={
            <div className="device-console-footer">
              {reenable ? (
                <>
                  <Button color="primary" variant="filled" onClick={() => setDetails(undefined)}>
                    取消
                  </Button>
                  {reenable}
                </>
              ) : (
                <Button type="primary" onClick={() => setDetails(undefined)}>
                  完成
                </Button>
              )}
            </div>
          }
          onClose={() => setDetails(undefined)}
        >
          <div className="computer-guide-details">
            <span className="device-console-caption">仅影响当前登录账号</span>
            <dl className="device-console-facts">
              <dt>当前账号</dt>
              <dd>{account}</dd>
              <dt>允许电脑操作</dt>
              <dd className="computer-guide-setting">
                {setting}
                {status.setting.enabled ? '开启' : '关闭'}
              </dd>
              {permissionFields}
              {canViewGrants && (
                <>
                  <dt>企业成员规则</dt>
                  <dd>
                    <Link
                      to={rebaseAdminHref(
                        tenantRoute(management.tenantId, 'resource-grants'),
                        pathname
                      )}
                    >
                      资源授权
                    </Link>
                  </dd>
                </>
              )}
            </dl>
            <StatusNotice tone="info">系统权限和企业资源授权保持不变。</StatusNotice>
          </div>
        </Drawer>
      )}
      {driver && (
        <Drawer
          title={<RecordOverlayTitle icon={MousePointer2}>驱动与能力</RecordOverlayTitle>}
          open={details === 'driver'}
          overlaySize="standard"
          destroyOnHidden
          footer={
            <div className="device-console-footer">
              <Button type="primary" onClick={() => setDetails(undefined)}>
                完成
              </Button>
            </div>
          }
          onClose={() => setDetails(undefined)}
        >
          <dl className="device-console-facts computer-guide-details">
            <dt>驱动校验</dt>
            <dd>{driver.verified ? '已通过' : '未通过'}</dd>
            {caps && (
              <>
                <dt>平台</dt>
                <dd>
                  {labels([caps.platform.os])} · {caps.platform.arch}
                </dd>
                <dt>观察方式</dt>
                <dd>{labels(caps.observationModes)}</dd>
                <dt>支持操作</dt>
                <dd>{labels(caps.actions)}</dd>
              </>
            )}
            <dt>配置版本</dt>
            <dd>{driver.version}</dd>
            <dt>驱动路径</dt>
            <dd>
              <CopyableText value={driver.binaryPath} />
            </dd>
            <dt>SHA-256</dt>
            <dd>
              <CopyableText value={driver.sha256} />
            </dd>
            {caps && (
              <>
                <dt>能力提供方</dt>
                <dd>
                  {caps.providerId} · {caps.providerVersion}
                </dd>
                <dt>支持的界面</dt>
                <dd>{labels(caps.surfaceKinds)}</dd>
                <dt>当前可用性</dt>
                <dd>
                  {caps.available ? '可用' : '不可用'}
                  {!caps.available && availabilityText(caps.availabilityReason) && (
                    <p>{availabilityText(caps.availabilityReason)}</p>
                  )}
                </dd>
              </>
            )}
          </dl>
        </Drawer>
      )}
    </>
  );
}

export function TenantComputerUseGuidePage() {
  const [showPermissions, setShowPermissions] = useState(false);
  const tenantId = useActiveTenantScope();
  const user = useContext(AuthContext)?.user;
  const queryClient = useQueryClient();
  const query = useQuery({
    queryKey: ['ops', tenantId, 'computer-use-status', user?.accountId, user?.id],
    queryFn: async ({ queryKey, signal }) => {
      try {
        return await computerUseApi.status(signal);
      } catch (error) {
        if (error instanceof ApiError && [401, 403].includes(error.status)) {
          queryClient.setQueryData<ComputerUseStatus | null>(queryKey, null);
        }
        throw error;
      }
    },
    retry: false,
    refetchOnWindowFocus: false,
    gcTime: 0
  });

  const [toggled, setToggled] = useState<boolean | null>(null);
  const toggle = useMutation({
    mutationFn: (enabled: boolean) =>
      computerUseApi.setEnabled(enabled, query.data!.setting!.revision),
    onMutate: () => setToggled(null),
    onSuccess: (_, enabled) => setToggled(enabled),
    onSettled: () => query.refetch()
  });
  const capacityQuery = useQuery({
    queryKey: ['ops', tenantId, 'interaction-capacity', user?.accountId, user?.id],
    queryFn: async ({ queryKey, signal }) => {
      try {
        return await interactionOpsApi.status(signal);
      } catch (error) {
        if (error instanceof ApiError && [401, 403, 404].includes(error.status)) {
          queryClient.setQueryData(queryKey, null);
        }
        throw error;
      }
    },
    retry: false,
    refetchOnWindowFocus: false,
    gcTime: 0
  });
  const capacityDenied =
    capacityQuery.error instanceof ApiError && [401, 403].includes(capacityQuery.error.status);
  const capacityMissing =
    capacityQuery.error instanceof ApiError && capacityQuery.error.status === 404;
  const capacity: CapacityFact = capacityQuery.data
    ? {
        kind: 'ready',
        live: capacityQuery.data.capacity.live,
        maxLive: capacityQuery.data.capacity.maxLive
      }
    : capacityDenied
      ? { kind: 'forbidden' }
      : capacityMissing
        ? { kind: 'unconfigured' }
        : capacityQuery.error
          ? { kind: 'unavailable' }
          : { kind: 'loading' };
  const refresh = () => {
    void query.refetch();
    void capacityQuery.refetch();
  };
  if (showPermissions && query.data && !query.error) {
    const info = systemPermissions(query.data);
    if (info.missing) {
      return (
        <ProPageContainer surface="admin">
          <EnterpriseResult
            title={'尚未授权' + info.pendingNames}
            description={
              info.mac
                ? '在 Mac 的隐私与安全性设置中授权' + info.pendingNames + '，再刷新复检。'
                : '在驱动所在设备的系统设置中授权' + info.pendingNames + '，再刷新复检。'
            }
            actions={
              <>
                <Button onClick={() => setShowPermissions(false)}>返回电脑操作</Button>
                {info.branded && (
                  <Button href="keeco-computer-use://permissions">
                    打开本机 KeeComputerUse 权限设置
                  </Button>
                )}
                <Button
                  type="primary"
                  loading={query.isFetching}
                  onClick={async () => {
                    void capacityQuery.refetch();
                    const result = await query.refetch();
                    if (result.error || !result.data || !systemPermissions(result.data).missing) {
                      setShowPermissions(false);
                    }
                  }}
                >
                  刷新复检
                </Button>
              </>
            }
          >
            <FieldGrid
              columns={1}
              items={[
                ...info.permissions.map((key) => ({
                  key,
                  label: permissionName(key),
                  value: stateNames[info.reported.get(key) ?? ''] ?? '未确认'
                })),
                { label: '执行设备', value: info.device }
              ]}
            />
          </EnterpriseResult>
        </ProPageContainer>
      );
    }
  }
  const setting = query.data?.setting;
  const settingPanel = setting ? (
    <>
      <Switch
        aria-label="允许当前账号使用电脑操作"
        checked={setting.enabled}
        loading={toggle.isPending}
        disabled={!query.data?.composed || query.isError}
        onChange={(value) => toggle.mutate(value)}
      />
      {!query.data?.composed && (
        <p className="computer-guide-setting-hint">电脑操作能力尚未加载，暂时不能切换。</p>
      )}
      {toggle.isError ? (
        <StatusNotice as="p" tone="error" role="alert" className="computer-guide-setting-note">
          {toggle.error instanceof ApiError && toggle.error.status === 409
            ? '设置已在其他地方更新，已重新读取，请再切换一次。'
            : '开关未更新，请刷新后重试。'}
        </StatusNotice>
      ) : toggled !== null ? (
        <StatusNotice as="p" tone="success" role="status" className="computer-guide-setting-note">
          {toggled ? '已允许当前账号使用电脑操作。' : '已停止当前账号的电脑操作。'}
        </StatusNotice>
      ) : null}
    </>
  ) : null;
  return (
    <DeviceConsolePage
      title="电脑操作权限"
      description="检查当前账号使用电脑操作所需的驱动、系统权限和授权。"
      active="computer"
      onRefresh={query.data ? refresh : undefined}
      loading={query.isFetching || capacityQuery.isFetching}
    >
      {query.isPending && (
        <PagePanel>
          <div role="status" aria-label="正在加载电脑操作权限">
            <Skeleton active title={false} paragraph={{ rows: 4 }} />
          </div>
        </PagePanel>
      )}
      {query.error &&
        (query.data ? (
          <StatusNotice
            as="div"
            tone="error"
            role="alert"
            className="device-console-notice"
            actions={
              <Button type="link" onClick={refresh} loading={query.isFetching}>
                重试
              </Button>
            }
          >
            无法加载电脑操作权限：{query.error.message}。下方显示上次读取的状态。
          </StatusNotice>
        ) : (
          <PagePanel>
            <ContentState
              title="无法加载电脑操作权限"
              tone="error"
              description={query.error.message}
              actions={
                <Button type="primary" onClick={refresh} loading={query.isFetching}>
                  重试
                </Button>
              }
            />
          </PagePanel>
        ))}
      {query.data && (
        <ComputerStatus
          status={query.data}
          capacity={capacity}
          refreshing={query.isFetching}
          refresh={refresh}
          setting={settingPanel}
          reenable={
            setting &&
            !setting.enabled &&
            query.data.composed &&
            !query.isError && (
              <Button type="primary" loading={toggle.isPending} onClick={() => toggle.mutate(true)}>
                重新允许
              </Button>
            )
          }
          onShowPermissions={query.error ? undefined : () => setShowPermissions(true)}
        />
      )}
    </DeviceConsolePage>
  );
}

export default TenantComputerUseGuidePage;
