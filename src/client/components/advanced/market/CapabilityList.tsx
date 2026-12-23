import { useId, type ReactNode } from 'react';
import { ButtonDefaultType } from '../../basic/Controls';
import { LoadingLogo, loadingMarkSize } from '../../basic/LoadingLogo';
import { useContentLoading, useLoadingIndicator } from '../../basic/ContentLoadingBoundary';
import { Link, type LinkProps } from 'react-router-dom';
import './CapabilityList.css';

/** A catalog section owns its heading, optional controls, and semantic list. */
export function CapabilityList({
  title,
  controls,
  notice,
  children,
  layout = 'grid',
  heading = true
}: {
  title: string;
  controls?: ReactNode;
  notice?: ReactNode;
  children: ReactNode;
  /** Cards use two columns, add columns on a wide section, and become one column when narrow. */
  layout?: 'list' | 'grid';
  /** A list that is the page's only group has no heading of its own. */
  heading?: boolean;
}) {
  const headingId = useId();
  if (!heading) return <CapabilityCardGrid>{children}</CapabilityCardGrid>;
  return (
    <section className="capability-list-section" aria-labelledby={headingId}>
      <header>
        <h2 id={headingId}>{title}</h2>
        {controls}
      </header>
      {notice}
      <ul className="capability-list" data-layout={layout}>
        {children}
      </ul>
    </section>
  );
}

/** The catalog card grid without a section heading, for a page that already has one. */
export function CapabilityCardGrid({ children }: { children: ReactNode }) {
  return (
    <div className="capability-list-section">
      <ul className="capability-list" data-layout="grid" data-width="parent">
        {children}
      </ul>
    </div>
  );
}

/** Occupies the results slot while its first set of records loads. */
export function CapabilityListSkeleton({
  label,
  heading = false,
  layout = 'grid',
  fullWidth = !heading,
  count = 3,
  decorative = false
}: {
  label: string;
  heading?: boolean;
  layout?: 'list' | 'grid';
  fullWidth?: boolean;
  count?: number;
  /** The owning surface already provides its loading status. */
  decorative?: boolean;
}) {
  useContentLoading(!decorative);
  const showIndicator = useLoadingIndicator(!decorative);
  return (
    <div
      className="capability-list-section capability-list-skeleton loading-placeholder"
      role={showIndicator ? 'status' : undefined}
      aria-label={showIndicator ? label : undefined}
      aria-busy={showIndicator || undefined}
      aria-hidden={!showIndicator || undefined}
    >
      {showIndicator && (
        <span className="loading-placeholder-indicator">
          <LoadingLogo size={loadingMarkSize.section} />
        </span>
      )}
      {heading && (
        <header aria-hidden="true" className={decorative ? undefined : 'loading-placeholder-shape'}>
          <span className="capability-list-skeleton-heading" />
        </header>
      )}
      <ul
        aria-hidden="true"
        className={decorative ? 'capability-list' : 'capability-list loading-placeholder-shape'}
        data-layout={layout}
        data-width={fullWidth ? 'parent' : undefined}
      >
        {Array.from({ length: count }, (_, row) => (
          <li className="capability-list-item" key={row}>
            <span className="capability-item-icon" />
            <span className="capability-item-title">
              <span />
            </span>
            <span className="capability-item-body">
              <span />
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}

/** Keep independent controls and source links outside the native detail link. */
export function CapabilityListItem({
  name,
  icon,
  status,
  identifier,
  description,
  meta,
  interactiveMeta,
  source,
  actions,
  children,
  link,
  onOpen,
  focusKey
}: {
  name: string;
  icon: ReactNode;
  status?: ReactNode;
  identifier?: string;
  description?: string;
  meta?: ReactNode;
  /** A row with its own controls must stay outside the detail link. */
  interactiveMeta?: boolean;
  source?: ReactNode;
  actions?: ReactNode;
  children?: ReactNode;
  link?: LinkProps;
  /** Opens an in-page detail when the card is not a navigation link. */
  onOpen?: () => void;
  focusKey?: string;
}) {
  const metadata = meta && <span className="capability-item-meta">{meta}</span>;
  const identity = (
    <>
      <span className="capability-item-icon" aria-hidden>
        {icon}
      </span>
      <span className="capability-item-title">
        <strong>{name}</strong>
        {status}
      </span>
      {!interactiveMeta && metadata}
      {(description || identifier) && (
        <span className="capability-item-body">
          {description && <span className="capability-item-summary">{description}</span>}
          {identifier && <code>{identifier}</code>}
        </span>
      )}
    </>
  );
  return (
    <li className="capability-list-item">
      {link ? (
        <Link {...link} data-plugin-key={focusKey} className="capability-item-main">
          {identity}
        </Link>
      ) : onOpen ? (
        <button
          type="button"
          data-plugin-key={focusKey}
          className="capability-item-main"
          onClick={onOpen}
        >
          {identity}
        </button>
      ) : (
        <div className="capability-item-main">{identity}</div>
      )}
      {interactiveMeta && metadata}
      {actions && (
        <div className="capability-item-actions">
          <ButtonDefaultType.Provider value="text">{actions}</ButtonDefaultType.Provider>
        </div>
      )}
      {source && <div className="capability-item-source">{source}</div>}
      {children && <div className="capability-item-content">{children}</div>}
    </li>
  );
}
