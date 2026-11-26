import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { Button, Checkbox, FormActions, Modal } from '@keeco/components/basic';
import { ShieldAlert } from 'lucide-react';
import { useState } from 'react';
import './AgentFullAccessConfirmation.css';

export function AgentFullAccessNotice({
  scope,
  acknowledged,
  onAcknowledgedChange
}: {
  scope: 'task' | 'defaults';
  acknowledged: boolean;
  onAcknowledgedChange: (value: boolean) => void;
}) {
  return (
    <div className="agent-home-full-access-content">
      <div className="agent-home-full-access-warning">
        <ShieldAlert size={20} aria-hidden />
        <p>
          {scope === 'defaults'
            ? interfaceCopy('新建任务会默认使用完全访问，在任务可访问的范围内直接执行操作。')
            : interfaceCopy(
                '当前任务会立即切换为完全访问。待处理的授权和确认会按新级别重新判断。'
              )}{' '}
          {interfaceCopy('资源权限和安全规则仍然生效。系统要求确认时，KeeCo 仍会问你。')}
        </p>
      </div>
      <Checkbox
        checked={acknowledged}
        onChange={(event) => onAcknowledgedChange(event.target.checked)}
      >
        {interfaceCopy('我了解减少操作前的确认可能带来的风险。')}
      </Checkbox>
    </div>
  );
}

export function AgentFullAccessConfirmation({
  onCancel,
  onConfirm,
  scope = 'task'
}: {
  onCancel: () => void;
  onConfirm: () => void;
  scope?: 'task' | 'defaults';
}) {
  useInterfaceLanguage();
  const [acknowledged, setAcknowledged] = useState(false);

  return (
    <Modal
      open
      title={interfaceCopy('启用完全访问权限')}
      overlaySize="compact"
      closable={false}
      mask={{ closable: false }}
      keyboard={false}
      className="agent-home-full-access-modal"
      footer={
        <FormActions>
          <Button onClick={onCancel}>{interfaceCopy('取消')}</Button>
          <Button
            type="primary"
            danger
            disabled={!acknowledged}
            onClick={() => {
              if (acknowledged) onConfirm();
            }}
          >
            {interfaceCopy('启用完全访问')}
          </Button>
        </FormActions>
      }
    >
      <AgentFullAccessNotice
        scope={scope}
        acknowledged={acknowledged}
        onAcknowledgedChange={setAcknowledged}
      />
    </Modal>
  );
}
