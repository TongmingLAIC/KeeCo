import type { ReactNode } from 'react';
import { GitHubLogo } from '@keeco/shared/assets/logos/vendors';
import { sessionActionMark } from '@keeco/shared/assets/logos/sessionAction';
import './SessionActionCard.css';

export type SessionActionField = { label: string; value: ReactNode };

function ProviderMark({ provider }: { provider: string }) {
  if (provider.toLowerCase() === 'github') return <GitHubLogo />;
  const { src, inset } = sessionActionMark(provider);
  return <img alt="" src={src} data-full={!inset || undefined} />;
}

/** The caller owns each decision and the receipt it applies to. */
export function SessionActionCard({
  provider,
  title,
  status,
  label,
  tone = 'info',
  icon,
  pager,
  fields,
  note,
  children,
  actions
}: {
  provider: string;
  title: string;
  status: string;
  label?: string;
  tone?: 'info' | 'warning' | 'success' | 'neutral';
  icon?: ReactNode;
  pager?: ReactNode;
  fields: SessionActionField[];
  note?: ReactNode;
  children?: ReactNode;
  actions?: ReactNode;
}) {
  return (
    <article className="session-action-card" aria-label={label ?? title}>
      <header>
        <span className="session-action-provider">
          <span aria-hidden>{icon ?? <ProviderMark provider={provider} />}</span>
          <bdi>{provider}</bdi>
        </span>
        <span className="session-action-status" data-tone={tone}>
          {status}
        </span>
        {pager}
      </header>
      <h3 dir="auto">{title}</h3>
      {fields.length > 0 && (
        <dl>
          {fields.map(({ label, value }, index) => (
            <div key={index}>
              <dt>{label}</dt>
              <dd dir="auto">{value}</dd>
            </div>
          ))}
        </dl>
      )}
      {note && <div className="session-action-note">{note}</div>}
      {children}
      {actions && <div className="session-action-buttons">{actions}</div>}
    </article>
  );
}
