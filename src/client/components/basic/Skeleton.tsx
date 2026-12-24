import { Skeleton as AntSkeleton, type SkeletonProps } from 'antd';
import type { ComponentType, ReactNode, PropsWithChildren } from 'react';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { LoadingLogo, loadingMarkSize } from './LoadingLogo';
import { useContentLoading, useLoadingIndicator } from './ContentLoadingBoundary';

/** Keep the requested placeholder geometry while sharing the application's indicator. */
function Placeholder({ children, inline = false }: { children: ReactNode; inline?: boolean }) {
  useInterfaceLanguage();
  useContentLoading(true);
  const showIndicator = useLoadingIndicator(true);
  return (
    <div
      className={`loading-placeholder${inline ? ' loading-placeholder--inline' : ''}`}
      role={showIndicator ? 'status' : undefined}
      aria-hidden={!showIndicator || undefined}
      aria-busy="true"
      aria-label={interfaceCopy('读取中')}
    >
      <div className="loading-placeholder-shape" aria-hidden="true">
        {children}
      </div>
      {showIndicator && (
        <span className="loading-placeholder-indicator">
          <LoadingLogo size={inline ? loadingMarkSize.compact : loadingMarkSize.section} />
        </span>
      )}
    </div>
  );
}

function elementPlaceholder<Props extends object>(Element: ComponentType<Props>) {
  return function SkeletonElement(props: Props) {
    return (
      <Placeholder inline>
        <Element {...props} />
      </Placeholder>
    );
  };
}

export const Skeleton = Object.assign(
  function Skeleton({ children, loading, ...props }: PropsWithChildren<SkeletonProps>) {
    if (loading === false) return children;
    return (
      <Placeholder>
        <AntSkeleton {...props} loading active={false} />
      </Placeholder>
    );
  },
  {
    Avatar: elementPlaceholder(AntSkeleton.Avatar),
    Button: elementPlaceholder(AntSkeleton.Button),
    Input: elementPlaceholder(AntSkeleton.Input),
    Image: elementPlaceholder(AntSkeleton.Image),
    Node: elementPlaceholder(AntSkeleton.Node)
  }
);
