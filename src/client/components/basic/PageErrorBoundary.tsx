import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import { ContentState } from './ContentState';
import { Button } from './Controls';
import { RefreshCw } from 'lucide-react';
import { LoadFailureScope } from './LoadFailure';
import { Component, Fragment, type ErrorInfo, type ReactNode } from 'react';
import { reportFrontendError } from '../../shared/telemetry/rum';
import { isModuleLoadError } from './moduleLoadError';

interface PageErrorBoundaryProps {
  children: ReactNode;
  /** Optional label shown in the error subtitle to help locate the failure. */
  pageLabel?: string;
  /** Navigation identity; changing it clears only a previously failed page. */
  resetKey?: string;
  /** Use the host's failure notice when the page and shell share one. */
  collectLoadFailures?: boolean;
}

interface PageErrorBoundaryState {
  error: Error | null;
  // Bumped on retry to force remount of the children subtree.
  retryKey: number;
}

export function isPageModuleLoadError(error: Error): boolean {
  return isModuleLoadError(error);
}

/**
 * Page-level error boundary that keeps the surrounding shell (sidebar,
 * header) intact when a page component throws during render.
 *
 * Unlike RouteErrorBoundary (a router errorElement that replaces the whole
 * view via useRouteError), this is a React class boundary wrapping a layout's
 * <Outlet/>. When a page throws, only the page area is replaced with a
 * recoverable error card — navigation and the rest of the shell keep working.
 */
export class PageErrorBoundary extends Component<PageErrorBoundaryProps, PageErrorBoundaryState> {
  state: PageErrorBoundaryState = { error: null, retryKey: 0 };

  static getDerivedStateFromError(error: Error): Partial<PageErrorBoundaryState> {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    // Surface to the console so the operational detail is not lost; a
    // production telemetry hook could forward this further.
    console.error('PageErrorBoundary caught a render error', error, info.componentStack);
    reportFrontendError(error, 'page_boundary');
  }

  componentDidUpdate(previous: PageErrorBoundaryProps): void {
    if (previous.resetKey !== this.props.resetKey && this.state.error) {
      this.setState((current) => ({ error: null, retryKey: current.retryKey + 1 }));
    }
  }

  private handleRetry = () => {
    // React.lazy caches rejected imports. Remounting the same lazy component
    // cannot recover after a deployment removes its chunk. Reload only on the
    // user's explicit action so an unrelated render error cannot lose drafts.
    if (this.state.error && isPageModuleLoadError(this.state.error)) {
      window.location.reload();
      return;
    }
    this.setState((current) => ({ error: null, retryKey: current.retryKey + 1 }));
  };

  render(): ReactNode {
    const { error, retryKey } = this.state;
    if (!error) {
      if (this.props.collectLoadFailures === false) {
        return <Fragment key={retryKey}>{this.props.children}</Fragment>;
      }
      return <LoadFailureScope key={retryKey}>{this.props.children}</LoadFailureScope>;
    }
    const subtitle = this.props.pageLabel
      ? interfaceCopy('{{v0}} 发生异常。请重试，或联系管理员查看服务状态。', {
          v0: this.props.pageLabel
        })
      : interfaceCopy('页面发生异常。请重试，或联系管理员查看服务状态。');
    return (
      <ContentState
        layout="fill"
        tone="error"
        title={interfaceCopy('页面加载出错')}
        description={subtitle}
        actions={
          <Button variant="outlined" icon={<RefreshCw size={14} />} onClick={this.handleRetry}>
            {isPageModuleLoadError(error) ? interfaceCopy('重新加载页面') : interfaceCopy('重试')}
          </Button>
        }
      />
    );
  }
}
