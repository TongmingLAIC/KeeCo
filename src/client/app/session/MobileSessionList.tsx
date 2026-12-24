import type { SessionHistoryFields } from '../plugins/sessionHistory';
import {
  createContext,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode
} from 'react';
import { Check, Ellipsis, Pin, PinOff, Trash2, X } from 'lucide-react';
import { Button, IconButton } from '@keeco/components/basic';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { useNativeOverlayBackClaim } from '@keeco/shared/hooks/useNativeBackIntent';
import { androidPresentation } from '@keeco/shared/host/mobilePresentation';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { sessionNavigation } from '../plugins/sessionNavigation';
import { MobileSessionDelete } from './MobileSessionDelete';
import { useSessionPins } from '@keeco/shared/hooks/sessionOrganization';
import { sessionTitle } from '@keeco/shared/sessionTitle';
import { useMobileSessionGesture } from './useMobileSessionGesture';
import '@keeco/components/mobile/MobileSessionControls.css';
import './MobileSessionList.css';

type Session = SessionHistoryFields & {
  id: string;
  title: string;
  revision?: number | undefined;
  projectId?: string | null;
};
type Reveal = { id: string; side: 'left' | 'right' };

export function mobilePinnedFirst<T extends { id: string }>(
  sessions: readonly T[],
  ids: readonly string[]
) {
  const pinned = new Set(ids);
  return ids.length
    ? [...sessions].sort((a, b) => Number(pinned.has(b.id)) - Number(pinned.has(a.id)))
    : sessions;
}

