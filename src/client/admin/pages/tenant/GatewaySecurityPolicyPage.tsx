import { useManagementDraft, useManagementTabDraft } from '@keeco/shared/auth/managementDrafts';
import { useEffect, useRef, useState } from 'react';
import {
  App,
  Button,
  Form,
  FormActions,
  Grid,
  Input,
  InputNumber,
  QueryState,
  Select,
  Tag
} from '@keeco/components/basic';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { PageHeader, PagePanel } from '@keeco/components/advanced/PageSkeletons';
import { ProPageContainer } from '@keeco/components/advanced';
import { useGatewaySecurityPolicy, useUpdateGatewaySecurityPolicy } from '@keeco/shared/hooks';
import type {
  GatewaySecurityPolicyView,
  UpdateGatewaySecurityPolicyRequest
} from '@keeco/shared/api';
import './GovernanceForms.css';
import './GatewaySecurityPolicyPage.css';

type Fields = Omit<GatewaySecurityPolicyView, 'tenantId'>;
type RuleField = 'dlpRules' | 'wafRules';
const enabledOptions = [
  { value: 'on', label: '启用' },
  { value: 'off', label: '停用' }
];
function Toggle({
  value,
  onChange,
  yes,
  no,
  id,
  disabled,
  onDisabled
}: {
  value?: boolean;
  onChange?: (next: boolean) => void;
  yes?: string;
  no?: string;
  id?: string;
  disabled?: boolean;
  /** Keeps the option visible but unselectable. */
  onDisabled?: boolean;
}) {
  const options = (
    yes && no
      ? [
          { value: 'on', label: yes },
          { value: 'off', label: no }
        ]
      : enabledOptions
  ).map((option) => (option.value === 'on' && onDisabled ? { ...option, disabled: true } : option));
  return (
    <Select
      id={id}
      value={value ? 'on' : 'off'}
      disabled={disabled}
      onChange={(next) => onChange?.(next === 'on')}
      options={options}
    />
  );
}

function RuleFields({ name, label }: { name: RuleField; label: string }) {
  return (
    <Form.List
      name={name}
      rules={[
        {
          validator: async (_, rules: unknown[]) => {
            if (!rules?.length) throw new Error('启用前请至少添加一条规则');
          }
        }
      ]}
    >
      {(fields, { add, remove }, { errors }) => (
        <div className="keeco-policy-rules">
          {fields.map(({ key, name: index }) => (
            <fieldset key={key}>
              <legend>
                {label}规则 {index + 1}
              </legend>
              <Form.Item
                label="规则名称"
                name={[index, 'name']}
                rules={[{ required: true, whitespace: true }]}
              >
                <Input maxLength={200} />
              </Form.Item>
              <Form.Item label="匹配方式" name={[index, 'kind']} rules={[{ required: true }]}>
                <Select
                  options={[
                    { value: 'contains', label: '包含' },
                    { value: 'exact', label: '完全匹配' }
                  ]}
                />
              </Form.Item>
              <Form.Item label="匹配内容" name={[index, 'pattern']} rules={[{ required: true }]}>
                <Input maxLength={1000} />
              </Form.Item>
              <Button type="text" danger onClick={() => remove(index)}>
                移除规则
              </Button>
            </fieldset>
          ))}
          <Button onClick={() => add({ name: '', kind: 'contains', pattern: '' })}>
            添加{label}规则
          </Button>
          <Form.ErrorList errors={errors} />
        </div>
      )}
    </Form.List>
  );
}

export default function GatewaySecurityPolicyPage() {
  const query = useGatewaySecurityPolicy();
  const denied = query.error?.status === 401 || query.error?.status === 403;
  return (
    <QueryState
      isLoading={query.isLoading}
      error={!query.data || denied ? query.error : null}
      data={denied ? undefined : query.data}
      isEmpty={(value) => !value}
      onRetry={() => query.refetch()}
      emptyDescription="暂无安全策略数据"
      errorMessage="无法加载网关安全策略"
    >
      {(policy) => (
        <PolicyEditor
          key={policy.tenantId}
          policy={policy}
          refreshing={query.isFetching}
          readError={!!query.error}
          refresh={() => void query.refetch()}
        />
      )}
    </QueryState>
  );
}

