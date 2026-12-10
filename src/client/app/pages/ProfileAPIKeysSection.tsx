import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { copyTextToClipboard as copyText } from '@keeco/components/basic';
import {
  Alert,
  App,
  Button,
  Form,
  Input,
  Modal,
  Popconfirm,
  Radio,
  Skeleton
} from '@keeco/components/basic';
import { SettingsSection } from '@keeco/components/advanced/PageSkeletons';
import { Copy, KeyRound, Plus, Trash2 } from 'lucide-react';
import { useMemo, useRef, useState } from 'react';
import {
  type CreateGatewayAPIKeyRequest,
  type GatewayAPIKeyPurpose,
  type GatewayAPIKeyView
} from '@keeco/shared/api';
import { formatFullDateTime } from '@keeco/shared/domain';
import {
  useCreateGatewayAPIKey,
  useDeleteGatewayAPIKey,
  useGatewayAPIKeys
} from '@keeco/shared/hooks';
import { maskSensitiveKey } from '../components/sensitiveKey';
import { ProfilePageHeader } from './ProfilePageHeader';

interface CreatedGatewayKeySecret {
  id: string;
  token: string;
}

interface CreateKeyFormValues {
  name: string;
  purpose: GatewayAPIKeyPurpose;
}

const PURPOSE_OPTIONS: Array<{
  value: GatewayAPIKeyPurpose;
  label: string;
}> = [
  {
    value: 'coding_agent',
    get label() {
      return interfaceCopy('接入 Coding 工具');
    }
  },
  {
    value: 'general',
    label: 'API'
  }
];

function purposeLabel(purpose: GatewayAPIKeyPurpose): string {
  return PURPOSE_OPTIONS.find((item) => item.value === purpose)?.label ?? purpose;
}

