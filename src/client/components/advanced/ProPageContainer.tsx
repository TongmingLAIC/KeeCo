import { LoadFailureScope } from '../basic/LoadFailure';
import { WindowToolbar } from './WindowToolbar';
import { useDesktopWindow } from './DesktopWindowContext';
import { PageContainer, type PageContainerProps } from '@ant-design/pro-components';
import type { ReactNode } from 'react';
import { MobileChromeScope, useMobilePageChrome } from '../mobile/MobileShell';
import './ProPageContainer.css';

export type ProPageSurface = 'app' | 'admin';

export type ProPageContainerProps = Omit<
  PageContainerProps,
  'children' | 'title' | 'breadcrumb' | 'breadcrumbRender'
> & {
  children: ReactNode;
  surface?: ProPageSurface;
  /** Own vertical scrolling inside a fixed application shell. */
  scrollable?: boolean;
  /** Fill the available application area for canvas and editor workspaces. */
  workspace?: boolean;
  /** Page identity is rendered by the active ProLayout shell. */
  title?: PageContainerProps['title'];
  breadcrumb?: PageContainerProps['breadcrumb'];
  breadcrumbRender?: PageContainerProps['breadcrumbRender'];
};

/**
 * Global Ant Design Pro v6 page frame shared by product and governance modules.
 * Governance shells own titles and breadcrumbs. Product pages may render their
 * own Pro page header through the same component.
 */
export function ProPageContainer({
  surface = 'app',
  ghost = true,
  className,
  children,
  scrollable = false,
  workspace = false,
  title,
  breadcrumb,
  breadcrumbRender,
  extra,
  subTitle,
  onBack,
  ...rest
}: ProPageContainerProps) {
  const embedded = useDesktopWindow()?.embedded;
  // In the mobile shell an application page hands its title, way back and actions to the top bar.
  const { hoisted, chrome } = useMobilePageChrome(
    {
      title,
      actions: extra,
      back: onBack ? { onBack: () => onBack() } : undefined
    },
    surface === 'app'
  );
  const shellOwnsHeader = surface === 'admin' || embedded || hoisted;

  return (
    <>
      {chrome}
      {!hoisted && embedded && (extra || (surface !== 'admin' && title)) ? (
        <WindowToolbar className="pro-window-toolbar">
          {surface !== 'admin' && title && <strong>{title}</strong>}
          <div className="window-toolbar-actions">{extra}</div>
        </WindowToolbar>
      ) : null}
      <PageContainer
        ghost={ghost}
        className={[
          'pro-page-container',
          `${surface}-page-container`,
          surface === 'admin' && 'admin-ui-page',
          scrollable && 'app-page-container-scrollable',
          workspace && 'pro-page-container--workspace',
          embedded && 'pro-page-container--embedded',
          className
        ]
          .filter(Boolean)
          .join(' ')}
        {...rest}
        subTitle={surface === 'admin' ? subTitle : undefined}
        extra={embedded || hoisted ? undefined : extra}
        {...(onBack && !hoisted ? { onBack } : {})}
        title={shellOwnsHeader ? false : title}
        breadcrumb={shellOwnsHeader ? undefined : breadcrumb}
        breadcrumbRender={shellOwnsHeader ? false : breadcrumbRender}
      >
        <MobileChromeScope>
          {workspace ? (
            <LoadFailureScope placement="overlay">{children}</LoadFailureScope>
          ) : (
            children
          )}
        </MobileChromeScope>
      </PageContainer>
    </>
  );
}
