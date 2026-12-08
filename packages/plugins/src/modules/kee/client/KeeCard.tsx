import { useId, useState, type ReactNode } from 'react';
import { Button, ListItemButton } from '@keeco/components/basic';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';

export function KeeCard({
  title,
  action,
  children,
  className = ''
}: {
  title: ReactNode;
  action?: ReactNode;
  children: ReactNode;
  className?: string;
}) {
  const id = useId();
  return (
    <section className={'kee-card ' + className} aria-labelledby={id}>
      <div className="kee-card-header">
        <h2 id={id}>{title}</h2>
        {action}
      </div>
      {children}
    </section>
  );
}

export function KeeLoadFailure({ title, retry }: { title: string; retry: () => unknown }) {
  return (
    <StatusNotice
      tone="error"
      actions={<Button onClick={() => void retry()}>{copy('重试')}</Button>}
    >
      {title}
    </StatusNotice>
  );
}

export function KeeDisclosure({
  title,
  expandLabel = copy('展开'),
  children,
  className = ''
}: {
  title?: string;
  expandLabel?: string;
  children: ReactNode;
  className?: string;
}) {
  const [open, setOpen] = useState(false);
  const id = useId();
  return (
    <div className={'kee-disclosure ' + className} data-open={open || undefined}>
      <ListItemButton
        variant="row"
        className="kee-disclosure-toggle"
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        onClick={() => setOpen((value) => !value)}
      >
        {title && <span>{title}</span>}
        <span className="kee-disclosure-action">{open ? copy('收起') : expandLabel}</span>
      </ListItemButton>
      {open && <div id={id}>{children}</div>}
    </div>
  );
}

export function KeeBadge({
  children,
  tone = 'neutral',
  live = false
}: {
  children: ReactNode;
  tone?: 'neutral' | 'success' | 'info' | 'warning' | 'error';
  live?: boolean;
}) {
  return (
    <span className="kee-badge" data-tone={tone} role={live ? 'status' : undefined}>
      {children}
    </span>
  );
}
