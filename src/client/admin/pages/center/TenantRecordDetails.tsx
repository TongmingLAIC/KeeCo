import { useState } from 'react';
import { Link, useLocation } from 'react-router-dom';
import {
  Alert,
  App,
  Button,
  Checkbox,
  Drawer,
  Form,
  Input,
  InputNumber,
  Modal,
  QueryState,
  Tag,
  Tooltip,
  Typography
} from '@keeco/components/basic';
import { ComparisonSummary } from '@keeco/components/advanced';
import { DetailSection, DetailSummary, FieldGrid } from '@keeco/components/advanced/DetailLayout';
import { useCan } from '@keeco/shared/auth';
import { ArrowUpRight, Building2 } from 'lucide-react';
import type { TenantDTO, TenantQuota, UpdateTenantQuotaRequest } from '@keeco/shared/api';
import { formatCostByCurrency, formatFullDateTime, formatTokens } from '@keeco/shared/domain';
import { interfaceLocale } from '@keeco/shared/interfaceLocale';
import {
  useCenterAudit,
  useCenterTenantQuota,
  useTenantsTable,
  useUpdateCenterTenantQuota,
  useUpdateTenant
} from '@keeco/shared/hooks';
import { buildAuditActivitySummary } from '../shared/auditDisplay';
import { rebaseAdminHref, tenantRoute } from '../../routing';
import { TenantDraftGuard } from './TenantDraftGuard';

const { Text } = Typography;

interface TenantEditForm {
  name: string;
}

interface TenantQuotaForm {
  billingCycleDay: number;
  monthlyTokenLimit: number;
  monthlyCostLimitYuan: number;
  reason: string;
  acknowledged: boolean;
}

