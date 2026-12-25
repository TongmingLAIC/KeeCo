import { ContentState } from '@keeco/components/basic/ContentState';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { TextInput } from '@keeco/components/basic/TextFields';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { interfaceLocale } from '@keeco/shared/interfaceLocale';
import { Search, Monitor } from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Button as ControlButton } from '@keeco/components/basic/Controls';
import {
  computerUseApi,
  type ComputerUseStatus,
  interactionsApi,
  type InteractionResourceSummary
} from '@keeco/shared/api/interactions';
import './InteractionView.css';

function settingNotice(status: ComputerUseStatus, windows: boolean, needsPermission: boolean) {
  if (!status.composed) return interfaceCopy('请检查插件的启用状态和访问权限。');
  if (!status.capabilities) return interfaceCopy('暂时无法检测电脑操作状态，请重新检查。');
  if (windows) {
    if (!status.setting?.enabled)
      return interfaceCopy('启用后可连接当前 Windows 桌面。由你决定何时交给智能体操作。');
    return interfaceCopy(
      status.capabilities.available
        ? '停用电脑操作会断开桌面，已打开的应用将继续运行。'
        : '请解锁 Windows，返回普通桌面后重新检查。'
    );
  }
  if (!status.setting?.enabled)
    return interfaceCopy('启用后可连接当前桌面或打开专用窗口。由你决定何时交给智能体操作。');
  if (status.capabilities.available) return interfaceCopy('停用电脑操作会断开桌面并关闭专用窗口。');
  return interfaceCopy(
    needsPermission
      ? '请在系统设置中允许 KeeCo 使用辅助功能和屏幕录制，然后重新检查。'
      : '请解锁这台 Mac 后重新检查。如果仍不可用，请重启 KeeCo。'
  );
}

