import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { ContentState } from '@keeco/components/basic/ContentState';
import { useTranslation } from 'react-i18next';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import { useEffect, useRef, useState } from 'react';
import { Button } from '@keeco/components/basic';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import type { UserTerminalInfo } from '@keeco/contracts';
import type {
  AppearanceFontSizeLevel,
  ResolvedThemeMode,
  ThemeSelectionId
} from '@keeco/shared/theme';
import { readTerminal, terminalCommand } from './terminalApi';
import { ApiError } from '@keeco/shared/api/errors';
import { resolveAppearanceFontSizePx } from '@keeco/shared/appearanceTypography';
import '@xterm/xterm/css/xterm.css';
import './TerminalPanel.css';

const ACTIVE_POLL_MS = 200;
// user-terminal/service.ts renews the 15s writable input lease only during readTerminal.
const HIDDEN_LEASE_KEEPALIVE_MS = 5_000;

export default function TerminalPanel({
  id,
  onTitle,
  visible,
  fontSize,
  resolvedThemeMode,
  themePackageId,
  customThemeColor
}: {
  id: string;
  visible: boolean;
  fontSize: AppearanceFontSizeLevel;
  resolvedThemeMode: ResolvedThemeMode;
  themePackageId: ThemeSelectionId;
  customThemeColor: string;
  onTitle: (title: string) => void;
}) {
  const root = useRef<HTMLDivElement>(null);
  const screen = useRef<Terminal | undefined>(undefined);
  const fit = useRef<FitAddon | undefined>(undefined);
  const lease = useRef<string | null>(null);
  const sequence = useRef<number | undefined>(undefined);
  const infoRef = useRef<UserTerminalInfo | undefined>(undefined);
  useTranslation();
  const [info, setInfo] = useState<UserTerminalInfo>();
  const [writable, setWritable] = useState(false);
  const [error, setError] = useState('');
  const [unavailable, setUnavailable] = useState(false);
  const [retry, setRetry] = useState(0);
  const onTitleRef = useRef(onTitle);
  onTitleRef.current = onTitle;
  const visibleRef = useRef(visible);
  visibleRef.current = visible;
  const control = useRef(false);
  const unavailableRef = useRef(false);
  const scheduleKeepaliveRef = useRef<(() => void) | undefined>(undefined);
  const sending = useRef(Promise.resolve());
  const releasing = useRef<Promise<unknown>>(Promise.resolve());
  const hasActiveLease = () => control.current && !!lease.current;
  const hasRenewableLease = () => !unavailableRef.current && !!lease.current;
  const fail = (e: unknown) => {
    control.current = false;
    const is404 = e instanceof ApiError && e.status === 404;
    unavailableRef.current = is404;
    if (is404) lease.current = null;
    if (screen.current) screen.current.options.disableStdin = true;
    setWritable(false);
    setUnavailable(is404);
    setError(e instanceof Error ? e.message : interfaceCopy('终端连接中断。'));
  };
  const resize = async () => {
    const term = screen.current,
      addon = fit.current,
      node = root.current;
    if (
      !visibleRef.current ||
      !control.current ||
      !lease.current ||
      !term ||
      !addon ||
      !node?.clientWidth ||
      !node.clientHeight
    )
      return;
    const size = addon.proposeDimensions();
    if (!size) return;
    const cols = Math.max(2, Math.min(300, size.cols)),
      rows = Math.max(1, Math.min(100, size.rows));
    if (infoRef.current?.cols === cols && infoRef.current?.rows === rows) return;
    const result = await terminalCommand(id, {
      action: 'resize',
      lease: lease.current,
      cols,
      rows
    });
    infoRef.current = result.info;
    term.resize(cols, rows);
  };
  useEffect(() => {
    const term = new Terminal({
      fontSize: 13,
      fontFamily: 'ui-monospace, SFMono-Regular, Consolas, monospace',
      scrollback: 500,
      cursorBlink: true,
      minimumContrastRatio: 4.5,
      allowProposedApi: false,
      disableStdin: true
    });
    const addon = new FitAddon();
    term.loadAddon(addon);
    term.open(root.current!);
    term.textarea?.setAttribute('aria-label', interfaceCopy('终端输入'));
    screen.current = term;
    fit.current = addon;
    sequence.current = undefined;
    // OSC clipboard and external links are not delegated to the application.
    const clipboard = term.parser.registerOscHandler(52, () => true);
    // xterm 6 reports device status via onData too. The host emulator owns these
    // replies; replaying them from delayed output/snapshots can type into the shell.
    const reports = [
      ...[
        { final: 'c' },
        { prefix: '>', final: 'c' },
        { final: 'n' },
        { prefix: '?', final: 'n' },
        { intermediates: '$', final: 'p' },
        { prefix: '?', intermediates: '$', final: 'p' },
        { final: 't' }
      ].map((id) => term.parser.registerCsiHandler(id, () => true)),
      term.parser.registerEscHandler({ final: 'Z' }, () => true),
      term.parser.registerDcsHandler({ intermediates: '$', final: 'q' }, () => true),
      ...[4, 10, 11, 12].map((id) =>
        term.parser.registerOscHandler(id, (data) => data.includes('?'))
      )
    ];
    const input = term.onData((data) => {
      if (!control.current || !lease.current || !visibleRef.current) return;
      if (new TextEncoder().encode(data).length > 16384) {
        setError(interfaceCopy('粘贴内容过长，未发送。'));
        return;
      }
      const captured = lease.current;
      sending.current = sending.current
        .then(async () => {
          if (!control.current || lease.current !== captured || !visibleRef.current) return;
          await terminalCommand(id, { action: 'write', lease: captured, data });
        })
        .catch(fail);
    });
    const observer = new ResizeObserver(() => {
      void resize().catch(fail);
    });
    observer.observe(root.current!);
    return () => {
      input.dispose();
      clipboard.dispose();
      reports.forEach((report) => report.dispose());
      observer.disconnect();
      term.dispose();
      screen.current = undefined;
    };
  }, [id]);
  useEffect(() => {
    if (!screen.current) return;
    screen.current.options.fontSize = resolveAppearanceFontSizePx(fontSize);
    const style = getComputedStyle(root.current!);
    const foreground =
      style.getPropertyValue('--keeco-color-text-body').trim() ||
      (resolvedThemeMode === 'dark' ? '#e4e4e7' : '#222222');
    screen.current.options.theme = {
      background:
        style.getPropertyValue('--keeco-color-bg-container').trim() ||
        (resolvedThemeMode === 'dark' ? '#18181b' : '#ffffff'),
      foreground,
      cursor: foreground,
      selectionBackground: '#80808060'
    };
    void resize().catch(fail);
  }, [fontSize, resolvedThemeMode, themePackageId, customThemeColor]);
  useEffect(() => {
    if (!visible) return;
    let canceled = false;
    let attachedReady = false;
    let activeRead: { lease: string | null; controller: AbortController } | undefined;
    let stopped = false;
    let closed = false;
    let refreshAfterFlight = false;
    let lastLeaseId: string | null = null;
    let lastLeasePollStartedAt: number | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const isHidden = () => document.visibilityState === 'hidden';
    const schedule = (lastPollStartedAt?: number) => {
      clearTimeout(timer);
      timer = undefined;
      if (canceled || !attachedReady || stopped) return;
      if (isHidden()) {
        if (hasRenewableLease()) {
          const delayMs =
            lastPollStartedAt === undefined
              ? HIDDEN_LEASE_KEEPALIVE_MS
              : Math.max(0, HIDDEN_LEASE_KEEPALIVE_MS - (Date.now() - lastPollStartedAt));
          timer = setTimeout(() => void poll(), delayMs);
        }
        return;
      }
      timer = setTimeout(() => void poll(), ACTIVE_POLL_MS);
    };
    scheduleKeepaliveRef.current = () => {
      const takeoverAt = Date.now();
      lastLeaseId = lease.current;
      lastLeasePollStartedAt = takeoverAt;
      if (closed) return;
      stopped = false;
      if (activeRead && activeRead.lease !== lease.current) {
        const stale = activeRead;
        activeRead = undefined;
        stale.controller.abort();
      }
      if (isHidden()) schedule(takeoverAt);
      else if (!activeRead) void poll();
    };
    const poll = async () => {
      clearTimeout(timer);
      timer = undefined;
      if (
        canceled ||
        !attachedReady ||
        stopped ||
        activeRead ||
        (isHidden() && !hasRenewableLease())
      ) {
        return;
      }
      const attachedLease = lease.current;
      const readController = new AbortController();
      const currentRead = { lease: attachedLease, controller: readController };
      activeRead = currentRead;
      const pollStartedAt = Date.now();
      if (attachedLease) {
        lastLeaseId = attachedLease;
        lastLeasePollStartedAt = pollStartedAt;
      }
      try {
        const frame = await readTerminal(
          id,
          sequence.current,
          attachedLease ?? undefined,
          readController.signal
        );
        if (canceled || readController.signal.aborted || activeRead !== currentRead) return;
        infoRef.current = frame.info;
        setInfo(frame.info);
        onTitleRef.current(frame.info.title);
        if (lease.current === attachedLease) {
          control.current = frame.writable;
          if (!frame.writable && attachedLease !== null) lease.current = null;
          setWritable(frame.writable);
        }
        const term = screen.current!;
        term.options.disableStdin = !control.current;
        if (term.cols !== frame.info.cols || term.rows !== frame.info.rows)
          term.resize(frame.info.cols, frame.info.rows);
        // Advance sequence once xterm queues the frame so aborting this read on
        // takeover before term.write finishes does not replay the same bytes.
        sequence.current = frame.sequence;
        if (frame.frame) {
          if (frame.frame.type === 'snapshot') term.reset();
          await new Promise<void>((resolve) => term.write(frame.frame!.data, resolve));
        }
        if (canceled || readController.signal.aborted || activeRead !== currentRead) return;
        if (frame.info.state === 'close-failed')
          setError(interfaceCopy('结束进程尚未确认，请重试。'));
        if (frame.info.state === 'closed') {
          closed = true;
          stopped = true;
        }
      } catch (e) {
        if (
          readController.signal.aborted ||
          activeRead !== currentRead ||
          lease.current !== attachedLease
        )
          return;
        stopped = true;
        if (!canceled) fail(e);
      } finally {
        if (activeRead === currentRead) {
          activeRead = undefined;
          if (!canceled && !stopped) {
            if (refreshAfterFlight && !isHidden()) {
              refreshAfterFlight = false;
              void poll();
            } else {
              refreshAfterFlight = false;
              schedule(lastLeaseId === lease.current ? lastLeasePollStartedAt : undefined);
            }
          }
        }
      }
    };
    const onVisibilityChange = () => {
      if (isHidden()) {
        refreshAfterFlight = false;
        schedule(lastLeaseId && lastLeaseId === lease.current ? lastLeasePollStartedAt : undefined);
      } else if (activeRead) {
        refreshAfterFlight = true;
        clearTimeout(timer);
        timer = undefined;
      } else {
        void poll();
      }
    };
    document.addEventListener('visibilitychange', onVisibilityChange);
    const attach = async () => {
      unavailableRef.current = false;
      setUnavailable(false);
      setError('');
      try {
        await releasing.current;
        if (canceled) return;
        const attached = await terminalCommand<{ lease: string | null }>(id, {
          action: 'attach',
          takeControl: false
        });
        if (canceled) {
          if (attached.lease)
            await terminalCommand(id, { action: 'detach', lease: attached.lease });
          return;
        }
        lease.current = attached.lease;
        if (attached.lease) {
          lastLeaseId = attached.lease;
          lastLeasePollStartedAt = Date.now();
        }
        control.current = !!attached.lease;
        setWritable(control.current);
        await resize();
        attachedReady = true;
        if (isHidden()) {
          schedule(lastLeasePollStartedAt);
        } else {
          await poll();
        }
      } catch (e) {
        if (!canceled) fail(e);
      }
    };
    void attach();
    return () => {
      canceled = true;
      scheduleKeepaliveRef.current = undefined;
      activeRead?.controller.abort();
      activeRead = undefined;
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', onVisibilityChange);
      control.current = false;
      setWritable(false);
      if (lease.current) {
        releasing.current = terminalCommand(id, { action: 'detach', lease: lease.current }).catch(
          () => {}
        );
        lease.current = null;
      }
    };
  }, [id, visible, retry]);
  useEffect(() => {
    if (visible && writable) screen.current?.focus();
  }, [visible, writable]);
  const takeover = async () => {
    try {
      const result = await terminalCommand<{ lease: string | null }>(id, {
        action: 'attach',
        takeControl: true
      });
      lease.current = result.lease;
      control.current = !!result.lease;
      if (screen.current) screen.current.options.disableStdin = !control.current;
      setWritable(control.current);
      setError('');
      if (hasActiveLease()) scheduleKeepaliveRef.current?.();
      await resize();
      screen.current?.focus();
    } catch (e) {
      fail(e);
    }
  };
  const status =
    !info && !error
      ? interfaceCopy('连接中')
      : info?.state === 'exited'
        ? interfaceCopy('已退出 ({{v0}})', { v0: info.exitCode })
        : info?.state === 'closed'
          ? interfaceCopy('已结束')
          : info?.state === 'closing'
            ? interfaceCopy('结束中')
            : info?.state === 'running' && !writable
              ? interfaceCopy('只读')
              : undefined;
  return (
    <section className="workspace-terminal" aria-label={interfaceCopy('终端工作区')}>
      {status && !unavailable && (
        <StatusNotice as="div" tone="info" className="workspace-terminal-status" role="status">
          {status}
          {!writable && info?.state === 'running' && (
            <Button type="text" onClick={() => void takeover()}>
              {interfaceCopy('接管输入')}
            </Button>
          )}
        </StatusNotice>
      )}
      {error && (
        <StatusNotice as="p" tone="error" role="alert">
          {error}{' '}
          {unavailable ? (
            interfaceCopy('请在工作区新建终端。')
          ) : (
            <Button type="text" onClick={() => setRetry((n) => n + 1)}>
              {interfaceCopy('重新连接')}
            </Button>
          )}
        </StatusNotice>
      )}
      {/* The grid stays mounted (hidden) so the xterm mount effect's
          term.open(root.current!) never sees a null ref after a 404. */}
      <div
        ref={root}
        className="workspace-terminal-screen"
        hidden={unavailable}
        onPointerDown={() => {
          if (control.current) screen.current?.focus();
        }}
      />
      {unavailable && (
        <ContentState
          layout="fill"
          title={interfaceCopy('终端已不可用')}
          description={interfaceCopy('宿主重启后原终端已失效。')}
          actions={
            <Button
              onClick={() => window.dispatchEvent(new Event('keeco:terminal-create'))}
            >
              {interfaceCopy('新建终端')}
            </Button>
          }
        />
      )}
    </section>
  );
}
