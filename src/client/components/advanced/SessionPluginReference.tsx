import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { Button, Modal, PickerPopover, Tooltip } from '@keeco/components/basic';
import { interfaceCopy as copy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { ArrowUpRight, Check, ChevronRight, X } from 'lucide-react';
import { useRef, useState, type ReactNode } from 'react';
import { CapabilityCatalogMark } from '@keeco/shared/icons/CapabilityCatalogMark';
import './SessionPluginReference.css';

export interface SessionPluginReferenceInfo {
  name: string;
  mark?: ReactNode;
  summary?: string;
  version?: string;
  publisher?: string;
  capabilities: readonly { id: string; name: string; selected?: boolean }[];
}

export type DraftPluginReference = SessionPluginReferenceInfo & { id: string; onRemove(): void };

const inlinePluginLimit = 2;

export function SessionPluginListTitle({ label, count }: { label: string; count: number }) {
  return (
    <span className="session-plugin-list-title">
      {label}
      <span aria-hidden="true">{copy('{{v0}} 个', { v0: count })}</span>
    </span>
  );
}

export function SessionPluginReferenceStrip({
  references,
  readOnly,
  open,
  onOpenChange,
  focusInput
}: {
  references: readonly DraftPluginReference[];
  readOnly: boolean;
  open: boolean;
  onOpenChange(open: boolean): void;
  focusInput(): void;
}) {
  useInterfaceLanguage();
  const remaining = references.length - inlinePluginLimit;
  const showAll = copy('查看全部 {{v0}} 个已选插件', { v0: references.length });
  return (
    <div className="session-plugin-reference-strip" role="group" aria-label={copy('本轮插件')}>
      {references.slice(0, inlinePluginLimit).map((ref) => (
        <SessionPluginReference
          key={ref.id}
          info={ref}
          onRemove={
            readOnly
              ? undefined
              : () => {
                  ref.onRemove();
                  focusInput();
                }
          }
        />
      ))}
      {remaining > 0 && (
        <Tooltip
          title={open ? null : showAll}
          mouseEnterDelay={0.2}
          placement="top"
          trigger={['hover', 'focus']}
          arrow={false}
        >
          <button
            type="button"
            className="session-plugin-reference session-plugin-reference__overflow"
            aria-label={showAll}
            aria-haspopup="dialog"
            aria-expanded={open}
            onClick={() => onOpenChange(true)}
          >
            +{remaining}
          </button>
        </Tooltip>
      )}
      <Modal
        open={open}
        title={<SessionPluginListTitle label={copy('已选插件')} count={references.length} />}
        footer={null}
        destroyOnHidden
        onCancel={() => onOpenChange(false)}
        afterClose={() => {
          if (remaining <= 0) focusInput();
        }}
      >
        <ul className="session-plugin-reference-list">
          {references.map((ref) => (
            <li key={ref.id}>
              <SessionPluginReference info={ref} listItem />
              {!readOnly && (
                <Button
                  type="text"
                  aria-label={copy('移除 {{v0}}', { v0: ref.name })}
                  icon={<X size={16} aria-hidden />}
                  onClick={(event) => {
                    const row = event.currentTarget.closest('li');
                    (row?.nextElementSibling ?? row?.previousElementSibling)
                      ?.querySelector('button')
                      ?.focus();
                    ref.onRemove();
                    if (references.length === 1) {
                      onOpenChange(false);
                      focusInput();
                    }
                  }}
                />
              )}
            </li>
          ))}
        </ul>
      </Modal>
    </div>
  );
}

/** Read-only presentation shared by catalogue-backed drafts and sealed message snapshots. */
export function SessionPluginReference({
  info,
  history = false,
  grouped = false,
  listItem = false,
  label = info.name,
  onRemove,
  onOpenDetails
}: {
  info: SessionPluginReferenceInfo;
  history?: boolean;
  grouped?: boolean;
  listItem?: boolean;
  label?: string;
  onRemove?: () => void;
  onOpenDetails?: () => void;
}) {
  useInterfaceLanguage();
  const [open, setOpen] = useState(false);
  const [details, setDetails] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const detailAction = useRef<HTMLButtonElement>(null);
  const keyboard = useRef(false);
  const chip = (
    <>
      <span className="session-plugin-reference__mini" aria-hidden>
        {info.mark ?? <CapabilityCatalogMark category="plugins" size={16} />}
      </span>
      <span>{label.replace(/^@/, '')}</span>
    </>
  );
  return (
    <>
      {listItem ? (
        <button
          type="button"
          ref={trigger}
          className="session-plugin-reference session-plugin-reference__row"
          aria-haspopup="dialog"
          onClick={onOpenDetails ?? (() => setDetails(true))}
        >
          {chip}
          <ChevronRight size={14} aria-hidden />
        </button>
      ) : (
        <PickerPopover
          open={open && !details}
          onOpenChange={setOpen}
          rootClassName="session-plugin-preview-popover"
          placement={history ? 'bottomRight' : 'topLeft'}
          trigger={['hover', 'click']}
          mouseEnterDelay={0.15}
          mouseLeaveDelay={0.2}
          destroyOnHidden
          afterOpenChange={(visible) => {
            if (visible && keyboard.current) detailAction.current?.focus();
            keyboard.current = false;
          }}
          content={
            <div
              role="dialog"
              aria-label={info.name}
              className="session-plugin-reference__preview"
              onBlur={(event) => {
                if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget))
                  setOpen(false);
              }}
              onKeyDown={(event) => {
                if (event.key === 'Escape') {
                  event.stopPropagation();
                  setOpen(false);
                  trigger.current?.focus();
                }
              }}
            >
              <PluginIdentity info={info} />
              {info.summary && <p>{info.summary}</p>}
              <div className="session-plugin-reference__actions">
                <Button
                  ref={detailAction}
                  type="text"
                  onClick={() => {
                    setOpen(false);
                    setDetails(true);
                  }}
                >
                  {copy('查看详情')} <ArrowUpRight size={14} aria-hidden />
                </Button>
                {onRemove && (
                  <Button type="text" icon={<X size={14} aria-hidden />} onClick={onRemove}>
                    {copy('移除引用')}
                  </Button>
                )}
              </div>
            </div>
          }
        >
          <button
            type="button"
            ref={trigger}
            className="session-plugin-reference"
            data-history={history || undefined}
            data-grouped={grouped || undefined}
            aria-label={copy('插件：{{v0}}', { v0: info.name })}
            aria-haspopup="dialog"
            aria-expanded={open && !details}
            onKeyDown={(event) => {
              if (['Enter', ' ', 'ArrowDown'].includes(event.key)) {
                event.preventDefault();
                if (open) detailAction.current?.focus();
                else {
                  keyboard.current = true;
                  setOpen(true);
                }
              } else if (event.key === 'Escape') setOpen(false);
            }}
          >
            {chip}
          </button>
        </PickerPopover>
      )}
      {details && (
        <SessionPluginReferenceDetails
          info={info}
          history={history}
          onClose={() => {
            setDetails(false);
            requestAnimationFrame(() => trigger.current?.focus());
          }}
        />
      )}
    </>
  );
}