export function ComputerTabStart({
  onOpenResource,
  sessionId,
  local = false
}: {
  local?: boolean;
  sessionId?: string | null | undefined;
  onOpenResource: (resource: InteractionResourceSummary) => void | boolean;
}) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const [resources, setResources] = useState<InteractionResourceSummary[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [resourceError, setResourceError] = useState<string | null>(null);
  const [appsError, setAppsError] = useState<string | null>(null);
  const [appsLoading, setAppsLoading] = useState(true);
  const [appRetry, setAppRetry] = useState(0);
  const [status, setStatus] = useState<ComputerUseStatus | null>(null);
  const [saving, setSaving] = useState(false);
  const setting = status?.setting;
  const windows = local && status?.capabilities?.platform?.os === 'windows';
  const needsPermission =
    !windows &&
    !!status?.capabilities?.permissionStates.some(
      (p) => p.state !== 'granted' && p.state !== 'not_applicable'
    );
  const ready = !local || (status?.composed && setting?.enabled && status.capabilities?.available);
  const canLaunchApps = ready && !windows;
  const update = async (enabled: boolean) => {
    if (!setting || saving) return;
    const visit = scope.current;
    setSaving(true);
    setError(null);
    try {
      await computerUseApi.setEnabled(enabled, setting.revision);
    } catch (cause) {
      if (visit === scope.current) setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      if (visit === scope.current) {
        setSaving(false);
        setAppRetry((count) => count + 1);
      }
    }
  };

  const [apps, setApps] = useState<Array<{ appRef: string; name: string }>>([]);
  const [appSearch, setAppSearch] = useState('');
  const [launching, setLaunching] = useState(false);
  const scope = useRef(0);
  useEffect(() => {
    let cancelled = false;
    setAppsLoading(true);
    setAppsError(null);
    setApps([]);
    setStatus(null);
    const inspect = async () => {
      if (local) {
        const current = await computerUseApi.status();
        if (cancelled) return;
        setStatus(current);
        if (!current.composed && current.configured && current.setting) return;
        if (!current.composed)
          throw Error(interfaceCopy('本机未提供原生电脑操作。请检查 KeeCo 桌面版和系统版本。'));
        if (!current.setting) throw Error(interfaceCopy('无法读取电脑操作授权，请重新检查。'));
        if (
          !current.setting.enabled ||
          !current.capabilities?.available ||
          current.capabilities.platform?.os === 'windows'
        )
          return;
      }
      const result = await interactionsApi.applications();
      if (!cancelled) setApps(result.apps);
    };
    void inspect()
      .catch((cause) => {
        if (!cancelled) setAppsError(cause instanceof Error ? cause.message : String(cause));
      })
      .finally(() => {
        if (!cancelled) setAppsLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [appRetry, local]);
  const launch = async (appRef?: string) => {
    if (launching || saving || !ready) return;
    const visit = scope.current;
    setLaunching(true);
    setError(null);
    try {
      const resource = await interactionsApi.launch({
        kind: 'computer',
        ...(appRef ? { appRef } : { desktop: true as const }),
        ...(sessionId ? { sessionId } : {})
      });
      if (
        visit !== scope.current ||
        onOpenResource({
          ...resource,
          title: resource.desktop
            ? interfaceCopy('当前桌面')
            : apps.find((app) => app.appRef === appRef)?.name
        }) === false
      ) {
        if (resource.desktop) await interactionsApi.stop(resource.resourceId, 'desktop-tab-closed');
        return;
      }
      void refresh();
    } catch (cause) {
      if (visit === scope.current) setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      if (visit === scope.current) setLaunching(false);
    }
  };

  const refresh = useCallback(async () => {
    const visit = scope.current;
    if (document.visibilityState === 'hidden') return;
    try {
      const page = await interactionsApi.listResources('computer', sessionId ?? undefined);
      if (visit !== scope.current) return;
      const next = page.resources.filter((row) => row.kind === 'computer');
      // listResources returns fresh identities; keep the previous list when
      // unchanged so the 5s poll does not re-render the start page.
      setResources((previous) =>
        JSON.stringify(previous) === JSON.stringify(next) ? previous : next
      );
      setResourceError(null);
    } catch (cause) {
      if (visit === scope.current)
        setResourceError(cause instanceof Error ? cause.message : String(cause));
    }
  }, [sessionId]);

  useEffect(() => {
    setSaving(false);
    setLaunching(false);
    setResources(null);
    void refresh();
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'hidden') return;
      void refresh();
    }, 5000);
    return () => {
      scope.current++;
      window.clearInterval(timer);
    };
  }, [refresh]);

  return (
    <div className="sess-side-content" aria-label={interfaceCopy(local ? '电脑操作' : '打开应用')}>
      <div className="ix-computer-start">
        <h2>{interfaceCopy(local ? '电脑操作' : '打开应用')}</h2>
        {appsLoading ? <ContentState busy title={interfaceCopy('正在检查电脑操作…')} /> : null}
        {appsError ? (
          <StatusNotice as="div" tone="error" role="alert">
            <p>{interfaceCopy('电脑操作暂不可用')}</p>
            <p>{appsError}</p>
            <ControlButton variant="text" onClick={() => setAppRetry((value) => value + 1)}>
              {interfaceCopy('重新检查')}
            </ControlButton>
          </StatusNotice>
        ) : null}
        {local && status && setting && !appsLoading ? (
          <StatusNotice as="div" tone="info" role="status">
            <p>{settingNotice(status, windows, needsPermission)}</p>
            {status.composed && (!setting.enabled || needsPermission) ? (
              <ControlButton disabled={saving} onClick={() => void update(true)}>
                {interfaceCopy(setting.enabled ? '申请系统权限' : '启用电脑操作')}
              </ControlButton>
            ) : null}
            {!status.composed || (setting.enabled && !ready) || !status.capabilities ? (
              <ControlButton
                variant="text"
                disabled={saving}
                onClick={() => setAppRetry((n) => n + 1)}
              >
                {interfaceCopy('重新检查')}
              </ControlButton>
            ) : null}
            {setting.enabled ? (
              <ControlButton variant="text" disabled={saving} onClick={() => void update(false)}>
                {interfaceCopy('停用电脑操作')}
              </ControlButton>
            ) : null}
          </StatusNotice>
        ) : null}
        {local && ready ? (
          <section className="ix-desktop-launch">
            <ControlButton
              disabled={launching || saving}
              onClick={() => void launch()}
              icon={<Monitor size={17} />}
            >
              {interfaceCopy('连接当前桌面')}
            </ControlButton>
            <p>
              {interfaceCopy(
                '连接后由你控制。交给智能体后，当前会话的模型可以读取桌面内容和截图，并操作应用。'
              )}
            </p>
            <dl className="ix-desktop-modes">
              <dt>{interfaceCopy('后台协作（默认）')}</dt>
              <dd>
                {interfaceCopy('你可以继续使用电脑。智能体在后台操作，遇到冲突会暂停并请你介入。')}
              </dd>
              <dt>{interfaceCopy('实时接管')}</dt>
              <dd>
                {interfaceCopy('你暂时让出电脑，智能体可在前台切换应用。移动鼠标或按键即可打断。')}
              </dd>
            </dl>
            {windows && (
              <p>
                {interfaceCopy('桌面预览会遮盖 KeeCo 所在区域。选择单个窗口即可查看被遮住的应用。')}
              </p>
            )}
            {canLaunchApps ? <h2>{interfaceCopy('打开专用窗口')}</h2> : null}
          </section>
        ) : null}
        {canLaunchApps && !appsLoading && !appsError && !apps.length ? (
          <StatusNotice as="p" tone="info" role="status">
            {interfaceCopy('当前设备没有可打开的应用。')}
          </StatusNotice>
        ) : null}
        {canLaunchApps && !appsError ? (
          <>
            <label className="ix-app-search">
              <Search size={16} aria-hidden />
              <TextInput
                aria-label={interfaceCopy('搜索本机应用')}
                placeholder={interfaceCopy('搜索本机应用')}
                value={appSearch}
                onChange={(event) => setAppSearch(event.target.value)}
                autoFocus
                disabled={appsLoading || Boolean(appsError)}
              />
            </label>
            <div className="ix-app-list">
              {apps
                .filter((app) =>
                  app.name.toLocaleLowerCase().includes(appSearch.toLocaleLowerCase())
                )
                .map((app) => (
                  <ControlButton
                    key={app.appRef}
                    data-app-ref={app.appRef}
                    variant="text"
                    disabled={launching || saving}
                    onClick={() => void launch(app.appRef)}
                  >
                    <Monitor size={17} aria-hidden />
                    <span>{app.name}</span>
                  </ControlButton>
                ))}
            </div>
          </>
        ) : null}
        {launching ? (
          <ContentState busy title={interfaceCopy(windows ? '正在连接桌面…' : '正在打开应用…')} />
        ) : null}
      </div>
      {error ? (
        <StatusNotice as="p" tone="error" className="sess-ix-error" role="alert">
          {error}
        </StatusNotice>
      ) : null}
      {resourceError ? (
        <StatusNotice as="p" tone="error" className="sess-ix-error" role="alert">
          {resourceError}{' '}
          <ControlButton variant="text" onClick={() => void refresh()}>
            {interfaceCopy('重试')}
          </ControlButton>
        </StatusNotice>
      ) : null}
      {(!local || status?.composed) && resources?.length ? (
        <ul className="ix-resource-list">
          {resources.map((row) => (
            <li key={row.resourceId}>
              <ControlButton
                variant="text"
                size="small"
                data-resource-id={row.resourceId}
                onClick={() => onOpenResource(row)}
              >
                {row.title || interfaceCopy(row.desktop ? '当前桌面' : '计算机')}
                <span className="ix-resource-time">
                  {new Date(row.updatedAt).toLocaleString(interfaceLocale())}
                </span>
              </ControlButton>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}
