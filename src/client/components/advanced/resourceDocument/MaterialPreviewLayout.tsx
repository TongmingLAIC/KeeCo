import './MaterialPreviewLayout.css';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import { useNativeOverlayBackClaim } from '../../../shared/hooks/useNativeBackIntent';
import { useMobileForm } from '../../../shared/hooks/useMobileForm';
import { useLayoutEffect, useRef, type ReactNode } from 'react';

/** Keep the list mounted with its filter, loaded pages, focus and reading position. */
export function MaterialPreviewLayout({
  children,
  preview,
  previewKey,
  replaceList = false,
  onReturn
}: {
  children: ReactNode;
  preview?: ReactNode;
  previewKey?: string | undefined;
  replaceList?: boolean;
  onReturn?: () => void;
}) {
  const compact = useMobileForm();
  const pane = useRef<HTMLElement>(null);
  const position = useRef<{ row: HTMLElement; area: HTMLElement | null; top: number } | null>(null);
  const open = Boolean(preview);
  useNativeOverlayBackClaim(open && compact && Boolean(onReturn), onReturn);
  useLayoutEffect(() => {
    if (open) {
      pane.current?.focus({ preventScroll: true });
    } else if (position.current) {
      const { row, area, top } = position.current;
      if (area) area.scrollTop = top;
      if (row.isConnected) row.focus({ preventScroll: true });
      position.current = null;
    }
  }, [open]);
  useLayoutEffect(() => {
    if (open && pane.current) pane.current.scrollTop = 0;
  }, [open, previewKey]);
  function rememberOrigin(target: EventTarget | null) {
    if (!(target instanceof HTMLElement)) return;
    const row = target.closest<HTMLElement>(
      '.file-system-entry button,.knowledge-entry-open,.materials-catalog-row,[data-material-entry]'
    );
    if (!row) return;
    const area = row.closest<HTMLElement>('.file-system-content,.material-list');
    position.current = {
      row,
      area,
      top: open && position.current ? position.current.top : (area?.scrollTop ?? 0)
    };
  }
  return (
    <div className="material-preview-layout" data-open={open} data-replace={replaceList}>
      <div
        className="material-list"
        hidden={replaceList && open}
        onFocusCapture={(event) => rememberOrigin(event.target)}
        onClickCapture={(event) => rememberOrigin(event.target)}
      >
        {children}
      </div>
      {open && (
        <section
          aria-label={interfaceCopy('预览')}
          className="material-preview"
          tabIndex={-1}
          ref={pane}
          onKeyDown={(event) => {
            if (
              !replaceList ||
              !onReturn ||
              event.key !== 'Escape' ||
              event.defaultPrevented ||
              event.nativeEvent.isComposing ||
              !(event.target instanceof HTMLElement) ||
              !event.currentTarget.contains(event.target) ||
              event.target.closest('input,textarea,[contenteditable="true"],[role="dialog"]')
            )
              return;
            event.preventDefault();
            event.stopPropagation();
            onReturn();
          }}
        >
          {preview}
        </section>
      )}
    </div>
  );
}
