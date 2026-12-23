import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  type ReactNode
} from 'react';
import {
  createMobileNativeBridge,
  mobileUpdateStateSchema,
  type MobileUpdateAction,
  type MobileUpdateState
} from '@keeco/contracts/mobile-native-bridge';
import { Button } from '@keeco/components/basic';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import { hostCapability } from '@keeco/shared/host/hostCapabilities';
import { useSkippedVersion } from '@keeco/shared/host/useSkippedVersion';
import './MobileAppUpdate.css';

const checkIntervalMs = 6 * 60 * 60 * 1000;

function canCheck(state: MobileUpdateState) {
  return (
    state.phase === 'idle' ||
    state.phase === 'current' ||
    state.phase === 'available' ||
    (state.phase === 'error' && (state.error === 'check' || state.error === 'unavailable'))
  );
}

function useMobileUpdateController(enabled: boolean) {
  const [state, setState] = useState<MobileUpdateState>();
  const [failed, setFailed] = useState(false);
  const [pending, setPending] = useState(false);
  const request = useRef<AbortController | null>(null);
  const checkedAt = useRef<number | null>(null);
  const act = useCallback(
    async (action: MobileUpdateAction | 'resume' | 'retry') => {
      if (!enabled || request.current) return;
      const controller = new AbortController();
      request.current = controller;
      const { signal } = controller;
      setPending(true);
      setFailed(false);
      try {
        const bridge = createMobileNativeBridge();
        const { protocol, description } = await bridge.describe({ signal });
        if (!description.capabilities.verified_mobile_runtime || protocol.minor < 31)
          throw new Error('update_unavailable');
        const run = async (command: MobileUpdateAction) => {
          if (command === 'check') checkedAt.current = Date.now();
          const result = await bridge.request(
            'app.update',
            { action: command },
            { signal, timeoutMs: 30000 }
          );
          const next = mobileUpdateStateSchema.parse((result as { data?: unknown })?.data);
          if (!signal.aborted) setState(next);
          return next;
        };
        const refresh = action === 'resume' || action === 'retry';
        const next = await run(refresh ? 'status' : action);
        if (refresh && !signal.aborted && !document.hidden) {
          const due =
            action === 'retry' || checkedAt.current === null
              ? next.phase === 'idle'
              : Date.now() - checkedAt.current >= checkIntervalMs;
          checkedAt.current ??= Date.now();
          if (due && canCheck(next)) await run('check');
        }
      } catch {
        if (!signal.aborted) setFailed(true);
      } finally {
        if (request.current === controller) {
          request.current = null;
          setPending(false);
        }
      }
    },
    [enabled]
  );

  useEffect(() => {
    if (!enabled) return;
    const refresh = () => {
      if (!document.hidden) void act('resume');
    };
    refresh();
    document.addEventListener('visibilitychange', refresh);
    return () => {
      document.removeEventListener('visibilitychange', refresh);
      request.current?.abort();
      request.current = null;
    };
  }, [act, enabled]);

  const busy = state?.phase === 'checking' || state?.phase === 'downloading';
  useEffect(() => {
    if (!enabled || !busy || pending || failed || document.hidden) return;
    const timer = setTimeout(() => {
      if (!document.hidden) void act('status');
    }, 800);
    return () => clearTimeout(timer);
  }, [act, enabled, busy, pending, failed, state]);

  const releaseKey =
    enabled && state?.phase === 'available' && state.version
      ? [state.platform, state.channel, state.version, state.build].join(':')
      : null;
  const [skipped, setSkipped] = useSkippedVersion('mobile', releaseKey);
  const noticeVersion =
    !skipped && (state?.phase === 'available' || state?.phase === 'downloaded')
      ? state.version
      : undefined;
  return { state, pending, busy, failed, act, noticeVersion, skipped, setSkipped };
}

type Update = ReturnType<typeof useMobileUpdateController>;
const MobileUpdateContext = createContext<Update | null>(null);
const MobileUpdateAvailableContext = createContext(false);

