import { useLayoutEffect, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { mobileDeviceValues } from '@keeco/contracts/mobile-device';
import { StatusNotice } from '@keeco/components/basic';
import { getSessionGeneration, isSessionAttemptPending } from '@keeco/shared/api/session';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';
import { registerPluginDeactivation } from '@keeco/shared/pluginUI/deactivation';
import {
  Action,
  Buttons,
  Fact,
  Facts,
  Note,
  type Value,
  type DeviceSettingsProps
} from '../../../../../libraries/devices/client/DeviceControls';

export default function UsbSettings(props: DeviceSettingsProps) {
  if (!props.actions.includes('usb.pick')) return null;
  return <UsbControls {...props} />;
}

function UsbControls({ target, busy, generation, invoke }: DeviceSettingsProps) {
  const client = useQueryClient();
  const [device, setDevice] = useState<Value<'usb.pick'>['device']>();
  const [error, setError] = useState<string>();
  const [pending, setPending] = useState(false);
  const [stopped, setStopped] = useState(false);
  const active = useRef<AbortController | null>(null);
  const { installationId } = target;
  useLayoutEffect(() => {
    const clear = () => {
      active.current?.abort();
      active.current = null;
      setPending(false);
      setDevice(undefined);
      setError(undefined);
    };
    const hide = () => {
      if (document.hidden) clear();
    };
    const unregister = registerPluginDeactivation({ installationId }, async () => {
      clear();
      setStopped(true);
      return () => setStopped(false);
    });
    document.addEventListener('visibilitychange', hide);
    return () => {
      unregister();
      document.removeEventListener('visibilitychange', hide);
      active.current?.abort();
      active.current = null;
    };
  }, [installationId]);
  const locked = busy || pending || stopped;
  async function select() {
    const current = () =>
      !document.hidden && !isSessionAttemptPending() && generation === getSessionGeneration();
    if (locked || active.current || !current()) return;
    const controller = new AbortController();
    active.current = controller;
    setDevice(undefined);
    setError(undefined);
    setPending(true);
    try {
      const result = await invoke('usb.pick', {}, controller.signal);
      if (active.current !== controller || !current() || result.status === 'cancelled') return;
      const parsed = mobileDeviceValues['usb.pick'].safeParse(result.data);
      if (result.status !== 'completed' || !parsed.success)
        throw new Error(copy('无法核实操作结果，请重新核对。'));
      setDevice(parsed.data.device);
    } catch (cause) {
      if (active.current === controller && current())
        setError(cause instanceof Error ? cause.message : copy('无法核实操作结果，请重新核对。'));
    } finally {
      if (active.current === controller) {
        active.current = null;
        setPending(false);
        if (current()) void client.invalidateQueries({ queryKey: ['mobile-device', 'accesses'] });
      }
    }
  }
  return (
    <section className="mobile-plugin-members mobile-device-access mobile-personal-settings">
      <Facts title={copy('USB 外设')}>
        {device && (
          <>
            <Fact label="厂商编号">{device.vendorId}</Fact>
            <Fact label="产品编号">{device.productId}</Fact>
            <Fact label="设备类别">{device.deviceClass}</Fact>
            {device.interfaces.map(({ interfaceClass, subclass, protocol }, i) => (
              <Fact key={i} label={copy('接口 {{index}}', { index: i + 1 })}>
                {interfaceClass} / {subclass} / {protocol}
              </Fact>
            ))}
          </>
        )}
        <Buttons>
          <Action disabled={locked} onClick={() => void select()}>
            选择 USB 外设
          </Action>
        </Buttons>
      </Facts>
      {error && <StatusNotice tone="warning">{error}</StatusNotice>}
      {device && device.interfaces.length > 0 && <Note>接口依次显示类别、子类和协议。</Note>}
      {device?.interfacesTruncated && <Note>仅显示前 32 个接口。</Note>}
      <Note>只读取所选设备的接口信息，不打开设备或传输内容。</Note>
    </section>
  );
}