export default function ProfileAPIKeysSection() {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const { message } = App.useApp();
  const apiKeysQuery = useGatewayAPIKeys(undefined, { retry: false });
  const createAPIKey = useCreateGatewayAPIKey();
  const deleteAPIKey = useDeleteGatewayAPIKey();
  const [replacing, setReplacing] = useState<GatewayAPIKeyView>();
  const [createOpen, setCreateOpen] = useState(false);
  const creating = useRef(false);
  const [createError, setCreateError] = useState('');
  const [createdSecret, setCreatedSecret] = useState<CreatedGatewayKeySecret | null>(null);
  const [createForm] = Form.useForm<CreateKeyFormValues>();

  const apiKeys = useMemo(
    () => (apiKeysQuery.data ?? []).filter((key) => key.status === 'active'),
    [apiKeysQuery.data]
  );

  async function handleCreate(values: CreateKeyFormValues) {
    if (creating.current) return;
    creating.current = true;
    setCreateError('');
    const body: CreateGatewayAPIKeyRequest = {
      name: values.name.trim(),
      purpose: values.purpose
    };
    try {
      const created = await createAPIKey.mutateAsync(body);
      setCreatedSecret({ id: created.id, token: created.token });
      createForm.resetFields();
      setCreateOpen(false);
    } catch (err) {
      setCreateError((err as Error).message || 'API Key 创建失败');
    } finally {
      creating.current = false;
    }
  }

  async function copySecret(token: string) {
    const copied = await copyText(token);
    if (copied) {
      void message.success('API Key 已复制');
      return;
    }
    void message.error('复制失败，请手动复制');
  }

  async function copyGatewayKey(key: GatewayAPIKeyView) {
    const token = key.token?.trim();
    if (!token) {
      setReplacing(key);
      setCreateError('');
      createForm.setFieldsValue({ name: `${key.name}（新密钥）`, purpose: key.purpose });
      setCreateOpen(true);
      return;
    }
    await copySecret(token);
  }

  async function handleDelete(id: string) {
    try {
      await deleteAPIKey.mutateAsync(id);
      setCreatedSecret((current) => (current?.id === id ? null : current));
      void message.success('API Key 已删除');
    } catch (err) {
      void message.error((err as Error).message || 'API Key 删除失败');
      throw err;
    }
  }

  return (
    <section className="profile-single-page profile-api-keys-page" aria-label="API Keys">
      <ProfilePageHeader
        title="API Keys"
        primaryAction={
          <Button
            type="primary"
            icon={<Plus size={14} />}
            loading={createAPIKey.isPending}
            onClick={() => {
              createForm.resetFields();
              setCreateError('');
              setReplacing(undefined);
              setCreateOpen(true);
            }}
          >
            {interfaceCopy('新建 API Key')}
          </Button>
        }
      />

      {createdSecret ? (
        <Alert
          showIcon
          closable={{ onClose: () => setCreatedSecret(null) }}
          type="success"
          className="profile-api-key-created"
          title={interfaceCopy('API Key 已创建')}
          description={
            <div className="profile-api-key-created-body">
              {replacing ? (
                <p>
                  {interfaceCopy('新密钥已创建。更新客户端后，可在列表中停用原密钥「{{v0}}」。', {
                    v0: replacing.name
                  })}
                </p>
              ) : null}
              <Input.TextArea
                readOnly
                value={createdSecret.token}
                autoSize={{ minRows: 3, maxRows: 5 }}
                aria-label={interfaceCopy('新创建的 API Key')}
              />
              <Button
                type="text"
                icon={<Copy size={14} />}
                onClick={() => void copySecret(createdSecret.token)}
              >
                {interfaceCopy('复制 API Key')}
              </Button>
            </div>
          }
        />
      ) : null}

      <SettingsSection title={interfaceCopy('我的密钥')}>
        {apiKeysQuery.error ? (
          <Alert
            type="error"
            title={interfaceCopy('API Key 加载失败')}
            action={
              <Button loading={apiKeysQuery.isFetching} onClick={() => void apiKeysQuery.refetch()}>
                {interfaceCopy('重试')}
              </Button>
            }
          />
        ) : null}
        {apiKeysQuery.isLoading ? (
          <Skeleton active paragraph={{ rows: 3 }} />
        ) : apiKeys.length ? (
          <ul className="profile-key-list">
            {apiKeys.map((record) => (
              <li key={record.id}>
                <div className="profile-key-identity">
                  <span className="profile-key-icon" aria-hidden>
                    <KeyRound size={20} />
                  </span>
                  <div className="profile-key-info">
                    <h3>{record.name}</h3>
                    <span className="profile-key-purpose">
                      <span>{interfaceCopy('用途')}</span>
                      {purposeLabel(record.purpose)}
                    </span>
                  </div>
                </div>
                <div className="profile-key-secret">
                  <code>{maskSensitiveKey(record.token || record.tokenPreview)}</code>
                  {!record.token && (
                    <StatusNotice as="p" tone="warning">
                      {interfaceCopy('原密钥仍可使用，无法显示完整值')}
                    </StatusNotice>
                  )}
                </div>
                <div className="profile-key-actions">
                  <Button
                    variant="outlined"
                    aria-label={`${interfaceCopy(record.token ? '复制' : '创建替代密钥')} ${record.name}`}
                    icon={record.token ? <Copy size={14} /> : <Plus size={14} />}
                    onClick={() => void copyGatewayKey(record)}
                  >
                    {interfaceCopy(record.token ? '复制' : '创建替代密钥')}
                  </Button>
                  <Popconfirm
                    title={interfaceCopy('删除 API Key')}
                    description={interfaceCopy(
                      '确认删除 {{v0}}？删除后使用该 Key 的调用会立即失效，此操作不可恢复。',
                      { v0: record.name }
                    )}
                    okText={interfaceCopy('确认删除')}
                    cancelText={interfaceCopy('取消')}
                    okType="danger"
                    onConfirm={() => handleDelete(record.id)}
                  >
                    <Button
                      type="text"
                      danger
                      icon={<Trash2 size={14} />}
                      loading={deleteAPIKey.isPending && deleteAPIKey.variables === record.id}
                    >
                      {interfaceCopy('删除')}
                    </Button>
                  </Popconfirm>
                </div>
                <dl className="profile-key-meta">
                  <div>
                    <dt>{interfaceCopy('创建时间')}</dt>
                    <dd>
                      <time dateTime={record.createdAt}>
                        {formatFullDateTime(record.createdAt)}
                      </time>
                    </dd>
                  </div>
                  <div>
                    <dt>{interfaceCopy('最后使用')}</dt>
                    <dd>
                      {record.lastUsedAt ? (
                        <time dateTime={record.lastUsedAt}>
                          {formatFullDateTime(record.lastUsedAt)}
                        </time>
                      ) : (
                        interfaceCopy('尚未使用')
                      )}
                    </dd>
                  </div>
                </dl>
              </li>
            ))}
          </ul>
        ) : (
          !apiKeysQuery.error && (
            <StatusNotice as="p" tone="neutral">
              {interfaceCopy('暂无 API Key')}
            </StatusNotice>
          )
        )}
      </SettingsSection>

      <Modal
        overlaySize="standard"
        title={replacing ? interfaceCopy('创建替代密钥') : interfaceCopy('新建 API Key')}
        open={createOpen}
        okText={interfaceCopy('创建')}
        cancelText={interfaceCopy('取消')}
        confirmLoading={createAPIKey.isPending}
        destroyOnHidden
        onCancel={() => {
          if (creating.current || createAPIKey.isPending) return;
          createForm.resetFields();
          setCreateOpen(false);
        }}
        onOk={() => void createForm.submit()}
      >
        {createError ? <Alert type="error" title={createError} /> : null}
        <Form<CreateKeyFormValues>
          form={createForm}
          layout="vertical"
          initialValues={{ purpose: undefined }}
          onFinish={handleCreate}
          disabled={createAPIKey.isPending}
        >
          <Form.Item
            name="name"
            label={interfaceCopy('名称')}
            rules={[{ required: true, whitespace: true, message: '请输入名称' }]}
          >
            <Input
              autoComplete="off"
              placeholder={interfaceCopy('例如 Codex 本地开发 / 业务服务调用')}
            />
          </Form.Item>
          <Form.Item
            name="purpose"
            label={interfaceCopy('用途')}
            rules={[{ required: true, message: '请选择用途' }]}
          >
            <Radio.Group className="profile-api-key-purpose-group">
              {PURPOSE_OPTIONS.map((option) => (
                <Radio key={option.value} value={option.value}>
                  <span className="profile-api-key-purpose-option">
                    <strong>{option.label}</strong>
                  </span>
                </Radio>
              ))}
            </Radio.Group>
          </Form.Item>
        </Form>
      </Modal>
    </section>
  );
}
