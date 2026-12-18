import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import './PluginConnectionSection.css';
import { useRef, useState, type ReactNode } from 'react';
import { KeyRound, ShieldCheck } from 'lucide-react';
import { Button, Modal } from '@keeco/components/basic';
import { UnifiedSearchInput } from '@keeco/components/basic/UnifiedSearchInput';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';

export function PluginAccessPanel({
  title,
  action,
  children,
  renderDialog,
  open: controlledOpen,
  onOpenChange
}: {
  title: string;
  action: string;
  children?: ReactNode;
  renderDialog?: (close: () => void) => ReactNode;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
}) {
  const [internalOpen, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const open = controlledOpen ?? internalOpen;
  function change(next: boolean) {
    if (controlledOpen === undefined) setOpen(next);
    onOpenChange?.(next);
  }
  function close() {
    change(false);
    requestAnimationFrame(() => trigger.current?.focus({ preventScroll: true }));
  }
  return (
    <>
      <div className="plugin-access-summary">
        <ShieldCheck size={20} aria-hidden />
        <strong>{title}</strong>
        <Button
          ref={trigger}
          presentation="secondary-surface"
          variant="outlined"
          size="small"
          aria-haspopup="dialog"
          aria-label={`${title} · ${action}`}
          onClick={() => change(true)}
        >
          {action}
        </Button>
      </div>
      {open &&
        (renderDialog ? (
          renderDialog(close)
        ) : (
          <Modal
            open
            overlaySize="standard"
            mobileFullscreen
            title={title}
            footer={null}
            onCancel={close}
          >
            {children}
          </Modal>
        ))}
    </>
  );
}

export function PluginOperationList({
  operations
}: {
  operations: { id: string; title: string; content?: ReactNode }[];
}) {
  const [filter, setFilter] = useState('');
  const query = filter.trim().toLocaleLowerCase();
  const matches = query
    ? operations.filter(({ title, id }) => (title + ' ' + id).toLocaleLowerCase().includes(query))
    : operations;
  return (
    <>
      {operations.length >= 8 && (
        <div className="plugin-operation-search">
          <UnifiedSearchInput
            value={filter}
            onChange={setFilter}
            allowClear
            showSearchButton={false}
            aria-label={copy('搜索权限')}
            placeholder={copy('搜索权限')}
          />
          <small aria-live="polite">{copy('{{count}} 项操作', { count: matches.length })}</small>
        </div>
      )}
      {matches.length ? (
        <ul className="plugin-operation-list">
          {matches.map((op) => (
            <li key={op.id}>
              {op.content ?? (
                <span className="plugin-operation-label">
                  <KeyRound size={16} aria-hidden />
                  {op.title}
                </span>
              )}
            </li>
          ))}
        </ul>
      ) : (
        <StatusNotice as="p" tone={query ? 'warning' : 'info'} role="status">
          {copy(query ? '没有匹配的权限。' : '此服务未声明可授权的操作。')}
        </StatusNotice>
      )}
    </>
  );
}
