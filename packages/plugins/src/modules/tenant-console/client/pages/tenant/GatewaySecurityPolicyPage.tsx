import { useManagementDraft, useManagementTabDraft } from '@keeco/shared/auth/managementDrafts';
import { useContext, useEffect, useRef, useState } from 'react';
import { BrickWall, RefreshCw, ShieldCheck } from 'lucide-react';
import { ManagementToolbarContext } from '@keeco/shared/auth/ManagementScopeContext';
import { RecordOverlayTitle } from './RecordOverlayTitle';
import { EnterpriseDetailHeader } from './EnterpriseDetailHeader';
import {
  App,
  Button,
  Drawer,
  Form,
  Grid,
  IconButton,
  Input,
  InputNumber,
  QueryState,
  Select,
  Switch,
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
import './ModelEditorActions.css';
import { ModelSettingsTable } from './ModelSettingsTable';
import { ModelInfoPanel } from './ModelInfoPanel';

type Fields = Omit<GatewaySecurityPolicyView, 'tenantId'>;
type RuleField = 'dlpRules' | 'wafRules';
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
  if (onDisabled)
    return (
      <Select
        className="gateway-setting-limit"
        id={id}
        value={value ? 'on' : 'off'}
        disabled={disabled}
        onChange={(next) => onChange?.(next === 'on')}
        options={[
          { value: 'on', label: yes, disabled: true },
          { value: 'off', label: no }
        ]}
      />
    );
  return (
    <span className="gateway-policy-toggle">
      <Switch id={id} checked={Boolean(value)} onChange={onChange} disabled={disabled} />
      {value ? (yes ?? '启用') : (no ?? '停用')}
    </span>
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
                className="gateway-rule-field"
                label="规则名称"
                name={[index, 'name']}
                rules={[{ required: true, whitespace: true }]}
              >
                <Input maxLength={200} />
              </Form.Item>
              <Form.Item
                className="gateway-rule-field"
                label="匹配方式"
                name={[index, 'kind']}
                rules={[{ required: true }]}
              >
                <Select
                  options={[
                    { value: 'contains', label: '包含' },
                    { value: 'exact', label: '完全匹配' }
                  ]}
                />
              </Form.Item>
              <Form.Item
                className="gateway-rule-field"
                label="匹配内容"
                name={[index, 'pattern']}
                rules={[{ required: true }]}
              >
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
  const { message, modal } = App.useApp();
  const tenant = useContext(ManagementToolbarContext);
  const [form] = Form.useForm<Fields>();
  const tabDraft = useManagementTabDraft<{
    baseline: GatewaySecurityPolicyView;
    changes: UpdateGatewaySecurityPolicyRequest;
  }>();
  const [changes, setChanges] = useState<UpdateGatewaySecurityPolicyRequest>(
    () => tabDraft.read()?.changes ?? {}
  );
  const [editing, setEditing] = useState<keyof Fields | null>(() =>
    tabDraft.read() ? 'systemPrompt' : null
  );
  useEffect(() => {
    if (editing) form.scrollToField(editing, { focus: true, block: 'nearest' });
  }, [editing, form]);
  const [error, setError] = useState('');
  const [ruleTarget, setRuleTarget] = useState<'dlpEnabled' | 'wafEnabled' | null>(null);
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
      setRuleTarget(null);
      setEditing(null);
      message.success('网关安全策略已保存');
    } catch (cause) {
      if (cause && typeof cause === 'object' && 'errorFields' in cause) {
        const invalid = form
          .getFieldsError()
          .find(
            (field) =>
              field.errors.length && ['dlpRules', 'wafRules'].includes(String(field.name[0]))
          );
        if (invalid) setRuleTarget(invalid.name[0] === 'wafRules' ? 'wafEnabled' : 'dlpEnabled');
        return;
      }
      setError(cause instanceof Error ? cause.message : '保存失败，请重试');
    }
  };
  const screens = Grid.useBreakpoint();
  const fieldLayout = screens.lg
    ? {
        layout: 'horizontal' as const,
        labelAlign: 'left' as const,
        labelCol: { span: 6 },
        wrapperCol: { span: 18 },
        colon: false
      }
    : {};
  const current = { ...baseline, ...changes };
  const describeStatus = (enabled: boolean) => ({ enabled, status: enabled ? '启用' : '停用' });
  const backToList = () => {
    if (update.isPending) return;
    if (!dirty) return setEditing(null);
    modal.confirm({
      title: '放弃未保存的策略修改？',
      okText: '放弃修改',
      cancelText: '继续编辑',
      onOk: () => {
        discard();
        setEditing(null);
      }
    });
  };
  const saveButton = (
    <Button type="primary" disabled={!dirty} loading={update.isPending} onClick={() => void save()}>
      保存策略
    </Button>
  );
  return (
    <ProPageContainer surface="admin">
      <div className="gateway-security-page">
        {!editing && (
          <PageHeader
            title="网关安全"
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
                <IconButton
                  label="刷新"
                  icon={<RefreshCw size={16} />}
                  loading={refreshing}
                  disabled={update.isPending}
                  onClick={refresh}
                />
              )
            }
            primaryAction={saveButton}
          />
        )}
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
        {!editing && (
          <ModelSettingsTable
            title="网关安全策略"
            icon={ShieldCheck}
            rows={[
              {
                name: '系统提示词',
                featured: true,
                description: '请求前加入企业提示词',
                enabled: !!current.systemPrompt,
                status: current.systemPrompt ? '已配置' : '未配置',
                action: '编辑',
                onClick: () => setEditing('systemPrompt')
              },
              {
                name: '允许工具调用',
                description: '允许请求包含工具',
                ...describeStatus(current.allowTools),
                action: '设置',
                control: (
                  <Switch
                    aria-label="允许工具调用"
                    checked={current.allowTools}
                    disabled={update.isPending}
                    onChange={(allowTools) => {
                      form.setFieldValue('allowTools', allowTools);
                      changed({ ...current, allowTools });
                    }}
                  />
                ),
                onClick: () => setEditing('allowTools')
              },
              {
                name: '最大请求体',
                description: current.maxBodyBytes
                  ? `上限 ${current.maxBodyBytes % 1048576 === 0 ? current.maxBodyBytes / 1048576 + ' MiB' : current.maxBodyBytes.toLocaleString() + ' 字节'}`
                  : '平台默认上限 128 MiB',
                enabled: !!current.maxBodyBytes,
                status: current.maxBodyBytes ? '已设置' : '默认',
                action: '编辑',
                onClick: () => setEditing('maxBodyBytes')
              },
              {
                name: 'DLP 扫描',
                description: '检查敏感内容',
                ...describeStatus(current.dlpEnabled),
                action: '编辑规则',
                onClick: () => setRuleTarget('dlpEnabled')
              },
              {
                name: 'WAF 语义拦截',
                description: '按语义规则检查请求',
                ...describeStatus(current.wafEnabled),
                action: '编辑规则',
                onClick: () => setRuleTarget('wafEnabled')
              },
              {
                name: '客户端证书',
                description: '要求客户端使用双向认证',
                status: current.clientMtlsRequired ? '拒绝调用' : '不要求',
                action: current.clientMtlsRequired ? '修改' : '查看',
                control: !current.clientMtlsRequired ? (
                  <Switch aria-label="客户端证书" disabled checked={false} title="当前部署不支持" />
                ) : undefined,
                onClick: () => setEditing('clientMtlsRequired')
              }
            ]}
          />
        )}
        <div hidden={!editing}>
          <div className="enterprise-detail-grid">
            <Form
              form={form}
              requiredMark={false}
              layout="vertical"
              initialValues={{ ...baseline, ...changes }}
              disabled={update.isPending}
              onValuesChange={(_, all: Fields) => changed(all)}
              className="gateway-security-form"
            >
              <PagePanel className="gateway-request-editor">
                <EnterpriseDetailHeader
                  icon={BrickWall}
                  title="请求检查"
                  description={[tenant?.name, '模型网关'].filter(Boolean).join(' · ')}
                  meta={
                    dirty && (
                      <Tag color="processing" bordered={false}>
                        未保存
                      </Tag>
                    )
                  }
                />
                <Form.Item
                  {...fieldLayout}
                  className="gateway-setting-row"
                  label="系统提示词"
                  name="systemPrompt"
                >
                  <Input.TextArea rows={4} maxLength={65536} />
                </Form.Item>
                <Form.Item
                  {...fieldLayout}
                  className="gateway-setting-row"
                  label="允许工具调用"
                  name="allowTools"
                >
                  <Toggle yes="允许" no="禁止" />
                </Form.Item>
                <Form.Item
                  {...fieldLayout}
                  className="gateway-setting-row"
                  label="最大请求体（字节）"
                  name="maxBodyBytes"
                  rules={[{ required: true, type: 'integer', min: 0, max: 134217728 }]}
                  extra="0 使用平台默认上限 128 MiB（134,217,728 字节）。模型上下文仍受 Token 上限约束。"
                >
                  <InputNumber
                    className="keeco-policy-number"
                    min={0}
                    max={134217728}
                    precision={0}
                  />
                </Form.Item>
                <div className="gateway-checks-entry">
                  <span>内容检查</span>
                  <div>
                    <span>DLP 扫描 · {dlp ? '开启' : '关闭'}</span>
                    <span>WAF 语义拦截 · {waf ? '开启' : '关闭'}</span>
                  </div>
                  <Button onClick={() => setRuleTarget('dlpEnabled')}>编辑规则</Button>
                </div>
                <div className="gateway-certificate">
                  {baseline.clientMtlsRequired && (
                    <StatusNotice tone="warning" role="alert">
                      此部署的网关无法校验客户端证书。当前要求 mTLS
                      会拒绝所有模型调用，请改为「不要求」并保存。
                    </StatusNotice>
                  )}
                  <Form.Item
                    {...fieldLayout}
                    className="gateway-setting-row"
                    label="客户端证书"
                    name="clientMtlsRequired"
                  >
                    <Toggle
                      yes="要求"
                      no="不要求"
                      disabled={!baseline.clientMtlsRequired}
                      onDisabled
                    />
                  </Form.Item>
                  <StatusNotice tone="info">
                    系统提示词会加在每个推理请求之前。当前部署不支持启用客户端证书校验。
                  </StatusNotice>
                </div>
                <footer className="enterprise-detail-actions">
                  <Button onClick={backToList} disabled={update.isPending}>
                    返回网关安全
                  </Button>
                  {dirty && (
                    <Button disabled={update.isPending} onClick={discard}>
                      放弃修改
                    </Button>
                  )}
                  {saveButton}
                </footer>
              </PagePanel>
              <Drawer
                open={!!ruleTarget}
                afterOpenChange={(open) => {
                  if (open && ruleTarget)
                    form.scrollToField(ruleTarget, { focus: true, block: 'nearest' });
                }}
                overlaySize="standard"
                title={<RecordOverlayTitle icon={BrickWall}>内容检查</RecordOverlayTitle>}
                forceRender
                onClose={() => setRuleTarget(null)}
                footer={
                  <div className="gateway-rules-footer">
                    <Button disabled={update.isPending} onClick={() => setRuleTarget(null)}>
                      返回策略
                    </Button>
                    {saveButton}
                  </div>
                }
              >
                <div className="gateway-security-form gateway-security-rules">
                  {error && (
                    <StatusNotice tone="error" role="alert">
                      保存失败：{error}
                    </StatusNotice>
                  )}
                  <span className="gateway-rule-scope">模型网关 · 请求内容</span>
                  <Form.Item
                    {...fieldLayout}
                    className="gateway-setting-row"
                    label="DLP 扫描"
                    name="dlpEnabled"
                  >
                    <Toggle />
                  </Form.Item>
                  {dlp && <RuleFields name="dlpRules" label="DLP" />}
                  <Form.Item
                    {...fieldLayout}
                    className="gateway-setting-row"
                    label="WAF 语义拦截"
                    name="wafEnabled"
                  >
                    <Toggle />
                  </Form.Item>
                  {waf && <RuleFields name="wafRules" label="WAF" />}
                  <StatusNotice tone="info">
                    保存策略后，规则将用于检查经网关发出的请求。
                  </StatusNotice>
                </div>
              </Drawer>
            </Form>
            <ModelInfoPanel
              items={[
                { label: '生效范围', value: '企业推理请求' },
                { label: '默认上限', value: '128 MiB' },
                { label: '客户端证书', value: '当前部署不支持' }
              ]}
            />
          </div>
        </div>
      </div>
    </ProPageContainer>
  );
}
