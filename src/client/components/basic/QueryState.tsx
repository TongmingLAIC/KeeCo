import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { Button } from './Controls';
import type { ReactNode } from 'react';
import './QueryState.css';
import type { ApiError } from '../../shared/api';
import { LoadFailure, LoadFailureScope, useInLoadFailureScope } from './LoadFailure';
import { isOutageError, useServiceUnavailable } from '../../shared/api/serviceAvailability';
import { ProductStatus } from './ProductStatus';
import { useContentLoading } from './ContentLoadingBoundary';

/**
 * Standard loading / error / empty wrapper for query-backed content. Renders
 * children only when data is present. Used across the H4–H11 pages so every
 * data surface degrades gracefully when the API is unreachable or returns no
 * rows — the shared acceptance bar for "无接口时显示加载/错误/空态".
 */
export function QueryState<T>({
  isLoading,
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
  // Only transport and server failures permit already-authorized content to remain.
  // Revoked access, removed resources and other domain errors clear it immediately.
  const retainData =
    data != null && (!error || (retainDataOnError && (error.status === 0 || error.status >= 500)));
  const pending = isLoading && (data == null || isEmpty(data));
  const showContent = data != null && retainData && !isEmpty(data);
  useContentLoading(pending && !showContent);
  const scoped = useInLoadFailureScope();
  // The shell is reporting this outage; the area waits for it instead of repeating it.
  const waiting = useServiceUnavailable() && isOutageError(error);
  let state: ReactNode;
  if ((pending || waiting) && !showContent) {
    state = (
      <>
        {skeleton ?? <ProductStatus domain="load" value="loading" layout={layout} />}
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
      />
    ) : (
      <ProductStatus
        domain="load"
        value="failed"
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
    <div className={`query-state query-state--${layout}`} aria-busy={isLoading || undefined}>
      {scoped ? content : <LoadFailureScope placement="overlay">{content}</LoadFailureScope>}
    </div>
  );
}

export function queryErrorPresentation(error: ApiError): {
  message: string;
  description: string;
} {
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