function PolicyEditor({
  policy,
  refreshing,
  readError,
  refresh
}: {
  policy: GatewaySecurityPolicyView;
  refreshing: boolean;
  readError: boolean;
  refresh: () => void;
}) {
  const { message } = App.useApp();
  const [form] = Form.useForm<Fields>();
  const tabDraft = useManagementTabDraft<{
    baseline: GatewaySecurityPolicyView;
    changes: UpdateGatewaySecurityPolicyRequest;
  }>();
  const [changes, setChanges] = useState<UpdateGatewaySecurityPolicyRequest>(
    () => tabDraft.read()?.changes ?? {}
  );
  const [error, setError] = useState('');
  const [baseline, setBaseline] = useState(() => tabDraft.read()?.baseline ?? policy);
  const update = useUpdateGatewaySecurityPolicy();
  const dirty = Object.keys(changes).length > 0;
  useManagementDraft(dirty && update.isPending, update.isPending);
  const dlp = Form.useWatch('dlpEnabled', form);
  const waf = Form.useWatch('wafEnabled', form);
  const previousResult = useRef(policy);
  useEffect(() => {
    if (dirty || previousResult.current === policy) return;
    previousResult.current = policy;
    form.setFieldsValue(policy);
    setBaseline(policy);
  }, [dirty, form, policy]);
  const changed = (values: Fields) => {
    const patch: UpdateGatewaySecurityPolicyRequest = {};
    for (const field of Object.keys(values) as (keyof Fields)[]) {
      if (JSON.stringify(values[field]) !== JSON.stringify(baseline[field]))
        Object.assign(patch, { [field]: values[field] });
    }
    tabDraft.write(Object.keys(patch).length ? { baseline, changes: patch } : undefined);
    setChanges(patch);
    setError('');
  };
  const discard = () => {
    form.resetFields();
    form.setFieldsValue(baseline);
    tabDraft.write(undefined);
    setChanges({});
    setError('');
  };
  const save = async () => {
    if (!dirty || update.isPending) return;
    try {
      await form.validateFields();
      const result = await update.mutateAsync(changes);
      setBaseline(result);
      form.setFieldsValue(result);
      tabDraft.write(undefined);
      setChanges({});
      message.success('网关安全策略已保存');
    } catch (cause) {
      if (cause && typeof cause === 'object' && 'errorFields' in cause) return;
      setError(cause instanceof Error ? cause.message : '保存失败，请重试');
    }
  };
  const screens = Grid.useBreakpoint();
  const saveButton = (
    <Button type="primary" disabled={!dirty} loading={update.isPending} onClick={() => void save()}>
      保存策略
    </Button>
  );
  return (
    <ProPageContainer surface="admin">
      <div className="gateway-security-page">
        <PageHeader
          title="网关安全策略"
          description="为企业经模型网关的所有请求统一设置提示词注入、工具调用与内容检查。"
          meta={
            dirty ? (
              <Tag color="warning" bordered={false}>
                有未保存的修改
              </Tag>
            ) : undefined
          }
          actions={
            dirty ? (
              <Button disabled={update.isPending} onClick={discard}>
                放弃修改
              </Button>
            ) : (
              <Button loading={refreshing} disabled={update.isPending} onClick={refresh}>
                刷新
              </Button>
            )
          }
          primaryAction={screens.md && saveButton}
        />
        {readError && (
          <StatusNotice
            tone="warning"
            role="alert"
            actions={
              <Button size="small" loading={refreshing} disabled={dirty} onClick={refresh}>
                重试
              </Button>
            }
          >
            刷新失败，当前显示上次读取的策略。
          </StatusNotice>
        )}
        {error && (
          <StatusNotice tone="error" role="alert">
            保存失败：{error}
          </StatusNotice>
        )}
        <Form
          form={form}
          requiredMark={false}
          layout="vertical"
          initialValues={{ ...baseline, ...changes }}
          disabled={update.isPending}
          onValuesChange={(_, all: Fields) => changed(all)}
          className="gateway-security-form"
        >
          <PagePanel
            title="请求规则"
            description="作用于每个推理请求的提示词、工具调用与请求体大小。"
          >
            <Form.Item label="系统提示词" name="systemPrompt" extra="将前置注入到推理请求。">
              <Input.TextArea rows={6} maxLength={65536} />
            </Form.Item>
            <Form.Item label="允许工具调用" name="allowTools">
              <Toggle yes="允许" no="禁止" />
            </Form.Item>
            <Form.Item
              label="最大请求体（字节）"
              name="maxBodyBytes"
              rules={[{ required: true, type: 'integer', min: 0, max: 134217728 }]}
              extra="0 使用平台默认上限 128 MiB（134,217,728 字节）。模型上下文仍受 Token 上限约束。"
            >
              <InputNumber className="keeco-policy-number" min={0} max={134217728} precision={0} />
            </Form.Item>
          </PagePanel>
          <PagePanel title="内容检查" description="按规则检查经网关的请求内容。">
            <Form.Item label="DLP 扫描" name="dlpEnabled">
              <Toggle />
            </Form.Item>
            {dlp && <RuleFields name="dlpRules" label="DLP" />}
            <Form.Item label="WAF 语义拦截" name="wafEnabled">
              <Toggle />
            </Form.Item>
            {waf && <RuleFields name="wafRules" label="WAF" />}
          </PagePanel>
          <PagePanel title="客户端证书">
            {baseline.clientMtlsRequired && (
              <StatusNotice tone="warning" role="alert" className="gateway-security-mtls-notice">
                当前要求客户端
                mTLS，但网关不校验客户端证书，所有经网关的模型调用都会被拒绝。请改为「不要求」并保存。
              </StatusNotice>
            )}
            <Form.Item
              label="要求客户端 mTLS"
              name="clientMtlsRequired"
              extra="此部署的网关不终止客户端证书 TLS，无法校验客户端证书，因此不能启用此项。"
            >
              <Toggle yes="要求" no="不要求" disabled={!baseline.clientMtlsRequired} onDisabled />
            </Form.Item>
          </PagePanel>
        </Form>
        {!screens.md && (
          <FormActions>
            {dirty && (
              <Button disabled={update.isPending} onClick={discard}>
                放弃修改
              </Button>
            )}
            {saveButton}
          </FormActions>
        )}
      </div>
    </ProPageContainer>
  );
}
