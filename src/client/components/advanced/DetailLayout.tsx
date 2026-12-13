import type { ReactNode } from 'react';
import { CopyableText } from '../basic/CopyableText';
import './DetailLayout.css';

/** Identity block at the top of a detail drawer or detail page body. */
export function DetailSummary({
  icon,
  title,
  meta,
  subtitle,
  actions
}: {
  icon?: ReactNode;
  title: ReactNode;
  /** Status tags beside the title. */
  meta?: ReactNode;
  subtitle?: ReactNode;
  actions?: ReactNode;
}) {
  return (
    <header className="keeco-detail-summary">
      {icon && (
        <span className="keeco-detail-icon" aria-hidden>
          {icon}
        </span>
      )}
      <div className="keeco-detail-titles">
        <div className="keeco-detail-title-row">
          <h2>{title}</h2>
          {meta && <span className="keeco-detail-meta">{meta}</span>}
        </div>
        {subtitle && <p>{subtitle}</p>}
      </div>
      {actions && <div className="keeco-detail-actions">{actions}</div>}
    </header>
  );
}

/** One titled group of facts; sections stack with a divider between them. */
export function DetailSection({
  title,
  description,
  extra,
  children
}: {
  title: ReactNode;
  description?: ReactNode;
  extra?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section className="keeco-detail-section">
      <header>
        <div>
          <h3>{title}</h3>
          {description && <p>{description}</p>}
        </div>
        {extra && <div className="keeco-detail-section-extra">{extra}</div>}
      </header>
      {children}
    </section>
  );
}

export interface DetailField {
  key?: string;
  label: ReactNode;
  value: ReactNode;
  /** Spans the full row, for long text and lists. */
  wide?: boolean;
  /** Identifier: monospace with a copy control. Pass the raw string as `value`. */
  copy?: boolean;
}

function fieldValue(field: DetailField) {
  if (field.value == null || field.value === '') return '—';
  if (field.copy && (typeof field.value === 'string' || typeof field.value === 'number')) {
    return <CopyableText className="keeco-field-id" value={field.value} />;
  }
  return field.value;
}

/** Label-over-value facts in one or two columns. Empty values render as a dash. */
export function FieldGrid({
  items,
  columns = 2
}: {
  items: ReadonlyArray<DetailField | false | null | undefined | '' | 0>;
  columns?: 1 | 2;
}) {
  return (
    <dl className="keeco-field-grid" data-columns={columns}>
      {items.filter(Boolean).map((field, index) => {
        const item = field as DetailField;
        return (
          <div key={item.key ?? index} className="keeco-field" data-wide={item.wide || undefined}>
            <dt>{item.label}</dt>
            <dd>{fieldValue(item)}</dd>
          </div>
        );
      })}
    </dl>
  );
}
