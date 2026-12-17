import { useCallback, useEffect, useRef, useState } from 'react';
import {
  createMobileNativeBridge,
  mobileUpdateStateSchema,
  type MobileUpdateAction,
  type MobileUpdateState
} from '@keeco/contracts/mobile-native-bridge';
import { Button } from '@keeco/components/basic';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import './MobileAppUpdate.css';

export function useMobileAppUpdate(enabled: boolean) {
  const [state, setState] = useState<MobileUpdateState>();
  const [failed, setFailed] = useState(false);
  const [pending, setPending] = useState(false);
  const request = useRef<AbortController | null>(null);
  const act = useCallback(
    async (action: MobileUpdateAction, initial = false) => {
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
          const result = await bridge.request(
            'app.update',
            { action: command },
            { signal, timeoutMs: 30000 }
          );
          const next = mobileUpdateStateSchema.parse((result as { data?: unknown })?.data);
          if (!signal.aborted) setState(next);
          return next;
        };
        const next = await run(action);
        if (initial && next.phase === 'idle' && !signal.aborted) await run('check');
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
    void act('status', true);
    const refresh = () => {
      if (!document.hidden) void act('status');
    };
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
    const timer = setTimeout(() => void act('status'), 800);
    return () => clearTimeout(timer);
  }, [act, enabled, busy, pending, failed, state]);

  return { state, pending, busy, failed, act };
}

export function MobileAppUpdate({ update }: { update: ReturnType<typeof useMobileAppUpdate> }) {
  const { state, pending, busy, failed, act } = update;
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
  let action: MobileUpdateAction = 'check';
  let label = interfaceCopy('检查更新');
  if (failed) {
    action = 'status';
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
      <Button
        block
        disabled={pending || (busy && !failed)}
        onClick={() => void act(action, failed)}
      >
        {label}
      </Button>
      {!failed && !busy && action !== 'check' && (
        <Button block type="text" disabled={pending} onClick={() => void act('check')}>
          {interfaceCopy('重新检查')}
        </Button>
      )}
    </div>
  );
}

export function TabletAppUpdate() {
  return <MobileAppUpdate update={useMobileAppUpdate(true)} />;
}