export function useMobileSessionList<T extends Session>({
  sessions,
  active,
  scope,
  hasMore,
  loading,
  failed,
  loadMore,
  onChanged
}: {
  sessions: readonly T[];
  active: boolean;
  scope: string;
  hasMore?: boolean | undefined;
  loading?: boolean | undefined;
  failed?: boolean | undefined;
  loadMore?: (() => void) | undefined;
  onChanged?: (() => void) | undefined;
}) {
  useInterfaceLanguage();
  const pins = useSessionPins();
  const pinned = useMemo(() => new Set(pins.ids), [pins.ids]);
  const byId = useMemo(() => new Map(sessions.map((row) => [row.id, row])), [sessions]);
  const [reveal, setReveal] = useState<Reveal>();
  const [menu, setMenu] = useState<Session>();
  const [deleting, setDeleting] = useState<Session[]>();
  const [selected, setSelected] = useState<Set<string>>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const lastPage = useRef<number | undefined>(undefined);
  const selecting = !!selected;
  const checked = selected ? [...selected].filter((id) => byId.has(id)) : [];
  const all = !!checked.length && checked.length === byId.size && !hasMore;
  const unpin = !!checked.length && checked.every((id) => pinned.has(id));

  function cancel() {
    setReveal(undefined);
    setMenu(undefined);
    setDeleting(undefined);
    setSelected(undefined);
    setBusy(false);
    setError('');
  }

  useLayoutEffect(cancel, [scope, active, pins.identity]);
  useLayoutEffect(() => {
    if (reveal && !byId.has(reveal.id)) setReveal(undefined);
    if (menu && !byId.has(menu.id)) setMenu(undefined);
    if (!selected || (loading && !byId.size)) return;
    if (!byId.size) cancel();
    else if (checked.length !== selected.size)
      setSelected((current) => (current === selected ? new Set(checked) : current));
  }, [byId, loading, reveal, selected, menu]);

  useEffect(() => {
    if (!reveal) return;
    const close = () => setReveal(undefined);
    const outside = (event: PointerEvent) => {
      if (!(
        event.target instanceof Element && event.target.closest('.mobile-history-item[data-side]')
      ))
        close();
    };
    document.addEventListener('pointerdown', outside, true);
    document.addEventListener('scroll', close, true);
    return () => {
      document.removeEventListener('pointerdown', outside, true);
      document.removeEventListener('scroll', close, true);
    };
  }, [reveal]);

  const dismissible = active && !menu && !deleting && (selecting || !!reveal);
  useNativeOverlayBackClaim(dismissible, cancel);
  useEffect(() => {
    if (!dismissible) return;
    const escape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      cancel();
    };
    window.addEventListener('keydown', escape, true);
    return () => window.removeEventListener('keydown', escape, true);
  }, [dismissible]);

  function toggle(id: string) {
    if (!active || busy || !byId.has(id)) return;
    setMenu(undefined);
    setReveal(undefined);
    setError('');
    const next = new Set(selected);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    setSelected(next);
  }

  function startSelecting() {
    if (!active || busy || selecting || !byId.size) return;
    setMenu(undefined);
    setReveal(undefined);
    setError('');
    setSelected(new Set());
  }

  // Commit a snapshot only after the last page, so failed reads and subsequent arrivals
  // never silently change the set about to be deleted.
  useEffect(() => {
    if (!busy || !active || loading) return;
    if (
      hasMore &&
      loadMore &&
      lastPage.current !== byId.size &&
      (!failed || lastPage.current === undefined)
    ) {
      lastPage.current = byId.size;
      loadMore();
      return;
    }
    if (failed || hasMore) setError(interfaceCopy('未能读取全部会话，已保留之前的选择。'));
    else setSelected(new Set(byId.keys()));
    setBusy(false);
  }, [busy, active, loading, failed, hasMore, loadMore, byId]);

  function selectAll() {
    setError('');
    if (all) return setSelected(new Set());
    lastPage.current = undefined;
    setBusy(true);
  }

  function pin(ids: string[], value: boolean) {
    setReveal(undefined);
    try {
      pins.setPinned(ids, value);
      cancel();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : interfaceCopy('操作失败，请重试。'));
    }
  }

  function remove(ids: string[]) {
    setMenu(undefined);
    setReveal(undefined);
    setError('');
    const rows = ids.flatMap((id) => byId.get(id) ?? []);
    if (rows.length === ids.length && rows.length) setDeleting(rows);
  }

  const header = selecting && (
    <header className="mobile-selection-heading">
      <IconButton
        surface="soft"
        label={interfaceCopy('取消')}
        icon={<X size={20} aria-hidden />}
        onClick={cancel}
      />
      <strong aria-live="polite" aria-atomic="true">
        {busy || (loading && !byId.size)
          ? interfaceCopy('正在读取会话…')
          : checked.length
            ? interfaceCopy('已选 {{v0}} 项', { v0: checked.length })
            : interfaceCopy('选择会话')}
      </strong>
      {(byId.size > 1 || hasMore) && (
        <Button
          type="text"
          shape="round"
          className="mobile-selection-all"
          disabled={busy || !byId.size}
          onClick={selectAll}
        >
          {interfaceCopy(all ? '清空选择' : '全选')}
        </Button>
      )}
    </header>
  );
  const footer = selecting && (
    <div
      className="mobile-selection-actions"
      data-android={androidPresentation() || undefined}
      role="group"
      aria-label={interfaceCopy('多选会话')}
    >
      <Button
        mobileAction="secondary"
        disabled={busy || !checked.length}
        onClick={() => pin(checked, !unpin)}
        icon={unpin ? <PinOff size={18} /> : <Pin size={18} />}
      >
        {interfaceCopy(unpin ? '取消置顶' : '置顶')}
      </Button>
      <Button
        mobileAction="secondary"
        danger
        disabled={busy || !checked.length}
        onClick={() => remove(checked)}
        icon={<Trash2 size={18} />}
      >
        {interfaceCopy('删除')}
      </Button>
    </div>
  );
  const dialogs = (
    <>
      {error && (
        <StatusNotice as="p" tone="error" role="alert" className="mobile-history-error">
          {error}
          <Button type="text" onClick={() => setError('')}>
            {interfaceCopy('关闭')}
          </Button>
        </StatusNotice>
      )}
      {menu && sessionNavigation.MobileActions && (
        <sessionNavigation.MobileActions
          session={menu}
          onChanged={onChanged}
          onClose={() => setMenu(undefined)}
          onSelect={() => toggle(menu.id)}
          onDelete={() => remove([menu.id])}
        />
      )}
      {deleting && (
        <MobileSessionDelete
          sessions={deleting}
          onCancel={() => setDeleting(undefined)}
          onComplete={(deleted, message) => {
            cancel();
            if (message) {
              setError(message);
              const done = new Set(deleted);
              const remaining = deleting.filter((row) => !done.has(row.id));
              if (selecting && remaining.length)
                setSelected(new Set(remaining.map((row) => row.id)));
            }
            if (deleted.length) onChanged?.();
          }}
        />
      )}
    </>
  );
  return {
    active,
    selecting,
    selected,
    busy,
    pinned,
    byId,
    reveal,
    setReveal,
    sessions: useMemo(() => mobilePinnedFirst(sessions, pins.ids), [sessions, pins.ids]),
    header,
    footer,
    dialogs,
    cancel,
    startSelecting,
    toggle,
    pin,
    remove,
    more(row: Session) {
      setReveal(undefined);
      setMenu(row.revision === undefined ? row : { ...row, projectId: row.projectId ?? null });
    }
  };
}

