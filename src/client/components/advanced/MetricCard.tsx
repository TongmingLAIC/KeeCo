import type { ReactNode } from 'react';
import { Link } from 'react-router-dom';
import type { LucideIcon } from 'lucide-react';
import { ChevronRight } from 'lucide-react';
import './MetricCard.css';

export type MetricTone = 'neutral' | 'primary' | 'success' | 'warning' | 'error';

interface MetricCardProps {
  label: ReactNode;
  value: ReactNode;
  /** Unit or qualifier rendered after the value, such as 次 or %. */
  unit?: ReactNode;
  /** One caption line under the value: a comparison, a breakdown or the data's age. */
  meta?: ReactNode;
  icon?: LucideIcon;
  tone?: MetricTone;
  /** The list or analysis that explains this figure. */
  to?: string;
  /** The figure is unavailable; the value slot shows a dash and the meta explains why. */
  unavailable?: boolean;
  loading?: boolean;
}

export function MetricCard({
  label,
  value,
  unit,
  meta,
  icon: Icon,
  tone = 'neutral',
  to,
  unavailable = false,
  loading = false
}: MetricCardProps) {
  const body = (
    <>
      <div className="keeco-metric-head">
        <span className="keeco-metric-label">{label}</span>
        {Icon && (
          <span className="keeco-metric-icon" aria-hidden>
            <Icon size={16} />
          </span>
        )}
      </div>
      <div className="keeco-metric-value" aria-busy={loading || undefined}>
        {loading ? (
          <span className="keeco-metric-placeholder" />
        ) : unavailable ? (
          '—'
        ) : (
          <>
            <strong
              title={
                typeof value === 'string' || typeof value === 'number' ? String(value) : undefined
              }
            >
              {value}
            </strong>
            {unit != null && <span className="keeco-metric-unit">{unit}</span>}
          </>
        )}
      </div>
      {meta != null && (
        <div className="keeco-metric-meta" title={typeof meta === 'string' ? meta : undefined}>
          {meta}
        </div>
      )}
      {to && <ChevronRight className="keeco-metric-go" size={16} aria-hidden />}
    </>
  );
  return to ? (
    <Link className="keeco-metric-card" data-tone={tone} to={to}>
      {body}
    </Link>
  ) : (
    <article className="keeco-metric-card" data-tone={tone}>
      {body}
    </article>
  );
}

/** A row of figures that wraps to fewer columns as the content area narrows. */
export function MetricGrid({ children, label }: { children: ReactNode; label?: string }) {
  return (
    <section className="keeco-metric-grid" aria-label={label}>
      {children}
    </section>
  );
}
