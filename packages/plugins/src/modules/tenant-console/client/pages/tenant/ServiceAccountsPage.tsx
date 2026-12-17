import { useState } from 'react';
import { Plus } from 'lucide-react';
import { App, Button, Input, Modal, Alert, Skeleton, Select, Tag } from '@keeco/components/basic';
import { ConfirmActionButton } from '@keeco/components/basic/ConfirmActionButton';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { ProPageContainer } from '@keeco/components/advanced';
import { PageActionsSlot, PageHeader } from '@keeco/components/advanced/PageSkeletons';
import { GatewayKeys, ModelGrantPicker } from '@keeco/components/advanced/GatewayKeys';
import { serviceAccountsApi, type ServiceAccountView } from '@keeco/shared/api';
import {
  useServiceAccountGovernance,
  useCreateServiceAccount,
  useUpdateServiceAccount,
  useCreateServiceAccountKey,
  useRevokeServiceAccountKey,
  useRotateServiceAccountKey
} from '@keeco/shared/hooks';

function accountInput(a: ServiceAccountView) {
  return {
    name: a.name,
    description: a.description,
    ownerUserId: a.ownerUserId,
    status: a.status,
    modelScope: a.modelScope,
    scopes: a.scopes,
    endpointScope: a.endpointScope,
    workspaceScope: a.workspaceScope,
    ipAllowlist: a.ipAllowlist
  };
}

