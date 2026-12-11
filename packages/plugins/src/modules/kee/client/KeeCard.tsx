import { ChevronDown, ChevronUp } from 'lucide-react';
import { useId, useState, type ReactNode } from 'react';
import { Button, IconButton, Tooltip, type IconButtonProps } from '@keeco/components/basic';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';

export function KeeActionButton({ label, ...props }: IconButtonProps) {
  return (
    <Tooltip title={label} trigger={['hover', 'focus']}>
      <IconButton {...props} label={label} size="small" title={undefined} />
    </Tooltip>
  );
}

export function KeeFullTextButton({
  bodyId,
  expanded,
  label = copy(expanded ? '收起全文' : '展开全文'),
  onToggle
}: {
  bodyId: string;
  expanded: boolean;
  label?: string;
  onToggle: () => void;
}) {
  const Icon = expanded ? ChevronUp : ChevronDown;
  return (
    <KeeActionButton
      label={label}
      icon={<Icon size={16} aria-hidden />}
      aria-controls={bodyId}
      aria-expanded={expanded}
      onClick={onToggle}
    />
  );
}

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
  expandLabel = copy('展开'),
  actions,
  children,
  className = ''
}: {
  expandLabel?: string;
  actions?: ReactNode;
  children: ReactNode;
  className?: string;
}) {
  const [open, setOpen] = useState(false);
  const id = useId();
  return (
    <div className={'kee-disclosure ' + className} data-open={open || undefined}>
      <div className="kee-disclosure-actions">
        <KeeFullTextButton
          bodyId={id}
          expanded={open}
          label={open ? copy('收起') : expandLabel}
          onToggle={() => setOpen((value) => !value)}
        />
        {actions}
      </div>
      <div id={id} hidden={!open}>
        {open && children}
      </div>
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
