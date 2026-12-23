import { Children, type HTMLAttributes, type ReactNode } from 'react';
import { CircleAlert, CircleCheck, Inbox, Info, TriangleAlert } from 'lucide-react';
import './StatusNotice.css';
import { useLoadingIndicator } from './ContentLoadingBoundary';
import { LoadingLogo } from './LoadingLogo';
import { isReportedOutageText, useServiceUnavailable } from '../../shared/api/serviceAvailability';

export type NoticeTone = 'error' | 'warning' | 'info' | 'success' | 'neutral' | 'loading';

/** A visual cue accompanies the message; the text remains its accessible name. */
export function StateIcon({ tone = 'neutral', size = 18 }: { tone?: NoticeTone; size?: number }) {
  if (tone === 'loading')
    return <LoadingLogo size={size} className="state-icon state-icon--loading" />;
  const Icon = {
    error: CircleAlert,
    warning: TriangleAlert,
    info: Info,
    success: CircleCheck,
    neutral: Inbox
  }[tone];
  return (
    <Icon className={`state-icon state-icon--${tone}`} size={size} aria-hidden focusable="false" />
  );
}

/** Local feedback keeps the surrounding form, list and draft mounted. */
export function StatusNotice({
  as: Tag = 'div',
  tone = 'info',
  children,
  icon,
  actions,
  placement = 'inline',
  className,
  role,
  ...props
}: Omit<HTMLAttributes<HTMLElement>, 'children'> & {
  as?: 'div' | 'p' | 'span' | 'section' | 'small' | 'strong';
  tone?: NoticeTone;
  children?: ReactNode;
  /** An operation can retain its own indicator while data reads share the loading logo. */
  icon?: ReactNode;
  actions?: ReactNode;
  /** Overlay feedback is anchored to the owning pane and takes no layout space. */
  placement?: 'inline' | 'overlay';
}) {
  // The shell already states an outage; a notice that only repeats it stays out of the way.
  const repeated =
    useServiceUnavailable() &&
    (tone === 'error' || tone === 'warning') &&
    !actions &&
    isReportedOutageText(children);
  const reading = tone === 'loading' && !actions && !icon && typeof children === 'string';
  const showIndicator = useLoadingIndicator(reading);
  if (repeated || (reading && !showIndicator)) return null;
  const inline = Tag === 'span' || Tag === 'small' || Tag === 'strong';
  const Body = Tag === 'div' || Tag === 'section' ? 'div' : 'span';
  const populated =
    Children.toArray(children).some((child) => typeof child !== 'string' || child.trim()) ||
    Boolean(actions);
  return (
    <Tag
      {...props}
      className={[
        'status-notice',
        `status-notice--${tone}`,
        inline && 'status-notice--inline',
        placement === 'overlay' && 'status-notice--overlay',
        !populated && 'status-notice--empty',
        className
      ]
        .filter(Boolean)
        .join(' ')}
      role={role ?? (tone === 'error' ? 'alert' : undefined)}
      aria-busy={tone === 'loading' || props['aria-busy'] || undefined}
    >
      {populated && (icon ?? <StateIcon tone={tone} />)}
      {populated && <Body className="status-notice-content">{children}</Body>}
      {actions && <Body className="status-notice-actions">{actions}</Body>}
    </Tag>
  );
}
