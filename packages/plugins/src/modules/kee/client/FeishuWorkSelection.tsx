import { Link } from 'react-router-dom';
import { Checkbox, Select, StatusNotice } from '@keeco/components/basic';
import {
  feishuWorkAccess,
  feishuWorkSources,
  type FeishuPermissionReport,
  type FeishuWorkSource,
  type FeishuWorkSettings
} from '@keeco/contracts';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';
import { emptyPurchase } from './FeishuWorkSetup';

type ChoiceProps = {
  selected: FeishuWorkSource[];
  disabled: boolean;
  value: FeishuWorkSettings;
  set: (patch: Partial<FeishuWorkSettings>) => void;
  setChat: (checked: boolean) => void;
};

export function SourceSelection({ selected, value, disabled, set, setChat }: ChoiceProps) {
  return (
    <div className="kee-feishu-body">
      <div className="kee-feishu-choices" role="group" aria-label={copy('预读范围')}>
        <Checkbox
          disabled={disabled}
          checked={selected.includes('chat')}
          onChange={(e) => setChat(e.target.checked)}
        >
          {copy('群消息')}
        </Checkbox>
        <Checkbox
          disabled={disabled}
          checked={value.mail !== 'off'}
          onChange={(e) => set({ mail: e.target.checked ? 'unread' : 'off' })}
        >
          {copy('邮件')}
        </Checkbox>
        <Checkbox
          disabled={disabled}
          checked={value.approvals}
          onChange={(e) => set({ approvals: e.target.checked, purchase: undefined })}
        >
          {copy('检查轮到我处理的审批')}
        </Checkbox>
      </div>
      {value.mail !== 'off' && (
        <>
          <label>
            {copy('飞书邮箱')}
            <Select
              aria-label={copy('飞书邮箱')}
              disabled={disabled}
              value={value.mail}
              options={[
                { value: 'unread', label: copy('仅预读未读邮件') },
                { value: 'inbox', label: copy('预读收件箱来件，含已读') }
              ]}
              onChange={(mail) => set({ mail })}
            />
          </label>
          {value.mail === 'unread' && (
            <p className="kee-card-state">
              {copy('默认只看检查时还未读的邮件。想包含已读邮件，可更改上方范围。')}
            </p>
          )}
        </>
      )}
      {value.approvals && (
        <Checkbox
          disabled={disabled}
          checked={!!value.purchase}
          onChange={(e) => set({ purchase: e.target.checked ? emptyPurchase() : undefined })}
        >
          {copy('核对采购预算')}
        </Checkbox>
      )}
    </div>
  );
}

export function needsWorkAccess(report: FeishuPermissionReport, source: FeishuWorkSource) {
  const access = feishuWorkAccess(report, [source]);
  return !!(access.unavailable || access.enable.length || access.missing.length);
}

export function SourceStatus({
  selected,
  missing,
  needsChat,
  authorization
}: {
  selected: FeishuWorkSource[];
  missing: FeishuWorkSource[];
  needsChat: boolean;
  authorization: string;
}) {
  if (!selected.length)
    return <p className="kee-card-state">{copy('请选择要预读的资料，可先只开一项。')}</p>;
  if (missing.length)
    return (
      <StatusNotice
        tone="warning"
        actions={<Link to={authorization}>{copy('去飞书补充只读授权')}</Link>}
      >
        {copy('以下资料缺少读取权限或尚未启用对应工具。请先补充授权，或取消勾选。')}
        <ul>
          {missing.map((source) => (
            <li key={source}>{copy(feishuWorkSources[source].label)}</li>
          ))}
        </ul>
      </StatusNotice>
    );
  if (needsChat)
    return (
      <StatusNotice tone="info">
        {copy('请选择具体群聊，或取消勾选“群消息”。其他群聊不会进入预读。')}
      </StatusNotice>
    );
  return null;
}