export function TenantRecordDetails({
  id,
  onClose,
  onFreeze
}: {
  id: string;
  onClose: () => void;
  onFreeze?: (tenant: TenantDTO) => void;
}) {
  const { pathname } = useLocation();
  const canViewAudit = useCan('platform.audit.view');
  const [action, setAction] = useState<TenantRecordAction | null>(null);
  const detail = useTenantsTable({ page: 1, pageSize: 1, id });
  const tenant = detail.data?.data.find((row) => row.id === id);
  const ready = Boolean(tenant && !detail.error);
  const consoleHref = rebaseAdminHref(
    tenantRoute(id),
    pathname.startsWith('/platform') ? '/console' : '/tenant'
  );
  const audit = useCenterAudit(
    { enabled: ready && canViewAudit },
    { tenantId: tenant?.id, limit: 3 }
  );
  const quota = useCenterTenantQuota(tenant?.id, { enabled: ready });
  const currentQuota = quota.data?.tenantId === tenant?.id ? quota.data : undefined;
  const auditHref = (query: string) => rebaseAdminHref(`/center/audit?${query}`, pathname);
  return (
    <>
      <Drawer
        overlaySize="standard"
        title="企业详情"
        open
        onClose={onClose}
        footer={
          tenant &&
          !detail.error && (
            <div className="tenant-drawer-footer">
              <Button variant="outlined" onClick={() => setAction({ kind: 'edit', tenant })}>
                修改名称
              </Button>
              <Button variant="outlined" onClick={() => setAction({ kind: 'quota', tenant })}>
                调整配额
              </Button>
              {onFreeze && tenant.status === 'active' && (
                <Button variant="outlined" danger onClick={() => onFreeze(tenant)}>
                  冻结企业
                </Button>
              )}
              <Tooltip
                title={tenant.status === 'suspended' ? '企业已冻结，无法进入控制台' : undefined}
              >
                <span>
                  <Button
                    type="primary"
                    icon={<ArrowUpRight size={16} aria-hidden />}
                    iconPlacement="end"
                    disabled={tenant.status === 'suspended'}
                    href={consoleHref}
                    target="_blank"
                    rel="noopener noreferrer"
                  >
                    进入控制台
                  </Button>
                </span>
              </Tooltip>
            </div>
          )
        }
      >
        <QueryState
          isLoading={detail.isLoading}
          isEmpty={(record) => !record}
          data={tenant}
          error={detail.error}
          onRetry={() => void detail.refetch()}
          emptyDescription="企业不存在或已不可见"
        >
          {(tenant) => (
            <>
              <DetailSummary
                icon={tenant.name.trim().slice(0, 1) || <Building2 size={18} />}
                title={tenant.name}
                meta={
                  <Tag variant="filled" color={tenant.status === 'active' ? 'success' : 'default'}>
                    {tenant.status === 'active' ? '正常' : '已冻结'}
                  </Tag>
                }
                subtitle={`创建于 ${formatFullDateTime(tenant.createdAt)}`}
              />
              <DetailSection
                title="资源与用量"
                description={tenant.summary ? undefined : '统计暂时无法读取，以「—」显示。'}
              >
                <FieldGrid
                  items={[
                    { key: 'members', label: '活跃成员', value: tenant.summary?.activeMembers },
                    {
                      key: 'running',
                      label: '运行实例',
                      value: tenant.summary?.runningInstances
                    },
                    {
                      key: 'queued',
                      label: '排队实例',
                      value: tenant.summary?.queuedInstances
                    },
                    {
                      key: 'tokens',
                      label: '本月 Token',
                      value: tenant.summary
                        ? tenant.summary.monthlyTokens === null
                          ? 'Token 计量不完整'
                          : formatTokens(tenant.summary.monthlyTokens, 'en')
                        : undefined
                    },
                    {
                      key: 'cost',
                      label: '本月费用',
                      value: tenant.summary
                        ? tenant.summary.monthlyCostCents === null
                          ? '费用未完整计价'
                          : formatCostByCurrency(undefined, tenant.summary.monthlyCostCents)
                        : undefined
                    }
                  ]}
                />
              </DetailSection>
              <DetailSection
                title="用量配额"
                description="超出以下上限后，企业的模型调用会被限制。"
              >
                {quota.error ? (
                  <SectionRetry text="配额暂时无法读取。" onRetry={() => void quota.refetch()} />
                ) : (
                  <FieldGrid
                    items={[
                      {
                        key: 'tokens',
                        label: '每月 Token 上限',
                        value: currentQuota && formatCount(Number(currentQuota.monthlyTokenLimit))
                      },
                      {
                        key: 'cost',
                        label: '每月费用上限',
                        value:
                          currentQuota &&
                          formatCostByCurrency(
                            undefined,
                            Number(currentQuota.monthlyCostLimitCents)
                          )
                      },
                      {
                        key: 'cycle',
                        label: '计费周期起始日',
                        value: currentQuota && `每月 ${currentQuota.billingCycleDay} 日`
                      }
                    ]}
                  />
                )}
              </DetailSection>
              <DetailSection
                title="最近活动"
                extra={
                  canViewAudit && (
                    <Link to={auditHref(`auditTenantId=${encodeURIComponent(tenant.id)}`)}>
                      查看全部审计
                    </Link>
                  )
                }
              >
                {!canViewAudit ? (
                  <Text type="secondary">无权查看审计记录</Text>
                ) : audit.error ? (
                  <SectionRetry
                    text="审计记录暂时无法读取。"
                    onRetry={() => void audit.refetch()}
                  />
                ) : !audit.data ? (
                  <Text type="secondary">正在读取…</Text>
                ) : audit.data.length === 0 ? (
                  <Text type="secondary">暂无审计记录</Text>
                ) : (
                  <ul className="tenant-drawer-audit-list">
                    {audit.data.map((entry) => {
                      const activity = buildAuditActivitySummary(entry);
                      return (
                        <li key={entry.id}>
                          <Link
                            to={auditHref(`auditId=${encodeURIComponent(entry.id)}`)}
                            title="在平台审计中查看这条记录"
                          >
                            <strong>{activity.title}</strong>
                            <span>
                              {entry.actorEmail || '操作者未记录邮箱'} · {activity.time}
                            </span>
                          </Link>
                        </li>
                      );
                    })}
                  </ul>
                )}
              </DetailSection>
              <DetailSection title="标识与时间">
                <FieldGrid
                  items={[
                    { key: 'id', label: '企业 ID', value: tenant.id, copy: true, wide: true },
                    {
                      key: 'created',
                      label: '创建时间',
                      value: formatFullDateTime(tenant.createdAt)
                    },
                    {
                      key: 'updated',
                      label: '更新时间',
                      value: formatFullDateTime(tenant.updatedAt)
                    }
                  ]}
                />
              </DetailSection>
            </>
          )}
        </QueryState>
      </Drawer>
      {action && tenant && !detail.error && (
        <TenantActionDialog action={action} onClose={() => setAction(null)} />
      )}
    </>
  );
}