function PluginIdentity({ info }: { info: SessionPluginReferenceInfo }) {
  const meta = [info.publisher, info.version && copy('版本 {{v0}}', { v0: info.version })]
    .filter(Boolean)
    .join(' · ');
  return (
    <div className="session-plugin-reference__identity">
      <span className="session-plugin-reference__mark">
        {info.mark ?? <CapabilityCatalogMark category="plugins" size={20} />}
      </span>
      <div>
        <strong>{info.name}</strong>
        {meta && <small>{meta}</small>}
      </div>
    </div>
  );
}

export function SessionPluginReferenceDetails({
  info,
  history,
  onClose
}: {
  info: SessionPluginReferenceInfo;
  history: boolean;
  onClose: () => void;
}) {
  const heading = history ? copy('本轮所选能力') : copy('能力列表');
  return (
    <Modal open title={copy('插件详情')} overlaySize="standard" footer={null} onCancel={onClose}>
      <div className="session-plugin-reference__detail">
        <PluginIdentity info={info} />
        {info.summary && <p>{info.summary}</p>}
        <h3>{heading}</h3>
        {info.capabilities.length ? (
          <ul aria-label={heading}>
            {info.capabilities.map((ability) => (
              <li key={ability.id}>
                <span>{ability.name}</span>
                {ability.selected && (
                  <small>
                    <Check size={14} aria-hidden />
                    {copy('已选')}
                  </small>
                )}
              </li>
            ))}
          </ul>
        ) : (
          <StatusNotice as="p" tone={history ? 'info' : 'neutral'}>
            {copy(history ? '发送时未记录具体能力。' : '暂无可展示的能力。')}
          </StatusNotice>
        )}
      </div>
    </Modal>
  );
}
