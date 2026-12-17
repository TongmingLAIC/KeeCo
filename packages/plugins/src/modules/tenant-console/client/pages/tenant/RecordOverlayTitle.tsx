import type { ReactNode } from 'react';
import type { LucideIcon } from 'lucide-react';
import './RecordOverlayTitle.css';

export function RecordOverlayTitle({
  icon: Icon,
  children,
  tone
}: {
  icon: LucideIcon;
  children: ReactNode;
  tone?: 'warning' | 'danger';
}) {
  return (
    <span className="record-overlay-title" data-tone={tone}>
      <span aria-hidden>
        <Icon size={20} />
      </span>
      <span>{children}</span>
    </span>
  );
}
