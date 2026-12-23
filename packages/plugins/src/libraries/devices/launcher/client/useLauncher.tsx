import './Launcher.css';
import { useLayoutEffect, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  mobileDeviceValues,
  type MobileDeviceAction,
  type MobileDeviceResult
} from '@keeco/contracts/mobile-device';
import { StatusNotice } from '@keeco/components/basic';
import { getSessionGeneration, isSessionAttemptPending } from '@keeco/shared/api/session';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';
import { registerPluginDeactivation } from '@keeco/shared/pluginUI/deactivation';
import { Action, type Value, type DeviceSettingsProps } from '../../client/DeviceControls';

export function useLauncher<S extends 'launcher.status' | 'systemSearch.status'>(
  key: S,
  { actions, identity, target, generation, busy, invoke }: DeviceSettingsProps
) {
  const client = useQueryClient();
  const [pending, setPending] = useState(false);
  const [stopped, setStopped] = useState(false);
  const [notice, setNotice] = useState<{ message: string; warning?: boolean }>();
  const active = useRef<AbortController | null>(null);
  const { ownerId, installationId } = target;
  const current = () => generation === getSessionGeneration() && !isSessionAttemptPending();
  const query = useQuery({
    queryKey: ['mobile-device', 'launcher', identity],
    enabled: !busy && !pending && !stopped,
    gcTime: 0,
    staleTime: Infinity,
    retry: false,
    queryFn: async ({ signal }) => {
      if (!current()) throw new Error(copy('登录状态已变化。'));
      const result = await invoke(key, {}, signal);
      const parsed = mobileDeviceValues[key].safeParse(result.data);
      if (!current() || result.status !== 'completed' || !parsed.success)
        throw new Error(copy('暂时无法核对系统入口。'));
      return parsed.data as Value<S>;
    }
  });
  useLayoutEffect(() => {
    const stop = () => {
      active.current?.abort();
      active.current = null;
    };
    const unregister = registerPluginDeactivation({ installationId }, async () => {
      stop();
      setPending(false);
      setNotice(undefined);
      setStopped(true);
      await client.cancelQueries({ queryKey: ['mobile-device', 'launcher', identity] });
      return () => setStopped(false);
    });
    const refresh = () => {
      if (!document.hidden && !active.current)
        void client.invalidateQueries({ queryKey: ['mobile-device', 'launcher', identity] });
    };
    document.addEventListener('visibilitychange', refresh);
    return () => {
      unregister();
      stop();
      document.removeEventListener('visibilitychange', refresh);
    };
  }, [client, identity, installationId]);
  const locked = busy || pending || stopped || query.isFetching;
  const status = query.isSuccess ? query.data : undefined;

  async function submit(
    action: MobileDeviceAction,
    input: Record<string, unknown>,
    confirm: (response: MobileDeviceResult) => { message: string; state?: Value<S> } | undefined
  ) {
    if (locked || active.current || !current() || !actions.includes(action) || document.hidden)
      return;
    const controller = new AbortController();
    active.current = controller;
    setPending(true);
    setNotice(undefined);
    try {
      const result = await invoke(action, input, controller.signal);
      if (active.current !== controller || !current()) return;
      if (result.status === 'cancelled') return setNotice({ message: copy('已取消') });

      const checked = confirm(result);
      if (checked) {
        if (checked.state)
          client.setQueryData(['mobile-device', 'launcher', identity], checked.state);
        return setNotice({ message: checked.message });
      }
      setNotice({ message: copy('无法核实操作结果，请重新核对。'), warning: true });
    } catch (error) {
      if (active.current === controller && current())
        setNotice({
          message: error instanceof Error ? error.message : copy('无法更新系统入口。'),
          warning: true
        });
    } finally {
      if (active.current === controller) {
        active.current = null;
        setPending(false);
        if (current() && !document.hidden) void query.refetch();
        void client.invalidateQueries({ queryKey: ['mobile-device', 'accesses', ownerId] });
      }
    }
  }
  const refresh = (
    <Action
      secondary
      disabled={locked}
      onClick={() => {
        setNotice(undefined);
        void query.refetch();
      }}
    >
      重新核对
    </Action>
  );
  const message = notice && (
    <StatusNotice tone={notice.warning ? 'warning' : 'info'}>{notice.message}</StatusNotice>
  );
  const unknown = query.isError ? '暂时无法核对' : '正在核对';

  const error = query.isError && <StatusNotice tone="warning">{query.error.message}</StatusNotice>;
  return {
    status,
    unknown,
    message,
    refresh,
    locked,
    pending,
    error,
    submit,
    clear: () => setNotice(undefined)
  };
}
