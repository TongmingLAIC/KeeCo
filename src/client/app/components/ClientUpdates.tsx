import { createContext, useContext, useEffect, useState, type ReactNode } from 'react';
import { App, Button } from '@keeco/components/basic';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { DesktopUpdateContext, useDesktopUpdate } from '@keeco/shared/host/useDesktopUpdate';
import { useWebUpdate } from '@keeco/shared/host/useWebUpdate';
import { useSkippedVersion } from '@keeco/shared/host/useSkippedVersion';
import { MobileAppUpdateProvider, useMobileUpdateAvailable } from '../settings/MobileAppUpdate';

const WebUpdateContext = createContext<{
  version: string;
  skipped: boolean;
  setSkipped: (skip: boolean) => void;
} | null>(null);

export function ClientUpdateProvider({ children }: { children: ReactNode }) {
  const desktop = useDesktopUpdate();
  const version = useWebUpdate();
  const [skipped, setSkipped] = useSkippedVersion('web', version);
  return (
    <DesktopUpdateContext.Provider value={desktop}>
      <WebUpdateContext.Provider value={version ? { version, skipped, setSkipped } : null}>
        <MobileAppUpdateProvider>{children}</MobileAppUpdateProvider>
      </WebUpdateContext.Provider>
    </DesktopUpdateContext.Provider>
  );
}

export function useClientUpdateAvailable() {
  const desktop = useContext(DesktopUpdateContext);
  const mobile = useMobileUpdateAvailable();
  const web = useContext(WebUpdateContext);
  return !!(desktop?.available || mobile || (web && !web.skipped));
}

export function WebUpdateNotice() {
  const { notification } = App.useApp();
  const language = useInterfaceLanguage();
  const update = useContext(WebUpdateContext);
  const [later, setLater] = useState<string>();
  useEffect(() => {
    if (!later) return;
    const timer = setTimeout(() => setLater(undefined), 60 * 60_000);
    return () => clearTimeout(timer);
  }, [later]);
  useEffect(() => {
    if (!update || update.skipped || update.version === later) return;
    const key = 'keeco-web-update';
    let active = true;
    const defer = () => {
      if (active) setLater(update.version);
    };
    notification.info({
      key,
      title: interfaceCopy('KeeCo 网页版有新版本'),
      description: interfaceCopy('请先保存当前工作，再刷新页面使用新版本。'),
      duration: 0,
      placement: 'bottomRight',
      role: 'status',
      onClose: defer,
      actions: (
        <>
          <Button type="text" onClick={() => update.setSkipped(true)}>
            {interfaceCopy('跳过此版本')}
          </Button>
          <Button type="text" onClick={defer}>
            {interfaceCopy('稍后')}
          </Button>
          <Button type="primary" onClick={() => window.location.reload()}>
            {interfaceCopy('刷新页面')}
          </Button>
        </>
      )
    });
    return () => {
      active = false;
      notification.destroy(key);
    };
  }, [language, later, notification, update]);
  return null;
}

export function WebUpdateActions() {
  const update = useContext(WebUpdateContext);
  if (!update) return null;
  return (
    <div>
      <p>{interfaceCopy('请先保存当前工作，再刷新页面使用新版本。')}</p>
      <Button onClick={() => window.location.reload()}>{interfaceCopy('刷新页面')}</Button>
      <Button type="text" onClick={() => update.setSkipped(!update.skipped)}>
        {update.skipped ? interfaceCopy('恢复提醒') : interfaceCopy('跳过此版本')}
      </Button>
    </div>
  );
}
