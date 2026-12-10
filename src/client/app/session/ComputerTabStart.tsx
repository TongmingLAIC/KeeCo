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
  interactionsApi,
  type ComputerUseStatus,
  type InteractionResourceSummary
} from '@keeco/shared/api/interactions';
import './InteractionView.css';

/** Computer entry lists authorized applications and existing application windows. */

export function ComputerTabStart({
  onOpenResource
}: {
  onOpenResource: (resource: InteractionResourceSummary) => void;
}) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const [resources, setResources] = useState<InteractionResourceSummary[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [resourceError, setResourceError] = useState<string | null>(null);
  const [appsError, setAppsError] = useState<string | null>(null);
  const [appsLoading, setAppsLoading] = useState(true);
  const [appRetry, setAppRetry] = useState(0);

  const [apps, setApps] = useState<Array<{ appRef: string; name: string }>>([]);
  const [appSearch, setAppSearch] = useState('');
  const [launching, setLaunching] = useState(false);
  // The status guidance face classifies an applications refusal: a driver pin
  // failure or a non-macOS host is a platform fact, not a transient error.
  const [status, setStatus] = useState<ComputerUseStatus | null>(null);
  const scope = useRef(0);
  useEffect(() => {
    let cancelled = false;
    setAppsLoading(true);
    setAppsError(null);
    setStatus(null);
    void interactionsApi
      .applications()
      .then((result) => {
        if (!cancelled) setApps(result.apps);
      })
      .catch((cause) => {
        if (cancelled) return;
        setAppsError(cause instanceof Error ? cause.message : String(cause));
        void computerUseApi
          .status()
          .then((result) => {
            if (!cancelled) setStatus(result);
          })
          .catch(() => {
            if (!cancelled) setStatus(null);
          });
      })
      .finally(() => {
        if (!cancelled) setAppsLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [appRetry]);
  const launch = async (appRef?: string) => {
    if (launching) return;
    const visit = scope.current;
    setLaunching(true);
    setError(null);
    try {
      const resource = await interactionsApi.launch({ kind: 'computer', appRef: appRef! });
      if (visit !== scope.current) return;
      onOpenResource({
        ...resource,
        title: apps.find((app) => app.appRef === appRef)?.name
      });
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
      const page = await interactionsApi.listResources('computer');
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
  }, []);

  useEffect(() => {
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

  const driverUnavailable =
    status?.gates?.driver !== undefined && status.gates.driver !== 'verified';
  const capabilities = status?.capabilities ?? null;
  const nonDarwinHost = capabilities !== null && capabilities.platform.os !== 'macos';
  const platformUnsupported = status !== null && (driverUnavailable || nonDarwinHost);

  return (
    <div className="sess-side-content" aria-label={interfaceCopy('打开应用')}>
      <div className="ix-computer-start">
        <h2>{interfaceCopy('打开应用')}</h2>
        {appsLoading ? <ContentState busy title={interfaceCopy('正在检查电脑操作…')} /> : null}
        {appsError ? (
          <StatusNotice
            as="div"
            tone={platformUnsupported ? 'info' : 'error'}
            role={platformUnsupported ? 'status' : 'alert'}
          >
            <p>
              {interfaceCopy(
                platformUnsupported
                  ? '当前平台暂不支持电脑操作（驱动仅支持 macOS）'
                  : '电脑操作暂不可用'
              )}
            </p>
            {!platformUnsupported ? <p>{appsError}</p> : null}
            <ControlButton variant="text" onClick={() => setAppRetry((value) => value + 1)}>
              {interfaceCopy('重新检查')}
            </ControlButton>
          </StatusNotice>
        ) : null}
        {!appsLoading && !appsError && !apps.length ? (
          <StatusNotice as="p" tone="info" role="status">
            {interfaceCopy('当前设备没有可打开的应用。')}
          </StatusNotice>
        ) : null}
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
            .filter((app) => app.name.toLocaleLowerCase().includes(appSearch.toLocaleLowerCase()))
            .map((app) => (
              <ControlButton
                key={app.appRef}
                data-app-ref={app.appRef}
                variant="text"
                disabled={launching}
                onClick={() => void launch(app.appRef)}
              >
                <Monitor size={17} aria-hidden />
                <span>{app.name}</span>
              </ControlButton>
            ))}
        </div>
        {launching ? <ContentState busy title={interfaceCopy('正在打开应用…')} /> : null}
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
      {resources?.length ? (
        <ul className="ix-resource-list">
          {resources.map((row) => (
            <li key={row.resourceId}>
              <ControlButton
                variant="text"
                size="small"
                data-resource-id={row.resourceId}
                onClick={() => onOpenResource(row)}
              >
                {row.title || interfaceCopy('计算机')}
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
