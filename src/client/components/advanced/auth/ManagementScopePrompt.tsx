import { useId, useState, type ReactNode } from 'react';
import { Button, ContentState, Modal, Select } from '@keeco/components/basic';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import type { ManagementScope } from '@keeco/shared/auth/useManagementScopes';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';

interface ManagementScopePromptProps {
  scopes?: ManagementScope[];
  scopeName: string;
  current?: ManagementScope;
  busy: boolean;
  error?: string;
  unavailable?: string;
  recovery?: ReactNode;
  inline?: boolean;
  onCancel: () => void;
  onRetry: () => void;
  onChoose: (scope: ManagementScope) => void;
}

export function ManagementScopePrompt({
  scopes,
  scopeName,
  current,
  busy,
  error,
  unavailable,
  recovery,
  inline,
  onCancel,
  onRetry,
  onChoose
}: ManagementScopePromptProps) {
  useInterfaceLanguage();
  const id = useId();
  const [choice, setChoice] = useState<string>();
  const [trigger] = useState(() =>
    typeof document === 'undefined' ? null : document.activeElement
  );
  function cancel() {
    if (busy) return;
    onCancel();
    queueMicrotask(() => {
      if (trigger instanceof HTMLElement && trigger.isConnected)
        trigger.focus({ preventScroll: true });
    });
  }
  const selected =
    scopes?.find((item) => item.tenantId === (choice ?? current?.tenantId)) ?? scopes?.[0];
  const retry = Boolean(error) || scopes?.length === 0;
  let title = current
    ? interfaceCopy('切换管理范围')
    : interfaceCopy('进入{{v0}}', { v0: interfaceCopy(scopeName) });
  if (error) title = interfaceCopy('暂时无法进入管理');
  else if (unavailable) title = interfaceCopy('控制台暂不可用');
  else if (retry) title = interfaceCopy('暂无{{v0}}权限', { v0: interfaceCopy(scopeName) });
  const action = retry
    ? interfaceCopy('重新读取授权')
    : interfaceCopy(current ? '确定' : '进入管理');
  function submit() {
    if (busy) return;
    if (retry) onRetry();
    else if (
      selected &&
      current &&
      selected.tenantId === current.tenantId &&
      selected.userId === current.userId
    )
      cancel();
    else if (selected) onChoose(selected);
  }
  const content = error ? (
    <div className="management-credential-fields">
      <StatusNotice tone="error">{interfaceCopy(error)}</StatusNotice>
      {recovery}
    </div>
  ) : !scopes ? (
    <ContentState
      busy
      title={interfaceCopy('正在读取{{v0}}授权', { v0: interfaceCopy(scopeName) })}
    />
  ) : !scopes.length ? (
    <div className="management-credential-fields">
      <StatusNotice tone="warning" role="status">
        {unavailable
          ? interfaceCopy(unavailable)
          : interfaceCopy(
              scopeName === '平台管理'
                ? '当前账号没有平台管理授权。如需使用此功能，请联系平台管理员。'
                : '当前账号没有此范围的管理授权。如需使用此功能，请联系管理员。'
            )}
      </StatusNotice>
      {recovery}
    </div>
  ) : (
    <div className="management-credential-field">
      <label htmlFor={id}>{interfaceCopy('管理范围')}</label>
      <Select
        id={id}
        value={selected?.tenantId}
        disabled={busy}
        onChange={setChoice}
        options={scopes.map((item) => ({ value: item.tenantId, label: item.name }))}
      />
    </div>
  );
  const form = (
    <form
      id={id + '-form'}
      onSubmit={(event) => {
        event.preventDefault();
        submit();
      }}
    >
      {content}
    </form>
  );
  const disabled = !retry && !selected;
  if (inline)
    return (
      <section className="management-credential-fields" aria-label={title}>
        {form}
        <div className="management-credential-actions">
          <Button type="text" disabled={busy} onClick={cancel}>
            {interfaceCopy('取消')}
          </Button>
          <Button
            type="primary"
            form={id + '-form'}
            htmlType="submit"
            loading={busy}
            disabled={disabled}
          >
            {action}
          </Button>
        </div>
      </section>
    );
  return (
    <Modal
      open
      title={title}
      onCancel={cancel}
      cancelText={interfaceCopy('取消')}
      okText={action}
      okButtonProps={{ form: id + '-form', htmlType: 'submit', disabled }}
      confirmLoading={busy}
    >
      {form}
    </Modal>
  );
}
