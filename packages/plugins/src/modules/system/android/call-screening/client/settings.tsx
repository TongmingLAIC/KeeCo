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
import { Input, Segmented, StatusNotice } from '@keeco/components/basic';
import { deviceSettings } from '../../../../../libraries/devices/client/DeviceSettings';
const decisions = { allow: '标记并放行', silence: '静音', reject: '拒接' } as const;
const outcomes = { allow: '已请求放行', silence: '已请求静音', reject: '已请求拒接' } as const;
type Rule = Value<'screening.status'>['rules'][number];

function Screening({
  state,
  locked,
  execute,
  actions
}: Controls & { state: Value<'screening.status'> }) {
  const { held, rules, recent } = state;
  const [edit, setEdit] = useState<Partial<Rule>>();
  const panel = useRef<HTMLDivElement>(null);
  const selected = edit?.ref ? rules.find((item) => item.ref === edit.ref) : undefined;
  const change = mobileDeviceActions['screening.save'].safeParse({
    ...edit,
    number: digits(edit?.number ?? ''),
    label: edit?.label?.trim()
  });
  const save = actions.includes('screening.save') && held;
  return (
    <>
      <Facts>
        <Fact label="当前筛选应用">{copy(held ? '已设为 KeeCo' : '未设为 KeeCo')}</Fact>
        <Buttons>
          {held
            ? actions.includes('screening.settings') && (
                <Action disabled={locked} onClick={() => void execute('screening.settings')}>
                  打开系统设置
                </Action>
              )
            : actions.includes('screening.request') && (
                <Action disabled={locked} onClick={() => void execute('screening.request')}>
                  设为筛选应用
                </Action>
              )}
          <Action secondary disabled={locked} onClick={() => void execute('screening.status')}>
            刷新状态
          </Action>
        </Buttons>
      </Facts>
      <Note>
        仅筛选 Android 交给 KeeCo
        的来电。按完整号码在本机匹配，未命中时放行。无需读取通讯录或系统通话记录。
      </Note>
      <Note>停用插件、退出账号或授权到期会清除本机规则和命中记录。默认应用仍由系统管理。</Note>
      <div ref={panel}>
        <Facts title={copy('本机规则')}>
          <Fact label="已保存">{rules.length} / 100</Fact>
          {save && !edit && (
            <Buttons>
              <Action
                disabled={locked || rules.length >= 100}
                onClick={() => setEdit({ decision: 'allow' })}
              >
                添加规则
              </Action>
            </Buttons>
          )}
        </Facts>
        {save && edit && (
          <Facts title={copy(edit.ref ? '编辑规则' : '添加规则')}>
            {edit.ref ? (
              <Fact label="完整号码">{edit.number}</Fact>
            ) : (
              <div>
                <span>{copy('完整号码')}</span>
                <Input
                  className="mobile-personal-input"
                  type="tel"
                  autoComplete="off"
                  aria-label={copy('完整号码')}
                  value={edit.number ?? ''}
                  disabled={locked}
                  onChange={(e) => setEdit({ ...edit, number: e.target.value })}
                />
              </div>
            )}
            <div>
              <span>{copy('标签')}</span>
              <Input
                className="mobile-personal-input"
                autoComplete="off"
                aria-label={copy('标签')}
                value={edit.label ?? ''}
                maxLength={32}
                disabled={locked}
                onChange={(e) => setEdit({ ...edit, label: e.target.value })}
              />
            </div>
            <div>
              <span>{copy('处理方式')}</span>
              <Segmented
                aria-label={copy('处理方式')}
                value={edit.decision}
                disabled={locked}
                options={Object.entries(decisions).map(([value, title]) => ({
                  value,
                  label: copy(title)
                }))}
                onChange={(decision) =>
                  setEdit({ ...edit, decision: decision as Rule['decision'] })
                }
              />
            </div>
            <Note>
              {edit.decision === 'allow'
                ? '放行后仅在本机命中记录中显示标签。'
                : edit.decision === 'silence'
                  ? '静音会让匹配的来电不响铃。系统仍保留通话记录。'
                  : '匹配后将请求系统拒接。系统仍保留通话记录。'}
            </Note>
            {edit.ref && !selected ? (
              <StatusNotice tone="warning">
                {copy('规则已变更，请取消编辑后重新选择。')}
              </StatusNotice>
            ) : (
              !change.success && (
                <Note>请输入 3 到 15 位数字和不超过 32 个字的标签，可在号码开头加 +。</Note>
              )
            )}
            <Buttons>
              <Action
                disabled={locked || !change.success || (!!edit.ref && !selected)}
                onClick={() => {
                  if (change.success) void execute('screening.save', change.data);
                }}
              >
                保存规则
              </Action>
              <Action secondary disabled={locked} onClick={() => setEdit(undefined)}>
                取消编辑
              </Action>
            </Buttons>
          </Facts>
        )}
      </div>
      {!held && <Note>设为筛选应用后，可为一个号码添加标签、静音或拒接规则。</Note>}
      {rules.map((rule) => (
        <Facts key={rule.ref}>
          <div>
            <strong>{rule.label}</strong>
            <bdi>{rule.number}</bdi>
          </div>
          <Fact label="处理方式">{copy(decisions[rule.decision])}</Fact>
          <Buttons>
            {save && (
              <Action
                disabled={locked || !!edit}
                onClick={() => {
                  setEdit(rule);
                  panel.current?.scrollIntoView?.({ block: 'start' });
                }}
              >
                编辑
              </Action>
            )}
            {actions.includes('screening.remove') && (
              <Action
                secondary
                disabled={locked || !!edit}
                onClick={() => void execute('screening.remove', { ref: rule.ref })}
              >
                移除
              </Action>
            )}
          </Buttons>
        </Facts>
      ))}
      {!!recent.length && (
        <>
          <Facts title={copy('最近命中')}>
            {recent.map((event, i) => (
              <div key={event.ref + event.at + i}>
                <span>
                  {rules.find((rule) => rule.ref === event.ref)?.label}
                  <small>
                    <Time at={event.at} />
                  </small>
                </span>
                <strong>{copy(outcomes[event.decision])}</strong>
              </div>
            ))}
          </Facts>
          <Note>这里只记录本机向系统提交的处理方式。未命中的号码不写入 KeeCo。</Note>
        </>
      )}
    </>
  );
}

export default deviceSettings({
  title: '来电识别与筛选',
  status: 'screening.status',
  View(props) {
    return <Screening key={String(props.state.held)} {...props} />;
  },
  completed(action, data) {
    if (action !== 'screening.save' && action !== 'screening.remove') return;
    return {
      state: mobileDeviceValues[action].parse(data),
      resetForm: true,
      notice: copy(action === 'screening.save' ? '规则已保存。' : '规则已移除。')
    };
  }
});