export const MobileSessionListContext = createContext<ReturnType<
  typeof useMobileSessionList
> | null>(null);

export function MobileSessionRow({
  id,
  recentTitle,
  children
}: {
  id: string;
  recentTitle?: string;
  children: ReactNode;
}) {
  const list = useContext(MobileSessionListContext);
  const session = list?.byId.get(id);
  if (!list || !session) return children;
  return (
    <InteractiveRow list={list} session={session} recentTitle={recentTitle}>
      {children}
    </InteractiveRow>
  );
}

function InteractiveRow({
  list,
  session,
  recentTitle,
  children
}: {
  list: ReturnType<typeof useMobileSessionList>;
  session: Session;
  recentTitle: string | undefined;
  children: ReactNode;
}) {
  const { id } = session;
  const { selecting, busy } = list;
  const side = list.reveal?.id === id ? list.reveal.side : null;
  const pinned = list.pinned.has(id);
  const checked = !!list.selected?.has(id);
  const more = () => list.more(session);
  const gesture = useMobileSessionGesture({
    side,
    disabled: !list.active || selecting,
    onReveal: (next) => list.setReveal(next ? { id, side: next } : undefined),
    onSelect: () => list.toggle(id)
  });
  const open = side ?? gesture['data-direction'];
  return (
    <div className="mobile-history-item" data-side={side ?? undefined}>
      {open && (
        <div className="mobile-history-tray" data-tray={open} inert={!side}>
          {open === 'right' ? (
            <Button type="text" onClick={() => list.pin([id], !pinned)}>
              {pinned ? <PinOff size={19} /> : <Pin size={19} />}{' '}
              {interfaceCopy(pinned ? '取消置顶' : '置顶')}
            </Button>
          ) : (
            <>
              <Button type="text" onClick={more}>
                <Ellipsis size={20} />
                {interfaceCopy('更多')}
              </Button>
              <Button
                type="text"
                className="mobile-history-delete"
                danger
                onClick={() => list.remove([id])}
              >
                <Trash2 size={19} />
                {interfaceCopy('删除')}
              </Button>
            </>
          )}
        </div>
      )}
      <div
        {...gesture}
        className="mobile-history-front"
        role={selecting ? 'checkbox' : undefined}
        tabIndex={selecting ? 0 : undefined}
        aria-label={
          selecting
            ? [recentTitle ?? sessionTitle(session), pinned && interfaceCopy('已置顶')]
                .filter(Boolean)
                .join(' · ')
            : undefined
        }
        aria-checked={selecting ? checked : undefined}
        aria-disabled={(selecting && busy) || undefined}
        onClickCapture={(event) => {
          gesture.onClickCapture(event);
          if (!selecting || event.isPropagationStopped()) return;
          event.preventDefault();
          event.stopPropagation();
          list.toggle(id);
        }}
        onKeyDown={(event) => {
          if (selecting && (event.key === ' ' || event.key === 'Enter')) {
            event.preventDefault();
            event.stopPropagation();
            list.toggle(id);
          } else if (
            !selecting &&
            (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10'))
          ) {
            event.preventDefault();
            more();
          }
        }}
        onContextMenu={(event) => {
          event.preventDefault();
          if (!selecting) more();
        }}
      >
        {selecting && (
          <span className="mobile-history-check" aria-hidden>
            {checked && <Check size={14} strokeWidth={3} />}
          </span>
        )}
        {pinned && !recentTitle && (
          <Pin className="mobile-history-pin" size={14} aria-label={interfaceCopy('已置顶')} />
        )}
        {selecting ? (
          <div className="mobile-history-content" inert>
            {children}
          </div>
        ) : (
          children
        )}
        {recentTitle && !selecting && (
          <IconButton
            className="mobile-recent-more"
            data-session-more=""
            label={interfaceCopy('{{v0}} 的更多操作', { v0: recentTitle })}
            aria-haspopup="dialog"
            icon={<Ellipsis size={20} strokeWidth={1.8} aria-hidden />}
            onClick={more}
          />
        )}
      </div>
    </div>
  );
}
