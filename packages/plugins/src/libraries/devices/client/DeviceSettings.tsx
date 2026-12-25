import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ComponentType
} from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { Button, StatusNotice } from '@keeco/components/basic';
import {
  mobileDeviceValues,
  isPersonalDeviceHandoff,
  type PersonalDeviceKind
} from '@keeco/contracts/mobile-device';
import { deviceOperationFailure } from '@keeco/shared/api/mobileDevice';
import {
  getSessionGeneration,
  isSessionAttemptPending,
  onSessionChange
} from '@keeco/shared/api/session';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';
import { registerPluginDeactivation } from '@keeco/shared/pluginUI/deactivation';
import type {
  DeviceSettingsProps,
  DeviceControlAction,
  Controls,
  Value
} from '@keeco/shared/pluginUI/deviceControls';

type StatusAction = `${PersonalDeviceKind}.status`;
type ChangeResult<S, D> = {
  state?: S;
  detail?: D;
  notice?: string;
  refresh?: boolean;
  invalidatePermissions?: boolean;
  resetForm?: boolean;
};

type Panel<S extends StatusAction, D> = {
  status: S;
  title: string;
  View: ComponentType<Controls & { state: Value<S>; detail?: D }>;
  unavailable?: string;
  onReturn?: string;
  clearOnError?: boolean;
  opened?: (action: DeviceControlAction) => string | undefined;
  completed?: (
    action: DeviceControlAction,
    data: unknown,
    input: Record<string, unknown>
  ) => ChangeResult<Value<S>, D> | undefined;
};

export function deviceSettings<S extends StatusAction, D = never>(panel: Panel<S, D>) {
  return function Settings(props: DeviceSettingsProps) {
    return (
      <section className="mobile-plugin-members mobile-device-access mobile-personal-settings">
        <h3>{copy(panel.title)}</h3>
        {props.actions.includes(panel.status) ? (
          <SystemSettings {...props} panel={panel} />
        ) : props.checking ? (
          <p className="mobile-device-access-note">{copy('正在核实系统状态')}</p>
        ) : (
          <StatusNotice tone="warning">
            {copy(panel.unavailable ?? '此设备当前无法使用这项功能。')}
            <Button type="link" htmlType="button" onClick={props.retry}>
              {copy('重试')}
            </Button>
          </StatusNotice>
        )}
      </section>
    );
  };
}