export type TenantRecordAction = { kind: 'edit' | 'quota'; tenant: TenantDTO };
export function TenantActionDialog({
  action,
  onClose
}: {
  action: TenantRecordAction;
  onClose: () => void;
}) {
  const { message } = App.useApp();
  const editTenant = action.kind === 'edit' ? action.tenant : null;
  const quotaTenant = action.kind === 'quota' ? action.tenant : null;
  const [quotaError, setQuotaError] = useState('');
  const [dirty, setDirty] = useState(false);
  const [closingDraft, setClosingDraft] = useState(false);
  function requestClose() {
    if (dirty) setClosingDraft(true);
    else onClose();
  }
  const [editForm] = Form.useForm<TenantEditForm>();
  const [quotaForm] = Form.useForm<TenantQuotaForm>();
  const updateTenant = useUpdateTenant();
  const quotaQuery = useCenterTenantQuota(quotaTenant?.id, { enabled: Boolean(quotaTenant) });
  const updateQuota = useUpdateCenterTenantQuota();
  const currentQuota =
    quotaTenant && quotaQuery.data?.tenantId === quotaTenant.id ? quotaQuery.data : undefined;
  const submitEdit = async (values: TenantEditForm) => {
    if (!editTenant || updateTenant.isPending) return;
    try {
      await updateTenant.mutateAsync({
        id: editTenant.id,
        body: { name: values.name.trim() }
      });
      message.success('企业名称已更新');
      onClose();
    } catch (err) {
      message.error((err as Error).message || '更新失败');
    }
  };

  const submitQuota = async (values: TenantQuotaForm) => {
    if (!quotaTenant || !currentQuota || updateQuota.isPending) return;
    // Member and instance caps are stored but not enforced, so they are not sent.
    const body: UpdateTenantQuotaRequest = {
      billingCycleDay: values.billingCycleDay,
      monthlyTokenLimit: values.monthlyTokenLimit,
      monthlyCostLimitCents: Math.round(values.monthlyCostLimitYuan * 100),
      reason: values.reason.trim(),
      acknowledged: values.acknowledged
    };
    try {
      await updateQuota.mutateAsync({ id: quotaTenant.id, body });
      message.success('企业配额已更新');
      onClose();
    } catch (err) {
      setQuotaError((err as Error).message || '配额更新失败，请重试');
    }
  };

  return (
    <>
      <Modal
        title="修改企业名称"
        open={Boolean(editTenant)}
        destroyOnHidden
        overlaySize="standard"
        onCancel={() => {
          if (!updateTenant.isPending) requestClose();
        }}
        onOk={() => editForm.submit()}
        confirmLoading={updateTenant.isPending}
        okText={updateTenant.isPending ? '保存中…' : '保存'}
        cancelText="取消"
      >
        <Form
          key={editTenant?.id}
          form={editForm}
          layout="vertical"
          clearOnDestroy
          initialValues={{ name: editTenant?.name }}
          onValuesChange={(_, values) => setDirty(values.name !== editTenant?.name)}
          onFinish={submitEdit}
        >
          <Form.Item
            label="企业名称"
            name="name"
            rules={[{ required: true, whitespace: true, message: '请输入企业名称' }]}
          >
            <Input autoFocus maxLength={80} showCount placeholder="输入企业名称" />
          </Form.Item>
        </Form>
      </Modal>

      <Modal
        title={`调整配额${quotaTenant ? ` · ${quotaTenant.name}` : ''}`}
        open={Boolean(quotaTenant)}
        destroyOnHidden
        overlaySize="wide"
        className="admin-form-modal"
        onCancel={() => {
          if (!updateQuota.isPending) requestClose();
        }}
        onOk={() => quotaForm.submit()}
        confirmLoading={updateQuota.isPending}
        okButtonProps={{ disabled: !currentQuota || Boolean(quotaQuery.error) }}
        okText={updateQuota.isPending ? '保存中…' : '保存配额'}
        cancelText="取消"
      >
        <QueryState
          isLoading={quotaQuery.isLoading}
          error={quotaQuery.error}
          data={currentQuota}
          isEmpty={(data) => !data}
          onRetry={() => quotaQuery.refetch()}
          emptyDescription="暂无企业配额"
        >
          {(quota) => (
            <Form
              key={quota.tenantId}
              form={quotaForm}
              layout="vertical"
              clearOnDestroy
              initialValues={quotaToForm(quota)}
              onValuesChange={(_, values: TenantQuotaForm) => {
                const saved = quotaToForm(quota);
                setDirty(
                  (Object.keys(saved) as (keyof TenantQuotaForm)[]).some(
                    (field) => saved[field] !== values[field]
                  )
                );
              }}
              onFinish={submitQuota}
            >
              <div className="tenant-quota-layout">
                <div className="tenant-quota-fields">
                  <Form.Item
                    label="计费周期起始日"
                    name="billingCycleDay"
                    rules={[
                      { required: true, message: '请输入计费周期起始日' },
                      { type: 'number', min: 1, max: 31, message: '起始日需为 1–31 日' }
                    ]}
                  >
                    <InputNumber
                      autoFocus
                      min={1}
                      max={31}
                      precision={0}
                      prefix="每月"
                      suffix="日"
                      className="tenant-quota-number"
                    />
                  </Form.Item>
                  <Form.Item
                    label="每月 Token 上限"
                    name="monthlyTokenLimit"
                    rules={[{ required: true, message: '请输入每月 Token 上限' }]}
                  >
                    <InputNumber min={0} precision={0} className="tenant-quota-number" />
                  </Form.Item>
                  <Form.Item
                    label="每月费用上限（元）"
                    name="monthlyCostLimitYuan"
                    rules={[{ required: true, message: '请输入费用上限' }]}
                  >
                    <InputNumber min={0} precision={2} className="tenant-quota-number" />
                  </Form.Item>
                  <p>起始日为 1–31 日；当月没有该日期时，按月末计算。</p>
                </div>
                <Form.Item noStyle shouldUpdate>
                  {({ getFieldsValue }) => (
                    <QuotaDeltaPreview current={quota} next={getFieldsValue()} />
                  )}
                </Form.Item>
              </div>
              <DetailSection
                title="未生效的上限"
                description="以下数值已保存，但当前版本不会据此限制成员或实例，因此不在此调整。"
              >
                <FieldGrid
                  items={[
                    { key: 'users', label: '成员上限', value: formatCount(quota.maxUsers) },
                    {
                      key: 'instances',
                      label: '实例上限',
                      value: formatCount(quota.maxInstances)
                    },
                    {
                      key: 'running',
                      label: '运行实例上限',
                      value: formatCount(quota.maxRunningInstances)
                    }
                  ]}
                />
              </DetailSection>
              <Form.Item
                label="变更原因"
                name="reason"
                rules={[{ required: true, whitespace: true, message: '请输入变更原因' }]}
              >
                <Input.TextArea
                  rows={3}
                  maxLength={1000}
                  placeholder="扩充研发团队，提高本月资源预算。"
                />
              </Form.Item>
              <Form.Item
                name="acknowledged"
                valuePropName="checked"
                rules={[
                  {
                    validator: (_, value) =>
                      value
                        ? Promise.resolve()
                        : Promise.reject(new Error('请确认配额调整影响范围'))
                  }
                ]}
              >
                <Checkbox>我已确认配额变化对企业模型用量与费用预算的影响。</Checkbox>
              </Form.Item>
              {quotaError && (
                <Alert type="error" showIcon title="配额保存失败" description={quotaError} />
              )}
            </Form>
          )}
        </QueryState>
      </Modal>
      {dirty && (
        <TenantDraftGuard
          closing={closingDraft}
          saving={updateTenant.isPending || updateQuota.isPending}
          onStay={() => setClosingDraft(false)}
          onDiscard={onClose}
        />
      )}
    </>
  );
}
function QuotaDeltaPreview({
  current,
  next
}: {
  current?: TenantQuota;
  next?: Partial<TenantQuotaForm>;
}) {
  if (!current) return null;
  const rows = [
    {
      key: 'billingCycleDay',
      label: '计费起始日',
      current: current.billingCycleDay,
      next: next?.billingCycleDay,
      format: (value: number) => `每月 ${value} 日`
    },
    {
      key: 'monthlyTokenLimit',
      label: '每月 Token',
      current: Number(current.monthlyTokenLimit),
      next: next?.monthlyTokenLimit,
      format: (value: number) => value.toLocaleString(interfaceLocale())
    },
    {
      key: 'monthlyCostLimitCents',
      label: '每月费用',
      current: Number(current.monthlyCostLimitCents),
      next:
        typeof next?.monthlyCostLimitYuan === 'number'
          ? Math.round(next.monthlyCostLimitYuan * 100)
          : undefined,
      format: (value: number) => formatCostByCurrency(undefined, value)
    }
  ];

  return (
    <ComparisonSummary
      label="配额变更对比"
      headings={['配额项', '当前', '调整后', '差值']}
      rows={rows.map((row) => {
        const nextValue = typeof row.next === 'number' ? row.next : row.current;
        return {
          key: row.key,
          label: row.label,
          current: row.format(row.current),
          next: row.format(nextValue),
          change:
            nextValue === row.current
              ? '不变'
              : row.key === 'billingCycleDay'
                ? '已调整'
                : (nextValue > row.current ? '+' : '−') +
                  row.format(Math.abs(nextValue - row.current))
        };
      })}
    />
  );
}

function formatCount(value: number) {
  return value.toLocaleString(interfaceLocale());
}

function quotaToForm(quota: TenantQuota): TenantQuotaForm {
  return {
    billingCycleDay: quota.billingCycleDay,
    monthlyTokenLimit: Number(quota.monthlyTokenLimit),
    monthlyCostLimitYuan: Number(quota.monthlyCostLimitCents) / 100,
    reason: '',
    acknowledged: false
  };
}

function SectionRetry({ text, onRetry }: { text: string; onRetry: () => void }) {
  return (
    <Text type="secondary">
      {text}
      <Button type="link" size="small" onClick={onRetry}>
        重试
      </Button>
    </Text>
  );
}
