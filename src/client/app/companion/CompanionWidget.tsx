import { Button } from '@keeco/components/basic';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { authSubjectId } from '@keeco/shared/auth/subject';
import { useEffect, useRef, useState } from 'react';
import { BellOff, ListTodo } from 'lucide-react';
import { useAuth } from '@keeco/shared/auth';
import { useCompanionWindow } from './useCompanionWindow';
import { useCompanionSignals } from './useCompanionSignals';
import { useCompanionMeetings, companionMeetingLabel } from './meetingActivity';
import { CompanionAvatar } from './CompanionAvatar';
import { useCompanionDrag } from './useCompanionDrag';
import { useCompanionHitRegions } from './useCompanionHitRegions';
import { readPersonalCompanionRoute } from '../session/personalCompanionApi';
import './CompanionWidget.css';

export default function CompanionWidget() {
  useInterfaceLanguage();
  const host = useCompanionWindow();
  const root = useRef<HTMLElement>(null);
  useCompanionHitRegions(root);
  const trigger = useRef<HTMLButtonElement>(null);
  const [hovered, setHovered] = useState(false);
  const [keyboardFocus, setKeyboardFocus] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const opening = useRef(false);
  const [openError, setOpenError] = useState('');
  const [isOpening, setOpening] = useState(false);
  const { dragging, suppressClick, ...dragHandlers } = useCompanionDrag(host.command);
  const { user, status } = useAuth();
  const actor = `${authSubjectId(user) ?? ''}:${user?.tenantId ?? ''}:${user?.id ?? ''}`;
  const signals = useCompanionSignals(
    actor,
    host.available && !!host.state?.enabled && status === 'authenticated' && !!authSubjectId(user)
  );
  const meetings = useCompanionMeetings(actor, signals.visible).filter((meeting) =>
    signals.sessionIds?.includes(meeting.sessionId)
  );
  const meeting =
    meetings.find((value) => value.stale || ['pending', 'interrupted'].includes(value.state)) ??
    meetings[0];
  const runningIds = signals.runningIds;
  const working =
    runningIds.length > 0 ||
    meetings.some(
      (value) => !value.stale && ['recording', 'reconnecting', 'saving'].includes(value.state)
    );
  const characterActivity =
    !user || (!signals.runningReady && !meetings.length)
      ? 'offline'
      : working
        ? 'working'
        : signals.newTodo
          ? 'new-todo'
          : 'idle';
  const open = (route: string) => void host.command({ action: 'open', route });
  const openConversation = async () => {
    if (opening.current) return;
    opening.current = true;
    setOpening(true);
    setOpenError('');
    try {
      const route = await readPersonalCompanionRoute();
      await host.command({ action: 'open', route });
    } catch {
      setOpenError('会话打开失败，点击KeeCo重试');
    } finally {
      opening.current = false;
      setOpening(false);
    }
  };
  const openMenu = async () => {
    if (menuOpen || dragging) return;
    setMenuOpen(true);
    setHovered(false);
    setKeyboardFocus(false);
    const action = await host.showMenu();
    setMenuOpen(false);
    trigger.current?.focus({ preventScroll: true });
    setHovered(false);
    setKeyboardFocus(false);
    if (action === 'open') void openConversation();
    else if (action === 'settings') open('/settings/companion');
    else if (action === 'hide') void host.command({ action: 'hide' });
  };
  useEffect(() => {
    document.documentElement.classList.add('companion-widget-document');
    return () => document.documentElement.classList.remove('companion-widget-document');
  }, []);
  if (!host.available)
    return (
      <p>
        {interfaceCopy('请在 KeeCo 桌面客户端打开KeeCo浮窗。')}
        <a href="/">{interfaceCopy('返回 KeeCo')}</a>
      </p>
    );
  return (
    <main
      ref={root}
      className="companion-widget"
      hidden={host.state?.enabled === false}
      data-quiet={host.state?.quiet ?? false}
    >
      <div
        className="companion-widget-mini"
        onPointerLeave={() => setHovered(false)}
        onFocusCapture={(event) => {
          if (event.target.matches(':focus-visible')) setKeyboardFocus(true);
        }}
        onBlurCapture={(event) => {
          if (!event.currentTarget.contains(event.relatedTarget)) setKeyboardFocus(false);
        }}
        onKeyDown={(event) => {
          if (event.key !== 'Escape') return;
          event.preventDefault();
          setMenuOpen(false);
          trigger.current?.focus({ preventScroll: true });
          setHovered(false);
          setKeyboardFocus(false);
        }}
      >
        <Button
          ref={trigger}
          className="companion-character"
          variant="link"
          data-companion-hit-region
          data-dragging={dragging}
          {...dragHandlers}
          data-activity={characterActivity}
          data-working={working}
          data-meeting-attention={
            !!meeting && (meeting.stale || ['pending', 'interrupted'].includes(meeting.state))
          }
          data-new-todo={signals.todoPulse}
          aria-label={interfaceCopy('打开KeeCo会话')}
          title={interfaceCopy('打开KeeCo会话')}
          aria-haspopup="menu"
          onContextMenu={(event) => {
            event.preventDefault();
            void openMenu();
          }}
          aria-expanded={menuOpen}
          onPointerEnter={(event) => {
            if (event.pointerType !== 'touch') setHovered(true);
          }}
          disabled={!host.state || isOpening}
          aria-busy={isOpening}
          onClick={(event) => {
            if (event.detail > 0 && suppressClick.current) return;
            void openConversation();
          }}
          onKeyDown={(event) => {
            if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) {
              event.preventDefault();
              void openMenu();
              return;
            }
            const direction = (
              {
                ArrowLeft: 'left',
                ArrowRight: 'right',
                ArrowUp: 'up',
                ArrowDown: 'down'
              } as const
            )[event.key as 'ArrowLeft'];
            if (direction) {
              event.preventDefault();
              void host.command({ action: 'move', direction });
            }
          }}
        >
          <CompanionAvatar />
          <span className="companion-ear-light companion-ear-light-left" aria-hidden />
          <span className="companion-ear-light companion-ear-light-right" aria-hidden />
          {host.state?.quiet && (
            <BellOff className="companion-character-quiet" size={13} aria-hidden />
          )}
        </Button>
        <div
          className="companion-signals"
          data-companion-hit-region
          aria-label={interfaceCopy('KeeCo状态')}
          hidden={!(hovered || keyboardFocus) || menuOpen || dragging}
        >
          <Button
            className="companion-signal companion-signal-running"
            data-active={working}
            aria-label={
              meeting
                ? interfaceCopy(companionMeetingLabel(meeting))
                : runningIds.length
                  ? interfaceCopy('{{count}} 个会话正在执行', { count: runningIds.length })
                  : undefined
            }
            onClick={() =>
              open(
                meeting
                  ? `/session/${encodeURIComponent(meeting.sessionId)}?meeting=1`
                  : runningIds.length === 1
                    ? `/session/${runningIds[0]}`
                    : '/'
              )
            }
          >
            <span className="companion-status-light" aria-hidden />
            <span>
              {meeting
                ? interfaceCopy(companionMeetingLabel(meeting))
                : runningIds.length
                  ? interfaceCopy('{{count}} 个会话执行中', { count: runningIds.length })
                  : !authSubjectId(user)
                    ? interfaceCopy('账号未连接')
                    : signals.runningReady
                      ? interfaceCopy('暂无执行会话')
                      : signals.loading
                        ? interfaceCopy('读取执行状态…')
                        : interfaceCopy('执行状态读取失败')}
            </span>
          </Button>
          <Button
            className="companion-signal companion-signal-todos"
            data-active={signals.todoCount > 0}
            data-new={signals.newTodo}
            data-pulse={signals.todoPulse}
            aria-label={interfaceCopy(
              signals.partialTodos
                ? '查看待办，已读取 {{count}} 项，部分读取失败'
                : '查看待办，已读取 {{count}} 项',
              { count: signals.todoCount }
            )}
            onClick={async () => {
              const result = await host.command({ action: 'open', route: '/?homeView=todos' });
              if (result) signals.acknowledgeTodos();
            }}
          >
            <ListTodo size={15} aria-hidden />
            <span>
              {signals.newTodo
                ? interfaceCopy('新增 {{added}} 项 · 待办 {{count}}', {
                    added: signals.newTodoCount,
                    count: signals.todoCount
                  })
                : signals.todoCount
                  ? interfaceCopy('{{count}} 项待办', { count: signals.todoCount })
                  : signals.partialTodos
                    ? interfaceCopy('部分待办读取失败')
                    : signals.todosReady
                      ? interfaceCopy('暂无待办')
                      : signals.loading
                        ? interfaceCopy('读取待办…')
                        : interfaceCopy('待办未连接')}
            </span>
          </Button>
          {host.state?.quiet && (
            <span className="companion-quiet-label">{interfaceCopy('提醒已暂停')}</span>
          )}
          {signals.unavailable && (
            <Button className="companion-signal-retry" onClick={() => void signals.retry()}>
              {interfaceCopy('状态读取失败 · 重试')}
            </Button>
          )}
        </div>
        {(host.error || openError) && (
          <span className="companion-mini-error" data-companion-hit-region role="alert">
            {interfaceCopy(openError || '操作失败，点击重试')}
          </span>
        )}
      </div>
    </main>
  );
}