function SystemSettings<S extends StatusAction, D>({
  target: { ownerId, installationId },
  actions,
  invoke,
  busy,
  generation,
  panel
}: DeviceSettingsProps & { panel: Panel<S, D> }) {
  const { status, View } = panel;
  const client = useQueryClient();
  const [state, setState] = useState<Value<S>>();
  const [error, setError] = useState<string>();
  const [detail, setDetail] = useState<D>();
  const [notice, setNotice] = useState<string>();
  const [formVersion, setFormVersion] = useState(0);
  const [loading, setLoading] = useState(true);
  const [suspended, setSuspended] = useState(false);
  const pending = useRef<AbortController | null>(null);
  const disabled = useRef(false);
  const returned = useRef(false);

  const execute = useCallback(
    async (action: DeviceControlAction, input: Record<string, unknown> = {}) => {
      if (
        disabled.current ||
        pending.current ||
        document.hidden ||
        isSessionAttemptPending() ||
        getSessionGeneration() !== generation ||
        !actions.includes(action)
      )
        return;
      const controller = new AbortController();
      pending.current = controller;
      returned.current = false;
      const current = () =>
        !controller.signal.aborted &&
        getSessionGeneration() === generation &&
        !isSessionAttemptPending();
      const run = (operation: DeviceControlAction, parameters: Record<string, unknown>) =>
        invoke(operation, parameters, controller.signal);
      const parse = (data: unknown) => mobileDeviceValues[status].parse(data) as Value<S>;
      const refresh = async () => {
        const result = await run(status, {});
        if (!current()) return;
        if (result.status !== 'completed') throw new Error();
        setState(parse(result.data));
      };
      setLoading(true);
      setError(undefined);
      if (action !== status) {
        setNotice(undefined);
        setDetail(undefined);
      }
      try {
        if (action === status) {
          await refresh();
          return;
        }
        const result = await run(action, input);
        if (!current()) return;
        // A dismissed picker can still change permissions. Only replay the status read.
        if (result.status === 'cancelled') {
          setNotice(copy('操作已取消。'));
          await refresh();
          return;
        }
        if (result.status === 'opened' && isPersonalDeviceHandoff(action)) {
          if (action.endsWith('.settings')) setState(undefined);
          else {
            const message = panel.opened?.(action);
            if (!message) throw new Error();
            setNotice(message);
          }
          if (returned.current && !document.hidden) await refresh();
          return;
        }
        if (
          result.status !== 'completed' ||
          isPersonalDeviceHandoff(action) ||
          !(action in mobileDeviceValues)
        )
          throw new Error();
        const change = panel.completed?.(action, result.data, input);
        if (!change) {
          setState(parse(mobileDeviceValues[action].parse(result.data)));
          return;
        }
        if (change.state) setState(change.state);
        if (change.detail && !document.hidden) setDetail(change.detail);
        if (change.notice) setNotice(change.notice);
        if (change.resetForm) setFormVersion((v) => v + 1);
        if (change.invalidatePermissions)
          void client.invalidateQueries({ queryKey: ['mobile-device', 'access'] });
        if (change.refresh) await refresh();
      } catch (cause) {
        if (!current()) return;
        if (
          action === status ||
          action.endsWith('.settings') ||
          action.endsWith('.request') ||
          panel.clearOnError
        )
          setState(undefined);
        setError(
          deviceOperationFailure(cause instanceof Error ? cause.cause : undefined, action) ??
            copy('暂时无法核实系统状态')
        );
      } finally {
        if (pending.current === controller) pending.current = null;
        if (current()) {
          setLoading(false);
          if (action !== status)
            void client.invalidateQueries({ queryKey: ['mobile-device', 'accesses', ownerId] });
        }
      }
    },
    [client, actions, generation, invoke, ownerId, status, panel]
  );

  useLayoutEffect(() => {
    disabled.current = false;
    const close = () => {
      disabled.current = true;
      pending.current?.abort();
      pending.current = null;
    };
    const clear = () => {
      close();
      setSuspended(true);
      setState(undefined);
      setDetail(undefined);
      setNotice(undefined);
      setError(undefined);
    };
    const logout = onSessionChange(() => {
      if (generation !== getSessionGeneration()) clear();
    });
    const unregister = registerPluginDeactivation({ installationId }, async () => {
      clear();
      return () => {
        disabled.current = false;
        setSuspended(false);
      };
    });
    return () => {
      close();
      logout();
      unregister();
    };
  }, [generation, installationId]);

  useEffect(() => {
    if (suspended) return;
    let timer: number;
    const resume = () => {
      if (document.hidden) {
        setDetail(undefined);
        window.clearTimeout(timer);
        return;
      }
      if (pending.current) {
        returned.current = true;
        return;
      }
      window.clearTimeout(timer);
      timer = window.setTimeout(() => void execute(status), 180);
    };
    void execute(status);
    document.addEventListener('visibilitychange', resume);
    window.addEventListener('focus', resume);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener('visibilitychange', resume);
      window.removeEventListener('focus', resume);
    };
  }, [execute, status, suspended]);

  if (suspended) return null;
  if (!state)
    return loading ? (
      <p role="status" className="mobile-device-access-note">
        {copy('正在核实系统状态')}
      </p>
    ) : (
      <StatusNotice role="status" tone={error ? 'warning' : 'info'}>
        {error ?? copy(panel.onReturn ?? '已打开系统设置，返回后请刷新状态。')}
        <Button type="link" htmlType="button" onClick={() => void execute(status)}>
          {copy(error ? '重试' : '刷新状态')}
        </Button>
      </StatusNotice>
    );
  const locked = loading || busy;
  return (
    <>
      {error && (
        <StatusNotice role="alert" tone="warning">
          {error}
        </StatusNotice>
      )}
      {notice && (
        <p role="status" className="mobile-device-access-note">
          {notice}
        </p>
      )}
      <View
        key={formVersion}
        locked={locked}
        actions={actions}
        execute={execute}
        collapse={() => setDetail(undefined)}
        state={state}
        detail={detail}
      />
    </>
  );
}
