import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { Result } from 'antd';
import { Button } from './Controls';
import { RefreshCw } from 'lucide-react';
import { useEffect } from 'react';
import { useRouteError } from 'react-router-dom';
import { reportFrontendError } from '../../shared/telemetry/rum';
import { isModuleLoadError } from './moduleLoadError';

const CHUNK_RELOAD_KEY = 'tlaic.chunk-reload-attempted';

export function RouteErrorBoundary() {
  useInterfaceLanguage();
  const error = useRouteError();
  const isChunkError = isDynamicImportError(error);

  useEffect(() => {
    reportFrontendError(error, 'route_boundary');
  }, [error]);

  useEffect(() => {
    if (!isChunkError || typeof window === 'undefined') return;
    const currentMarker = `${window.location.pathname}:${window.location.search}`;
    const previousMarker = window.sessionStorage.getItem(CHUNK_RELOAD_KEY);
    if (previousMarker === currentMarker) return;
    window.sessionStorage.setItem(CHUNK_RELOAD_KEY, currentMarker);
    const timer = window.setTimeout(() => window.location.reload(), 800);
    return () => window.clearTimeout(timer);
  }, [isChunkError]);

  const title = isChunkError ? interfaceCopy('页面版本已更新') : interfaceCopy('页面加载失败');
  const subTitle = isChunkError
    ? interfaceCopy('正在重新加载最新版本。如果页面没有自动恢复，请手动刷新。')
    : interfaceCopy('请刷新页面后重试，或联系管理员查看服务状态。');

  return (
    <div style={{ display: 'grid', minHeight: '100vh', placeItems: 'center', padding: 24 }}>
      <Result
        status={isChunkError ? 'info' : 'error'}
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
