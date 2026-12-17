import { Search } from 'lucide-react';
import type { ReactNode } from 'react';
import './capabilities.css';

export function CapabilityStatus({
  children,
  tone = 'neutral'
}: {
  children: ReactNode;
  tone?: 'neutral' | 'success' | 'muted' | 'warning';
}) {
  return (
    <span className={`cap-status cap-status--${tone}`}>
      <span aria-hidden />
      {children}
    </span>
  );
}
export function CapabilityEmpty({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <div className="cap-empty">
      <Search size={25} aria-hidden />
      <h3>{title}</h3>
      {children && <p>{children}</p>}
    </div>
  );
}
