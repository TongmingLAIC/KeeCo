import type { HTMLAttributes, ReactNode } from 'react';
import { StateIcon } from './StatusNotice';
import { loadingMarkSize } from './LoadingLogo';
import { useContentLoading, useLoadingIndicator } from './ContentLoadingBoundary';
import './ContentState.css';

/** A shared, unboxed state for content that is loading, unavailable, or empty. */
export function ContentState({
  title,
  description,
  actions,
  busy = false,
  loadingSize,
  showBusyTitle = false,
  tone = 'neutral',
  layout = 'section',
  icon,
  className,
  ...props
}: Omit<HTMLAttributes<HTMLElement>, 'title' | 'children'> & {
  title: ReactNode;
  description?: ReactNode;
  actions?: ReactNode;
  busy?: boolean;
  loadingSize?: 20 | 32 | 40;
  showBusyTitle?: boolean;
  tone?: 'neutral' | 'error' | 'warning';
  /** Fill and center within the owning page or content pane. */
  layout?: 'section' | 'fill';
  icon?: ReactNode;
}) {
  useContentLoading(busy);
  const markOnly = busy && !showBusyTitle && !description && !actions && typeof title === 'string';
  const showIndicator = useLoadingIndicator(markOnly);
  if (markOnly && !showIndicator) return null;
  return (
    <section
      aria-label={markOnly ? title : undefined}
      {...props}
      data-mark-only={markOnly || undefined}
      className={`content-state content-state--${layout} content-state--${tone}${busy ? ' content-state--busy' : ''}${className ? ` ${className}` : ''}`}
      role={tone !== 'neutral' ? 'alert' : busy ? 'status' : undefined}
      aria-busy={busy || undefined}
    >
      <div className="content-state-symbol" aria-hidden>
        {busy ? (
          <StateIcon tone="loading" size={loadingSize ?? loadingMarkSize[layout]} />
        ) : (
          (icon ?? <StateIcon tone={tone} size={32} />)
        )}
      </div>
      <div className="content-state-heading">
        <h2>{title}</h2>
      </div>
      {description && <div className="content-state-description">{description}</div>}
      {actions && <div className="content-state-actions">{actions}</div>}
    </section>
  );
}
