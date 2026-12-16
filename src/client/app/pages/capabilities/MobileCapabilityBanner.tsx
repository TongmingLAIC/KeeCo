import type { ReactNode } from 'react';
import { Link } from 'react-router-dom';
import chevron from '@keeco/shared/assets/mobile/capabilities/catalog/chevron.svg';
import './MobileCapabilityBanner.css';

export function MobileCapabilityBanner({
  icon,
  title,
  meta,
  description,
  to,
  state
}: {
  icon: ReactNode;
  title: string;
  meta: string;
  description: string;
  to?: string;
  state?: unknown;
}) {
  const content = (
    <>
      <span className="mobile-capability-mark">{icon}</span>
      <span className="mobile-capability-copy">
        <span>
          <strong>{title}</strong>
          {meta && <small>{meta}</small>}
        </span>
        {description && <span>{description}</span>}
      </span>
    </>
  );
  return to ? (
    <Link className="mobile-capability-banner" to={to} state={state}>
      {content}
      <img src={chevron} alt="" />
    </Link>
  ) : (
    <div className="mobile-capability-banner">{content}</div>
  );
}