export function MobileAppUpdateProvider({ children }: { children: ReactNode }) {
  const native = hostCapability('mobileRuntime');
  const update = useMobileUpdateController(native);
  return (
    <MobileUpdateContext.Provider value={native ? update : null}>
      <MobileUpdateAvailableContext.Provider value={native && Boolean(update.noticeVersion)}>
        {children}
      </MobileUpdateAvailableContext.Provider>
    </MobileUpdateContext.Provider>
  );
}

export function useMobileAppUpdate() {
  return useContext(MobileUpdateContext);
}

export function useMobileUpdateAvailable() {
  return useContext(MobileUpdateAvailableContext);
}

export function MobileAppUpdate({ update }: { update: Update }) {
  const { state, pending, busy, failed, act, skipped, setSkipped } = update;
  const phase = state?.phase;
  const ios = state?.platform === 'ios';
  const store = state?.channel === 'beta' ? 'TestFlight' : 'App Store';
  const error = failed
    ? interfaceCopy('无法读取更新状态，请重试。')
    : state?.phase !== 'error'
      ? null
      : state.error === 'download'
        ? interfaceCopy('下载或校验失败，请重新下载。')
        : state.error === 'install'
          ? interfaceCopy('无法打开安装程序或商店，请重试。')
          : state.error === 'unsupported'
            ? interfaceCopy('当前系统版本不支持此操作。')
            : state.error === 'unavailable'
              ? interfaceCopy('当前更新通道暂未提供版本信息，请稍后重试。')
              : interfaceCopy('检查更新失败，请稍后重试。');
  let action: MobileUpdateAction | 'retry' = 'check';
  let label = interfaceCopy('检查更新');
  if (failed) {
    action = 'retry';
    label = interfaceCopy('重试');
  } else if (phase === 'checking') {
    label = interfaceCopy('检查中…');
  } else if (phase === 'downloading') {
    label = interfaceCopy('下载中 {{v0}}%', { v0: Math.floor(state?.percent ?? 0) });
  } else if (phase === 'available' || state?.error === 'download') {
    action = ios ? 'install' : 'download';
    label = ios ? interfaceCopy('前往 {{v0}} 更新', { v0: store }) : interfaceCopy('下载更新');
  } else if (
    phase === 'permission' ||
    phase === 'opened' ||
    phase === 'downloaded' ||
    state?.error === 'install'
  ) {
    action = 'install';
    label = ios ? interfaceCopy('前往 {{v0}} 更新', { v0: store }) : interfaceCopy('安装更新');
  }
  return (
    <div className="mobile-app-update">
      {state && (
        <p>
          {interfaceCopy('当前版本 ')}
          {state.currentVersion} ({state.currentBuild})
        </p>
      )}
      {state?.version && phase !== 'current' && (
        <strong>
          {interfaceCopy('新版本 {{v0}}', { v0: state.version })}
          {state.build ? ' (' + state.build + ')' : ''}
        </strong>
      )}
      {state?.notes && phase !== 'current' && (
        <p className="mobile-app-update-notes">{state.notes}</p>
      )}
      {phase === 'current' && <p role="status">{interfaceCopy('当前没有可用更新。')}</p>}
      {phase === 'permission' && (
        <p role="status">{interfaceCopy('请允许 KeeCo 安装应用，然后返回并再次点击安装更新。')}</p>
      )}
      {phase === 'opened' && (
        <p role="status">
          {ios
            ? interfaceCopy('请在 {{v0}} 中完成更新。', { v0: store })
            : interfaceCopy('请在系统安装程序中确认更新。')}
        </p>
      )}
      {error && (
        <StatusNotice role="alert" tone="error" as="p">
          {error}
        </StatusNotice>
      )}
      <Button block disabled={pending || (busy && !failed)} onClick={() => void act(action)}>
        {label}
      </Button>
      {!failed && !busy && action !== 'check' && (
        <Button block type="text" disabled={pending} onClick={() => void act('check')}>
          {interfaceCopy('重新检查')}
        </Button>
      )}
      {!failed && phase === 'available' && state?.version && (
        <Button block type="text" disabled={pending} onClick={() => setSkipped(!skipped)}>
          {skipped ? interfaceCopy('恢复提醒') : interfaceCopy('跳过此版本')}
        </Button>
      )}
    </div>
  );
}

export function TabletAppUpdate() {
  const update = useMobileAppUpdate();
  return update && <MobileAppUpdate update={update} />;
}
