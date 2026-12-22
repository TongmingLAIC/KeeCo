import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore
} from 'react';
import { Button, MultilineInput, StatusNotice } from '@keeco/components/basic';
import {
  mobileDeviceQueryResultSchema,
  mobileDeviceQuerySchema,
  mobileDeviceStatusSchema
} from '@keeco/contracts/mobile-device-execution';
import {
  createMobileNativeBridge,
  readNativeBridgeCarrier
} from '@keeco/contracts/mobile-native-bridge';
import { useAuth } from '@keeco/shared/auth';
import { isLocalOwner } from '@keeco/shared/auth/subject';
import {
  getSessionGeneration,
  isSessionAttemptPending,
  onSessionChange
} from '@keeco/shared/api/session';
import { androidPresentation } from '@keeco/shared/host/mobilePresentation';
import { interfaceCopy as copy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { registerPluginDeactivation } from '@keeco/shared/pluginUI/deactivation';
import { useSurfaceSignal, type SurfaceProps } from '@keeco/shared/pluginUI/index';
import './DeviceInformation.css';

type Status = ReturnType<typeof mobileDeviceStatusSchema.parse>;
type Result = ReturnType<typeof mobileDeviceQueryResultSchema.parse>;
type Query = ReturnType<typeof mobileDeviceQuerySchema.parse>;
type Command = 'status' | 'permission.request' | 'disconnect' | Query;
const states: Record<Status['state'], string> = {
  'not-installed': '请先安装 Shizuku。',
  'not-started': '请先启动 Shizuku。',
  'permission-required': '需要你在 Shizuku 中授权。',
  requesting: '等待 Shizuku 授权…',
  binding: '正在连接 Shizuku…',
  ready: '已连接 Shizuku',
  revoked: 'Shizuku 授权已撤销。',
  disconnected: '尚未连接 Shizuku',
  unsupported: '当前设备或 Shizuku 版本不支持此查询。',
  closed: '服务已关闭，请重新打开 KeeCo。'
};

export default function DeviceInformation({ installationId }: SurfaceProps) {
  const { user } = useAuth();
  const generation = useSyncExternalStore(onSessionChange, getSessionGeneration);
  if (
    !installationId ||
    !isLocalOwner(user) ||
    !androidPresentation() ||
    !readNativeBridgeCarrier()
  )
    return null;
  return (
    <QueryPanel
      key={JSON.stringify([installationId, user.ownerId, user.deviceId, generation])}
      installationId={installationId}
      generation={generation}
    />
  );
}

function QueryPanel({
  installationId,
  generation
}: {
  installationId: string;
  generation: number;
}) {
  useInterfaceLanguage();
  const signal = useSurfaceSignal();
  const errorId = useId();
  const pending = useRef<AbortController | null>(null);
  const pollingUntil = useRef(0);
  const [busy, setBusy] = useState(false);
  const [stopped, setStopped] = useState(false);
  const [status, setStatus] = useState<Status>();
  const [failed, setFailed] = useState(false);
  const [packages, setPackages] = useState('');
  const [result, setResult] = useState<Result>();
  const ready = status?.state === 'ready' && status.readQueries && !status.cleanupPending;
  const connecting = status?.state === 'binding' || status?.state === 'requesting';
  const query = mobileDeviceQuerySchema.safeParse({
    kind: 'package-info',
    packages: packages.trim().split(/[\s,，]+/)
  });
  const invalid = !!packages.trim() && !query.success;

  const invoke = useCallback(
    async (command: Command) => {
      const carrier = readNativeBridgeCarrier();
      const current = () =>
        !signal?.aborted &&
        !document.hidden &&
        !isSessionAttemptPending() &&
        getSessionGeneration() === generation &&
        carrier === readNativeBridgeCarrier();
      if (pending.current || stopped || !current() || !carrier) return;
      const controller = new AbortController();
      pending.current = controller;
      setBusy(true);
      setFailed(false);
      setResult(undefined);
      try {
        const bridge = createMobileNativeBridge({ carrier });
        const options = { signal: controller.signal };
        const raw =
          typeof command === 'string'
            ? await bridge.request(`device.execution.${command}`, {}, options)
            : await bridge.request('device.execution.query', command, options);
        if (!current() || controller.signal.aborted) return;
        if (typeof command === 'string') {
          const next = mobileDeviceStatusSchema.parse(raw);
          if (command === 'permission.request') pollingUntil.current = Date.now() + 60_000;
          if (!['binding', 'requesting'].includes(next.state)) pollingUntil.current = 0;
          setStatus(next);
          if (!next.readQueries) setPackages('');
        } else {
          const data = mobileDeviceQueryResultSchema.parse(raw);
          if (
            data.kind !== command.kind ||
            (data.kind === 'package-info' &&
              command.kind === 'package-info' &&
              (data.packages.length !== command.packages.length ||
                data.packages.some((item, i) => item.packageName !== command.packages[i])))
          )
            throw new Error('device_query_scope_mismatch');
          setResult(data);
        }
      } catch {
        if (current() && !controller.signal.aborted) {
          setStatus(undefined);
          setFailed(true);
        }
      } finally {
        if (pending.current === controller) {
          pending.current = null;
          setBusy(false);
        }
      }
    },
    [generation, signal, stopped]
  );

  useLayoutEffect(() => {
    const cancel = () => {
      pending.current?.abort();
      pending.current = null;
    };
    // Keep package names and results out of query caches and hidden views.
    const clear = () => {
      cancel();
      setPackages('');
      setResult(undefined);
      setStatus(undefined);
      setBusy(false);
    };
    const dispose = registerPluginDeactivation({ installationId }, async () => {
      clear();
      setStopped(true);
      return () => setStopped(false);
    });
    const visibility = () => (document.hidden ? clear() : void invoke('status'));
    document.addEventListener('visibilitychange', visibility);
    signal?.addEventListener('abort', clear);
    void invoke('status');
    return () => {
      cancel();
      dispose();
      document.removeEventListener('visibilitychange', visibility);
      signal?.removeEventListener('abort', clear);
    };
  }, [installationId, invoke, signal]);

  useEffect(() => {
    if (!connecting || busy || Date.now() >= pollingUntil.current) return;
    const timer = window.setTimeout(() => void invoke('status'), 1000);
    return () => window.clearTimeout(timer);
  }, [busy, connecting, invoke, status]);

  if (stopped) return null;
  const canConnect =
    status &&
    !status.cleanupPending &&
    ['permission-required', 'disconnected', 'revoked'].includes(status.state);
  return (
    <section
      className="android-device-information"
      aria-busy={busy}
      aria-label={copy('Android 设备信息')}
    >
      {failed && (
        <StatusNotice tone="error">
          {copy('无法查询设备，请检查插件和 Shizuku 授权后重试。')}
        </StatusNotice>
      )}
      {status && (
        <p role="status">
          {copy(status.cleanupPending ? '正在清理上一条连接，请稍后刷新。' : states[status.state])}
        </p>
      )}
      {(canConnect || ready || connecting) && (
        <p>
          {copy(
            '此处仅查询设备信息。手机设置插件也可通过此连接切换 Wi-Fi、蓝牙、移动数据、飞行模式、省电和深色模式。每次更改都要在手机上确认，切换网络可能中断连接。'
          )}
        </p>
      )}
      <div className="android-device-actions">
        {canConnect && (
          <Button
            disabled={busy}
            mobileAction="primary"
            onClick={() => void invoke('permission.request')}
          >
            {copy('连接 Shizuku')}
          </Button>
        )}
        <Button disabled={busy} mobileAction="secondary" onClick={() => void invoke('status')}>
          {copy('刷新状态')}
        </Button>
        {(ready || connecting) && (
          <Button
            disabled={busy}
            mobileAction="secondary"
            onClick={() => void invoke('disconnect')}
          >
            {copy('断开连接')}
          </Button>
        )}
      </div>
      {ready && (
        <>
          <Button
            disabled={busy}
            mobileAction="secondary"
            onClick={() => void invoke({ kind: 'system-info' })}
          >
            {copy('查看系统信息')}
          </Button>
          <label>
            {copy('应用包名')}
            <MultilineInput
              value={packages}
              disabled={busy}
              autoComplete="off"
              spellCheck={false}
              autoCapitalize="none"
              rows={2}
              maxLength={3216}
              aria-invalid={invalid}
              aria-describedby={invalid ? errorId : undefined}
              placeholder={copy('每行一个包名，最多 16 个')}
              onChange={(event) => {
                setPackages(event.target.value);
                setResult(undefined);
              }}
            />
          </label>
          {invalid && (
            <StatusNotice as="p" tone="error" id={errorId} role="alert">
              {copy('请输入最多 16 个不同的有效包名，例如 org.example.app。')}
            </StatusNotice>
          )}
          <Button
            disabled={busy || !query.success}
            mobileAction="primary"
            onClick={() => query.success && void invoke(query.data)}
          >
            {copy('查询指定应用')}
          </Button>
          {result && <QueryResult result={result} />}
        </>
      )}
    </section>
  );
}

function QueryResult({ result }: { result: Result }) {
  return (
    <dl aria-live="polite">
      {result.kind === 'system-info' ? (
        <>
          <dt>{copy('Android 版本')}</dt>
          <dd>{result.release || '—'}</dd>
          <dt>SDK</dt>
          <dd>{result.sdk}</dd>
          <dt>{copy('安全补丁日期')}</dt>
          <dd>{result.securityPatch || '—'}</dd>
        </>
      ) : (
        result.packages.map((item) => (
          <div key={item.packageName}>
            <dt>
              <bdi>{item.packageName}</bdi>
            </dt>
            <dd>
              {item.found ? (
                <>
                  {copy(item.enabled ? '已启用' : '已停用')} · <bdi>{item.versionName || '—'}</bdi>{' '}
                  ({item.versionCode})
                </>
              ) : (
                copy('未找到此应用')
              )}
            </dd>
          </div>
        ))
      )}
    </dl>
  );
}
