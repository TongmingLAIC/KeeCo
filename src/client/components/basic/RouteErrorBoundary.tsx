import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { Result } from 'antd';
import { Button } from './Controls';
import { RefreshCw } from 'lucide-react';
import { useEffect, useLayoutEffect, useState } from 'react';
import { Outlet, useLocation, useRouteError } from 'react-router-dom';
import { reportFrontendError } from '../../shared/telemetry/rum';
import { isModuleLoadError } from './moduleLoadError';

const CHUNK_RELOAD_KEY = 'tlaic.chunk-reload-attempted';

// Inside the startup Suspense boundary, this commits only after the route renders.
export function RouteRecoveryOutlet() {
  useEffect(() => {
    try {
      window.sessionStorage.removeItem(CHUNK_RELOAD_KEY);
    } catch {
      // Automatic recovery is disabled when the browser blocks storage.
    }
  }, []);
  return <Outlet />;
}

export function RouteErrorBoundary() {
  useInterfaceLanguage();
  const error = useRouteError();
  const { pathname, search } = useLocation();
  const [reloading, setReloading] = useState(false);

  useEffect(() => {
    reportFrontendError(error, 'route_boundary');
  }, [error]);

  useLayoutEffect(() => {
    setReloading(false);
    if (!isDynamicImportError(error)) return;
    const marker = `${pathname}:${search}`;
    try {
      if (window.sessionStorage.getItem(CHUNK_RELOAD_KEY) === marker) return;
    } catch {
      return;
    }
    setReloading(true);
    const timer = window.setTimeout(() => {
      try {
        window.sessionStorage.setItem(CHUNK_RELOAD_KEY, marker);
      } catch {
        setReloading(false);
        return;
      }
      window.location.reload();
    }, 800);
    return () => window.clearTimeout(timer);
  }, [error, pathname, search]);

  const title = reloading ? interfaceCopy('页面版本已更新') : interfaceCopy('页面加载失败');
  const subTitle = reloading
    ? interfaceCopy('正在重新加载最新版本。如果页面没有自动恢复，请手动刷新。')
    : interfaceCopy('请刷新页面后重试，或联系管理员查看服务状态。');

  return (
    <div style={{ display: 'grid', minHeight: '100vh', placeItems: 'center', padding: 24 }}>
      <Result
        status={reloading ? 'info' : 'error'}
        title={title}
        subTitle={subTitle}
        extra={
          <Button
            color="primary"
            icon={<RefreshCw size={14} />}
            onClick={() => window.location.reload()}
          >
            {interfaceCopy('刷新页面')}
          </Button>
        }
      />
    </div>
  );
}

function isDynamicImportError(error: unknown): boolean {
  if (isModuleLoadError(error)) return true;
  // The route boundary stays lenient for generic network failures: a fetch
  // that died mid-deploy ("Failed to fetch") recovers the same way, and the
  // sessionStorage guard below already prevents a reload loop.
  const message =
    error instanceof Error ? error.message : typeof error === 'string' ? error : String(error);
  return /Failed to fetch/i.test(message);
}