export default function ServiceAccountsPage() {
  const { message } = App.useApp();
  const query = useServiceAccountGovernance({ retry: false });
  const createAccount = useCreateServiceAccount();
  const updateAccount = useUpdateServiceAccount();
  const createKey = useCreateServiceAccountKey();
  const revoke = useRevokeServiceAccountKey();
  const rotate = useRotateServiceAccountKey();
  const [current, setCurrent] = useState('');
  const [editing, setEditing] = useState<ServiceAccountView | 'new' | null>(null);
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [selected, setSelected] = useState<string[]>([]);
  const [error, setError] = useState('');
  const { serviceAccounts: accounts = [], models = [], keys = [] } = query.data ?? {};
  const account = accounts.find((a) => a.id === current) ?? accounts[0];
  const pending = createAccount.isPending || updateAccount.isPending;
  const enabled = account?.status === 'active';
  const available = models.filter((m) => account?.modelScope.includes(m.id));
  function edit(a?: ServiceAccountView) {
    setName(a?.name ?? '');
    setDescription(a?.description ?? '');
    setSelected(a?.modelScope.filter((id) => models.some((m) => m.id === id)) ?? []);
    setError('');
    setEditing(a ?? 'new');
  }
  async function save() {
    if (!editing || pending || !name.trim() || !selected.length) return;
    const values = { name: name.trim(), description: description.trim(), modelScope: selected };
    try {
      const next =
        editing === 'new'
          ? await createAccount.mutateAsync(values)
          : await updateAccount.mutateAsync({
              id: editing.id,
              body: { ...accountInput(editing), ...values }
            });
      setCurrent(next.id);
      setEditing(null);
      void message.success('已保存服务账号');
    } catch (err) {
      setError((err as Error).message || '无法保存服务账号');
    }
  }
  return (
    <ProPageContainer surface="admin">
      <div className="service-account-page">
        <PageHeader
          title="服务账号"
          actions={
            <Button
              type={account ? 'default' : 'primary'}
              disabled={query.isLoading || !!query.error}
              icon={<Plus size={16} />}
              onClick={() => edit()}
            >
              新建服务账号
            </Button>
          }
        />
        {query.isLoading ? (
          <Skeleton active />
        ) : query.error ? (
          <Alert
            type="error"
            title="无法加载服务账号"
            action={<Button onClick={() => void query.refetch()}>重试</Button>}
          />
        ) : !account ? (
          <StatusNotice tone="neutral">
            暂无服务账号。为应用创建独立账号后，可按模型签发密钥。
          </StatusNotice>
        ) : (
          <>
            <div className="service-account-summary">
              <div className="service-account-controls">
                <Select
                  className="service-account-select"
                  aria-label="选择服务账号"
                  showSearch
                  optionFilterProp="label"
                  value={account.id}
                  options={accounts.map((a) => ({ label: a.name, value: a.id }))}
                  onChange={setCurrent}
                />
                <span className="gateway-key-status" data-tone={enabled ? 'active' : 'off'}>
                  {enabled ? '已启用' : '已停用'}
                </span>
                <div className="service-account-actions">
                  <span className="service-account-grant-count">
                    {available.length ? '已授权 ' + available.length + ' 个模型' : '暂无可用模型'}
                  </span>
                  <Button type="link" onClick={() => edit(account)}>
                    编辑账号
                  </Button>
                  <ConfirmActionButton
                    type="text"
                    danger={enabled}
                    confirmTitle={enabled ? '停用服务账号' : '启用服务账号'}
                    confirmLabel={enabled ? '停用' : '启用'}
                    confirmContent={
                      enabled
                        ? '该账号下所有密钥将停止调用。'
                        : '该账号下仍在有效期内的密钥将恢复调用。'
                    }
                    onConfirm={() =>
                      updateAccount.mutateAsync({
                        id: account.id,
                        body: { ...accountInput(account), status: enabled ? 'disabled' : 'active' }
                      })
                    }
                  >
                    {enabled ? '停用' : '启用'}
                  </ConfirmActionButton>
                </div>
                <PageActionsSlot />
              </div>
              {account.description && (
                <p className="service-account-description" title={account.description}>
                  {account.description}
                </p>
              )}
              <div className="service-model-grants">
                <span>授权上限</span>
                {available.slice(0, 3).map((m) => (
                  <Tag key={m.id} title={m.name + ' · ' + m.modelId}>
                    {m.name}
                  </Tag>
                ))}
                {available.length > 3 && (
                  <Button type="link" onClick={() => edit(account)}>
                    查看全部 {available.length} 个模型
                  </Button>
                )}
                {!available.length && <span>暂无可用模型，请编辑账号。</span>}
              </div>
            </div>
            <GatewayKeys
              key={account.id}
              service
              disabled={!enabled}
              entries={keys.filter(
                (k) => k.serviceAccountId === account.id && k.status === 'active'
              )}
              models={available}
              create={async (body) =>
                (await createKey.mutateAsync({ serviceAccountId: account.id, body })).key
              }
              copy={(id) => serviceAccountsApi.copyKey(account.id, id)}
              rotate={async (id) => (await rotate.mutateAsync({ id })).key}
              revoke={(id) => revoke.mutateAsync(id)}
            />
          </>
        )}
        {editing && (
          <Modal
            open
            overlaySize="prompt"
            title={editing === 'new' ? '新建服务账号' : '编辑服务账号'}
            cancelText="取消"
            okText="保存"
            confirmLoading={pending}
            okButtonProps={{ disabled: !selected.length || !name.trim() }}
            onCancel={() => {
              if (!pending) setEditing(null);
            }}
            onOk={() => void save()}
          >
            <div className="gateway-key-form">
              {error && <Alert type="error" title={error} />}
              <label>
                账号名称
                <Input
                  aria-label="账号名称"
                  placeholder="例如，知识库服务"
                  maxLength={128}
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                />
              </label>
              <label>
                说明
                <Input
                  aria-label="说明"
                  placeholder="选填"
                  maxLength={256}
                  value={description}
                  onChange={(e) => setDescription(e.target.value)}
                />
              </label>
              <ModelGrantPicker selected={selected} models={models} onChange={setSelected} />
              <small>密钥只能访问这里选中的模型。取消授权后，已有密钥也会失去对应权限。</small>
            </div>
          </Modal>
        )}
      </div>
    </ProPageContainer>
  );
}
