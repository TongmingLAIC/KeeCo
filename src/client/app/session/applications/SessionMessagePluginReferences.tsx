import { PickerPopover, PickerPopoverDialog } from '@keeco/components/basic/PickerPopover';
import {
  SessionPluginListTitle,
  SessionPluginReference,
  SessionPluginReferenceDetails,
  type SessionPluginReferenceInfo
} from '@keeco/components/advanced/SessionPluginReference';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';
import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';

type MessagePluginReference = { index: number; info: SessionPluginReferenceInfo };

function visibleInTwoRows(
  widths: number[],
  available: number,
  gap: number,
  moreWidths: number[]
): number {
  let row = 1;
  let used = 0;
  let visible = 0;
  for (const [index, width] of widths.entries()) {
    if (used > 0 && used + gap + width > available) {
      row += 1;
      used = 0;
    }
    if (row > 2) break;
    used += used > 0 ? gap + width : width;
    const remaining = widths.length - index - 1;
    const more = moreWidths[remaining < 10 ? 0 : 1]!;
    if (!remaining || row < 2 || used + gap + more <= available) visible = index + 1;
  }
  return visible;
}

export function SessionMessagePluginReferences({
  references,
  allReferences,
  children
}: {
  references: MessagePluginReference[];
  allReferences: MessagePluginReference[];
  children?: ReactNode;
}) {
  const probe = useRef<HTMLDivElement>(null);
  const group = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLUListElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const [visible, setVisible] = useState(references.length);
  const [open, setOpen] = useState(false);
  const [details, setDetails] = useState<SessionPluginReferenceInfo>();
  const remaining = references.length - visible;
  const showAll = copy('查看全部 {{v0}} 个本轮插件', { v0: allReferences.length });

  useLayoutEffect(() => {
    const row = probe.current;
    if (!row) return;
    const items = Array.from(row.children);
    const update = () => {
      const available = row.getBoundingClientRect().width;
      if (!available) return;
      const gap = Number.parseFloat(getComputedStyle(row).columnGap) || 0;
      const widths = items.map((item) => item.getBoundingClientRect().width);
      setVisible(visibleInTwoRows(widths.slice(0, -2), available, gap, widths.slice(-2)));
    };
    update();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(update);
    observer.observe(row);
    items.forEach((item) => observer.observe(item));
    return () => observer.disconnect();
  }, [references.length]);

  useLayoutEffect(() => {
    if (remaining <= 0) setOpen(false);
  }, [remaining]);

  const returnFocus = () => (trigger.current ?? group.current?.querySelector('button'))?.focus();

  const message = (
    <div ref={group} className="session-message-plugin-references">
      {/* Keeping all label widths in flow prevents a shrink-to-fit bubble from
          changing width when the visible prefix changes. */}
      <div ref={probe} className="session-message-plugin-probe" aria-hidden="true">
        {references.map(({ index, info }) => (
          <span key={index} className="session-plugin-reference" data-history data-grouped>
            <span className="session-plugin-reference__mini" />
            <span data-label={info.name.replace(/^@/, '')} />
          </span>
        ))}
        {['+9', '+99'].map((count) => (
          <span className="session-plugin-reference session-message-plugin-more" key={count}>
            <span data-label={count} />
          </span>
        ))}
      </div>
      <div className="session-message-plugin-strip" role="group" aria-label={copy('本轮插件')}>
        {references.slice(0, visible).map(({ index, info }) => (
          <SessionPluginReference key={index} info={info} history grouped />
        ))}
        {remaining > 0 && (
          <button
            ref={trigger}
            type="button"
            className="session-plugin-reference session-message-plugin-more"
            aria-label={showAll}
            aria-haspopup="dialog"
            aria-expanded={open}
            onClick={(event) => {
              event.stopPropagation();
              setOpen(!open);
            }}
          >
            +{remaining}
          </button>
        )}
      </div>
      {children}
    </div>
  );

  return (
    <>
      <PickerPopover
        open={remaining > 0 && open}
        onOpenChange={(shown) => {
          if (!shown) setOpen(false);
        }}
        rootClassName="session-message-plugin-popover"
        placement="bottomRight"
        align={{ offset: [0, 12] }}
        trigger="click"
        destroyOnHidden
        afterOpenChange={(shown) => {
          if (shown) list.current?.querySelector('button')?.focus();
        }}
        content={
          <PickerPopoverDialog
            aria-label={copy('本轮插件')}
            className="session-message-plugin-list"
            onDismiss={() => {
              setOpen(false);
              returnFocus();
            }}
          >
            <SessionPluginListTitle label={copy('本轮插件')} count={allReferences.length} />
            <ul ref={list} className="session-plugin-reference-list">
              {allReferences.map(({ index, info }) => (
                <li key={index}>
                  <SessionPluginReference
                    info={info}
                    history
                    listItem
                    onOpenDetails={() => {
                      setOpen(false);
                      setDetails(info);
                    }}
                  />
                </li>
              ))}
            </ul>
          </PickerPopoverDialog>
        }
      >
        {message}
      </PickerPopover>
      {details && (
        <SessionPluginReferenceDetails
          info={details}
          history
          onClose={() => {
            setDetails(undefined);
            requestAnimationFrame(returnFocus);
          }}
        />
      )}
    </>
  );
}
