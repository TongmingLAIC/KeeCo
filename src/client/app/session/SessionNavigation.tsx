import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { TimelineNavigationButton } from '@keeco/components/advanced/TimelineNavigationButton';
import { useEffect, useRef, useState, type CSSProperties, type RefObject } from 'react';
import { ChevronUp, Loader2 } from 'lucide-react';
import type { SessionItemView } from './types';
import './SessionNavigation.css';

export interface SessionNavigationEntry {
  key: string;
  question: string;
  answer: string;
  item?: SessionItemView;
}

export default function SessionNavigation({
  entries,
  scrollRef,
  contentRef,
  onNavigate,
  hasOlder,
  loadingOlder,
  onLoadOlder
}: {
  entries: SessionNavigationEntry[];
  scrollRef: RefObject<HTMLDivElement | null>;
  contentRef: RefObject<HTMLDivElement | null>;
  onNavigate: (key: string) => void;
  hasOlder: boolean;
  loadingOlder: boolean;
  onLoadOlder?: () => Promise<void>;
}) {
  useInterfaceLanguage();
  const [active, setActive] = useState<string>();
  const [preview, setPreview] = useState<{ key: string; top: number }>();
  const rootRef = useRef<HTMLElement>(null);
  const railRef = useRef<HTMLDivElement>(null);
  const markerEntries = entries.length > 5 ? entries : [];
  const keys = JSON.stringify(markerEntries.map((entry) => entry.key));
  useEffect(() => {
    const scroll = scrollRef.current;
    if (!scroll || !markerEntries.length) return;
    const rounds = Array.from(
      scroll.querySelectorAll<HTMLElement>('.sess-round[data-timeline-anchor]')
    );
    const update = () => {
      const top = scroll.getBoundingClientRect().top + 48;
      let current = rounds[0];
      for (const round of rounds) {
        if (round.getBoundingClientRect().top <= top) current = round;
        else break;
      }
      setActive(current?.dataset.timelineAnchor);
    };
    let frame: number | undefined;
    const scheduleUpdate = () => {
      if (frame !== undefined) return;
      frame = window.requestAnimationFrame(() => {
        frame = undefined;
        update();
      });
    };
    update();
    scroll.addEventListener('scroll', scheduleUpdate, { passive: true });
    const observer =
      typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(scheduleUpdate);
    if (contentRef.current) observer?.observe(contentRef.current);
    observer?.observe(scroll);
    return () => {
      if (frame !== undefined) window.cancelAnimationFrame(frame);
      scroll.removeEventListener('scroll', scheduleUpdate);
      observer?.disconnect();
    };
  }, [keys, markerEntries.length, scrollRef, contentRef]);
  useEffect(() => {
    const rail = railRef.current;
    const current = rail?.querySelector<HTMLElement>('[aria-current]');
    if (!rail || !current) return;
    const viewport = rail.getBoundingClientRect();
    const rect = current.getBoundingClientRect();
    if (rect.top < viewport.top) rail.scrollTop += rect.top - viewport.top;
    else if (rect.bottom > viewport.bottom) rail.scrollTop += rect.bottom - viewport.bottom;
  }, [active, keys]);
  const selected = markerEntries.find((entry) => entry.key === preview?.key);
  const previewIndex = markerEntries.findIndex((entry) => entry.key === preview?.key);
  const show = (entry: SessionNavigationEntry, button: HTMLElement) => {
    const root = rootRef.current?.getBoundingClientRect();
    if (!root) return;
    setPreview({
      key: entry.key,
      top: Math.max(0, Math.min(button.getBoundingClientRect().top - root.top, root.height - 144))
    });
  };
  const loadOlder = hasOlder ? onLoadOlder : undefined;
  if (!entries.length || (!markerEntries.length && !loadOlder)) return null;
  return (
    <nav
      className="sess-navigation"
      aria-label={interfaceCopy('对话导航')}
      ref={rootRef}
      onMouseLeave={() => setPreview(undefined)}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) setPreview(undefined);
      }}
      onKeyDown={(event) => {
        if (event.key === 'Escape') {
          setPreview(undefined);
          event.stopPropagation();
        }
      }}
    >
      <div className="sess-navigation-rail" ref={railRef} onScroll={() => setPreview(undefined)}>
        {loadOlder ? (
          <TimelineNavigationButton
            htmlType="button"
            kind="history"
            aria-label={interfaceCopy('加载更早的对话')}
            title={interfaceCopy('加载更早的对话')}
            disabled={loadingOlder}
            onClick={() => void loadOlder()}
          >
            {loadingOlder ? (
              <Loader2 size={13} className="sess-spinner" />
            ) : (
              <ChevronUp size={13} />
            )}
          </TimelineNavigationButton>
        ) : null}
        {markerEntries.map((entry, index) => {
          // A soft falloff around the hovered/focused round; reading position
          // remains a separate color state, even when previewing another round.
          const proximity =
            previewIndex < 0 ? 0 : Math.max(0, 1 - Math.abs(index - previewIndex) / 5) ** 2;
          return (
            <TimelineNavigationButton
              htmlType="button"
              key={entry.key}
              aria-label={interfaceCopy('第 {{v0}} 轮：{{v1}}', {
                v0: index + 1,
                v1: entry.question.slice(0, 80)
              })}
              aria-current={active === entry.key ? 'step' : undefined}
              style={{ '--navigation-proximity': proximity } as CSSProperties}
              onMouseEnter={(event) => show(entry, event.currentTarget)}
              onFocus={(event) => show(entry, event.currentTarget)}
              onClick={() => onNavigate(entry.key)}
            >
              <span className="sess-navigation-tick" aria-hidden="true" />
            </TimelineNavigationButton>
          );
        })}
      </div>
      {selected && preview ? (
        <div className="sess-navigation-preview" style={{ top: preview.top }}>
          <TimelineNavigationButton
            htmlType="button"
            kind="excerpt"
            onClick={() => onNavigate(selected.key)}
            aria-label={interfaceCopy('跳转到这轮对话')}
          >
            <strong>{selected.question}</strong>
            <StatusNotice as="span" tone={selected.answer ? 'info' : 'neutral'}>
              {selected.answer || interfaceCopy('暂无回复')}
            </StatusNotice>
          </TimelineNavigationButton>
        </div>
      ) : null}
    </nav>
  );
}
