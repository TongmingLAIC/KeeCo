import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';
import {
  Action,
  Buttons,
  Fact,
  Facts,
  Note,
  type Controls,
  type Value
} from '../../../../../libraries/devices/client/DeviceControls';
import { useState, useRef } from 'react';
import { Time, digits } from '../../../../../libraries/devices/communication/client/Phone';
import { mobileDeviceActions, mobileDeviceValues } from '@keeco/contracts/mobile-device';
import { Input, Select } from '@keeco/components/basic';
import { deviceSettings } from '../../../../../libraries/devices/client/DeviceSettings';
const calls = {
  connected: '已接通',
  missed: '未接',
  answeredElsewhere: '已在其他设备接听',
  cancelled: '已取消',
  unknown: '无法核实'
};
function Dialer({
  state,
  detail: history,
  locked,
  execute,
  actions,
  collapse
}: Controls & { state: Value<'dialer.status'>; detail?: Value<'dialer.history'> }) {
  const [number, setNumber] = useState('');
  const [line, setChoice] = useState<string | undefined>(() =>
    state.lines.length === 1 ? state.lines[0]!.ref : undefined
  );
  const input = useRef<HTMLDivElement>(null);
  const validLine = state.lines.some((l) => l.ref === line);
  const call = mobileDeviceActions['dialer.call'].safeParse({ number: digits(number), line });
  return (
    <>
      <Facts>
        <Fact label="可用线路">{copy('{{count}} 条', { count: state.lines.length })}</Fact>
        <Buttons>
          {actions.includes('dialer.settings') && (
            <Action disabled={locked} onClick={() => void execute('dialer.settings')}>
              默认应用设置
            </Action>
          )}
          <Action secondary disabled={locked} onClick={() => void execute('dialer.status')}>
            刷新线路
          </Action>
        </Buttons>
      </Facts>
      {!state.lines.length && <Note>当前没有可用的蜂窝线路，请检查 SIM 卡和蜂窝网络后刷新。</Note>}
      {line && !validLine && state.lines.length > 0 && (
        <Note>所选线路已不可用，请刷新并重新选择。</Note>
      )}
      <Note>请在系统设置中将 KeeCo 选为默认拨号应用。可用线路不代表已经设为默认。</Note>
      {state.truncated && <Note>仅显示前 16 条线路。</Note>}
      {state.lines.length > 0 && actions.includes('dialer.call') && (
        <>
          <div ref={input}>
            <Facts title={copy('拨打电话')}>
              <div>
                <span>{copy('蜂窝线路')}</span>
                <Select<string>
                  aria-label={copy('蜂窝线路')}
                  className="mobile-personal-input"
                  virtual={false}
                  disabled={locked}
                  value={validLine ? line : undefined}
                  placeholder={copy('选择线路')}
                  options={state.lines.map(({ ref, label }, i) => ({
                    value: ref,
                    label: String(i + 1) + ' · ' + label
                  }))}
                  onChange={setChoice}
                />
              </div>
              <div>
                <span>{copy('电话号码')}</span>
                <Input
                  type="tel"
                  className="mobile-personal-input"
                  autoComplete="off"
                  aria-label={copy('电话号码')}
                  value={number}
                  disabled={locked}
                  onChange={(e) => setNumber(e.target.value)}
                />
              </div>
              {number && !call.success && (
                <Note>请输入 7 到 15 位普通电话号码，不支持短码或分机。</Note>
              )}
              <Buttons>
                <Action
                  disabled={locked || !call.success || !validLine}
                  onClick={() => {
                    if (validLine && call.success) void execute('dialer.call', call.data);
                  }}
                >
                  核对并拨号
                </Action>
              </Buttons>
            </Facts>
          </div>
          <Note>由你在 iPhone 上确认。交给系统后，KeeCo 无法确认是否接通。</Note>
        </>
      )}
      {actions.includes('dialer.history') && (
        <>
          <Facts title={copy('近期通话')}>
            <Buttons>
              <Action disabled={locked} onClick={() => void execute('dialer.history')}>
                {history ? '刷新记录' : '查看近期通话'}
              </Action>
              {history && (
                <Action secondary disabled={locked} onClick={collapse}>
                  收起
                </Action>
              )}
            </Buttons>
          </Facts>
          <Note>
            仅显示成为默认拨号应用后，iOS 提供的最近 30 天、最多 50 条记录。查看不会标记已读。
          </Note>
        </>
      )}
      {history && !history.calls.length && <Note>系统没有提供可显示的通话记录。</Note>}
      {history?.calls.map((item) => (
        <Facts key={item.ref} title={item.number ?? copy('号码未提供')}>
          <Fact label={item.direction === 'incoming' ? '来电' : '去电'}>
            {copy(calls[item.status])}
          </Fact>
          <Fact label="通话时间">
            <Time at={item.at} />
          </Fact>
          {item.durationSeconds > 0 && (
            <Fact label="通话时长">{copy('{{count}} 秒', { count: item.durationSeconds })}</Fact>
          )}
          {item.number && state.lines.length > 0 && actions.includes('dialer.call') && (
            <Buttons>
              <Action
                secondary
                disabled={locked}
                onClick={() => {
                  setNumber(item.number!);
                  input.current?.scrollIntoView?.({ block: 'start' });
                }}
              >
                填入号码
              </Action>
            </Buttons>
          )}
        </Facts>
      ))}
      {history?.truncated && <Note>仅显示最近 50 条记录。</Note>}
    </>
  );
}

export default deviceSettings<'dialer.status', Value<'dialer.history'>>({
  title: '蜂窝拨号',
  status: 'dialer.status',
  View: Dialer,
  opened: (action) =>
    action === 'dialer.call' ? copy('已交给系统拨号，无法确认是否接通。') : undefined,
  completed(action, data) {
    if (action === 'dialer.history') return { detail: mobileDeviceValues[action].parse(data) };
  }
});
