import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { Button } from './Controls';
import { LockKeyhole, FileQuestion } from 'lucide-react';
import type { ReactNode } from 'react';
import './QueryState.css';
import type { ApiError } from '../../shared/api';
import { LoadFailure, LoadFailureScope, useInLoadFailureScope } from './LoadFailure';
import { isOutageError, useServiceUnavailable } from '../../shared/api/serviceAvailability';
import { ProductStatus } from './ProductStatus';
import { useContentLoading } from './ContentLoadingBoundary';

/** Only transport and server failures can leave previously authorized data on screen. */
export function canRetainQueryData(error: unknown): boolean {
  if (error == null) return true;
  if (typeof error !== 'object' || !('status' in error)) return false;
  const { status } = error;
  return status === 0 || (typeof status === 'number' && status >= 500 && status < 600);
}

export function QueryState<T>({
  isLoading,
  loadingLabel,
  error,
  data,
  isEmpty,
  onRetry,
  empty,
  emptyDescription = interfaceCopy('没有内容'),
  errorMessage,
  errorDescription,
  skeleton,
  layout = 'section',
  retainDataOnError = true,
  emptyActions,
  children
}: {
  isLoading: boolean;
  loadingLabel?: string;
  error: ApiError | null;
  data: T | undefined;
  isEmpty: (data: T) => boolean;
  onRetry?: () => void;
  empty?: ReactNode;
  emptyDescription?: string;
  errorMessage?: ReactNode;
  errorDescription?: ReactNode | ((error: ApiError) => ReactNode);
  skeleton?: ReactNode;
  layout?: 'section' | 'fill';
  /** Disable when stale configuration must not remain actionable after a failed read. */
  retainDataOnError?: boolean;
  emptyActions?: ReactNode;
  children: (data: T) => ReactNode;
}) {
  useInterfaceLanguage();
  const retainData = !error || (retainDataOnError && canRetainQueryData(error));
  const showContent = data != null && retainData && !isEmpty(data);
  const pending = isLoading && retainData && !showContent;
  useContentLoading(pending);
  const scoped = useInLoadFailureScope();
  // The shell is reporting this outage; the area waits for it instead of repeating it.
  const waiting = useServiceUnavailable() && isOutageError(error);
  let state: ReactNode;
  if ((pending || waiting) && !showContent) {
    state = (
      <>
        {skeleton ?? (
          <ProductStatus domain="load" value="loading" layout={layout} title={loadingLabel} />
        )}
        {waiting && <LoadFailure title={interfaceCopy('无法连接服务')} onRetry={onRetry} />}
      </>
    );
  } else if (error) {
    const presentation = queryErrorPresentation(error);
    const detail =
      typeof errorDescription === 'function' ? errorDescription(error) : errorDescription;
    state = showContent ? (
      <LoadFailure
        title={errorMessage ?? presentation.message}
        description={detail ?? presentation.description}
        onRetry={onRetry}
        isFetching={isLoading}
      />
    ) : (
      <ProductStatus
        domain="load"
        value="failed"
        icon={
          error.status === 403 ? (
            <LockKeyhole />
          ) : error.status === 404 ? (
            <FileQuestion />
          ) : undefined
        }
        layout={layout}
        title={errorMessage ?? presentation.message}
        description={detail ?? presentation.description}
        actions={
          onRetry && (
            <Button variant="outlined" onClick={onRetry}>
              {interfaceCopy('重试')}
            </Button>
          )
        }
      />
    );
  } else if (!showContent) {
    state = empty ?? (
      <ProductStatus
        domain="load"
        value="empty"
        layout={layout}
        title={emptyDescription}
        actions={emptyActions}
      />
    );
  }
  // A page, dialog or drawer summarizes its read failures in one notice.
  const content = (
    <>
      {showContent ? children(data!) : null}
      {state}
    </>
  );
  return (
    <div
      className={`query-state query-state--${layout}`}
      aria-busy={pending || (waiting && !showContent) || undefined}
    >
      {scoped ? content : <LoadFailureScope placement="overlay">{content}</LoadFailureScope>}
    </div>
  );
}

export function queryErrorPresentation(error: ApiError): {
  message: string;
  description: string;
} {
  if (error.status === 403)
    return { message: interfaceCopy('暂无查看权限'), description: error.message };
  if (error.status === 404)
    return { message: interfaceCopy('内容已移除或不存在'), description: error.message };
  if (error.status === 0) {
    return {
      message: interfaceCopy('无法连接服务'),
      description: interfaceCopy('请检查网络连接或服务运行状态后重试。')
    };
  }
  if (error.status === 503) {
    return {
      message: interfaceCopy('依赖服务暂不可用'),
      description: interfaceCopy('请稍后重试。')
    };
  }
  if (error.status >= 500) {
    return {
      message: interfaceCopy('服务处理异常'),
      description: interfaceCopy('服务暂时无法完成请求，请稍后重试。')
    };
  }
  return { message: interfaceCopy('加载失败'), description: error.message };
}
