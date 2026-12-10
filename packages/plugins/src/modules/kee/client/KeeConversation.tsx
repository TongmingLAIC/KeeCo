import { useId, useLayoutEffect, useRef, useState, type PointerEvent, type ReactNode } from 'react';
import { SplitHandle } from '@keeco/components/basic/SplitHandle';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';

export const DEFAULT_CONVERSATION_SHARE = 50;
const MIN_CONVERSATION_SHARE = 35;
const MAX_CONVERSATION_SHARE = 65;

export function KeeConversation({
  share,
  onResize,
  overview,
  renderSession
}: {
  share: number;
  onResize: (share: number) => void;
  overview: ReactNode;
  renderSession: (heading: ReactNode, scrollIntro?: ReactNode) => ReactNode;
}) {
  const panelId = useId();
  const label = copy('主会话');
  const heading = <h2 className="kee-conversation-heading">{label}</h2>;
  const panel = useRef<HTMLElement>(null);
  const [stacked, setStacked] = useState(false);
  const [resizing, setResizing] = useState(false);
  const drag = useRef<{ pointerId: number; x: number; share: number; available: number } | null>(
    null
  );
  const overviewSection = (
    <section className="kee-conversation-overview" aria-label={copy('工作总览')}>
      {overview}
    </section>
  );

  useLayoutEffect(() => {
    const element = panel.current;
    const workspace = element?.closest('.kee-page');
    if (!element || !workspace) return;
    const update = () => {
      setStacked(
        getComputedStyle(element).getPropertyValue('--kee-conversation-stacked').trim() === '1'
      );
    };
    update();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(update);
    observer.observe(workspace);
    return () => observer.disconnect();
  }, []);

  function resize(next: number) {
    onResize(Math.min(MAX_CONVERSATION_SHARE, Math.max(MIN_CONVERSATION_SHARE, next)));
  }

  function stopResize(event: PointerEvent<HTMLDivElement>) {
    if (drag.current?.pointerId !== event.pointerId) return;
    drag.current = null;
    setResizing(false);
  }

  return (
    <>
      {!stacked && overviewSection}
      <section
        ref={panel}
        id={panelId}
        className="kee-conversation-panel"
        data-stacked={stacked || undefined}
        aria-label={label}
      >
        <SplitHandle
          active={resizing}
          hideWhenCompact={false}
          aria-label={label}
          aria-controls={panelId}
          aria-valuemin={MIN_CONVERSATION_SHARE}
          aria-valuemax={MAX_CONVERSATION_SHARE}
          aria-valuenow={Math.round(share)}
          aria-valuetext={`${Math.round(share)}%`}
          title={copy('拖动调整宽度；双击恢复默认比例')}
          onPointerDown={(event) => {
            if (!event.isPrimary || event.button !== 0 || drag.current) return;
            const available = event.currentTarget.closest('.kee-view-panel')?.clientWidth;
            if (!available) return;
            event.preventDefault();
            drag.current = { pointerId: event.pointerId, x: event.clientX, share, available };
            event.currentTarget.setPointerCapture(event.pointerId);
            setResizing(true);
          }}
          onPointerMove={(event) => {
            const start = drag.current;
            if (start?.pointerId === event.pointerId) {
              resize(start.share + ((start.x - event.clientX) / start.available) * 100);
            }
          }}
          onPointerUp={stopResize}
          onPointerCancel={stopResize}
          onLostPointerCapture={stopResize}
          onDoubleClick={() => resize(DEFAULT_CONVERSATION_SHARE)}
          onKeyDown={(event) => {
            const step = event.shiftKey ? 8 : 2;
            const next =
              event.key === 'ArrowLeft'
                ? share + step
                : event.key === 'ArrowRight'
                  ? share - step
                  : event.key === 'Home'
                    ? MIN_CONVERSATION_SHARE
                    : event.key === 'End'
                      ? MAX_CONVERSATION_SHARE
                      : undefined;
            if (next === undefined) return;
            event.preventDefault();
            resize(next);
          }}
        />
        {renderSession(heading, stacked ? overviewSection : undefined)}
      </section>
    </>
  );
}
