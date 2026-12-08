import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import { ContentState } from './ContentState';
import { Button } from './Controls';
import { RefreshCw } from 'lucide-react';
import { LoadFailureScope } from './LoadFailure';
import { Component, type ErrorInfo, type ReactNode } from 'react';
import { ContentLoadingBoundary } from './ContentLoadingBoundary';
import { reportFrontendError } from '../../shared/telemetry/rum';
import './PageErrorBoundary.css';
import { isModuleLoadError } from './moduleLoadError';

interface PageErrorBoundaryProps {
  children: ReactNode;
  /** Optional label shown in the error subtitle to help locate the failure. */
  pageLabel?: string;
  /** Navigation identity; changing it clears only a previously failed page. */
  resetKey?: string;
  /** Set false to use the enclosing host's failure scope. Otherwise the host positions this pane. */
  collectLoadFailures?: boolean;
  loadingScope?: 'initial' | 'module';
  /** False keeps pane content visible (no aria-hidden gate) while nested reads settle;
   * composite panes that own their inner loading surfaces use this. */
  loadingBoundary?: boolean;
  onError?: (() => void) | undefined;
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
 * Mounted in a positioned content pane below the shell's navigation. Module
 * loading and render errors replace only this pane; read failures are reported
 * over usable content without taking layout space.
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
    this.props.onError?.();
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
    return <div className="page-content-region">{this.renderContent()}</div>;
  }

  private renderContent(): ReactNode {
    const { error, retryKey } = this.state;
    if (!error) {
      const content = (
        <ContentLoadingBoundary
          key={retryKey}
          mode={this.props.loadingScope}
          resetKey={this.props.resetKey}
          enabled={this.props.loadingBoundary !== false}
        >
          {this.props.children}
        </ContentLoadingBoundary>
      );
      return this.props.collectLoadFailures === false ? (
        content
      ) : (
        <LoadFailureScope placement="overlay">{content}</LoadFailureScope>
      );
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
