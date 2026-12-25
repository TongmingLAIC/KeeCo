import { tenantModalSlots, tenantRecordForm } from './TenantFormLayout';
import { type ComponentProps, useEffect, useState } from 'react';
import { Link, useLocation } from 'react-router-dom';
import {
  Alert,
  App,
  Button,
  Switch,
  StatusNotice,
  ContentState,
  LoadingLogo,
  LoadFailure,
  Drawer,
  Disclosure,
  Form,
  Input,
  InputNumber,
  Modal,
  QueryState,
  Tag,
  Typography
} from '@keeco/components/basic';
import { canRetainQueryData } from '@keeco/components/basic/QueryState';
import { PagePanel } from '@keeco/components/advanced/PageSkeletons';
import { DetailSummary, FieldGrid } from '@keeco/components/advanced/DetailLayout';
import { useCan } from '@keeco/shared/auth';
import { Building2, ChevronRight, CircleCheck, Gauge, LockKeyhole } from 'lucide-react';
import type { TenantDTO, TenantQuota, UpdateTenantQuotaRequest } from '@keeco/shared/api';
import { formatCost, formatFullDateTime, formatTokens } from '@keeco/shared/domain';
import { interfaceLocale } from '@keeco/shared/interfaceLocale';
import {
  useCenterAudit,
  useCenterTenantQuota,
  useTenantsTable,
  useUpdateCenterTenantQuota,
  useUpdateTenant
} from '@keeco/shared/hooks';
import { buildAuditActivitySummary } from '@keeco/plugins/libraries/console/client/pages/shared/auditDisplay';
import { rebaseAdminHref } from '@keeco/shared/menu/consoleRoutes';
import { TenantDraftGuard } from './TenantDraftGuard';
import './PlatformResources.css';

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
  consoleHref,
  state,
  onClose,
  onAction,
  onFreeze
}: {
  id: string;
  consoleHref: string | undefined;
  state?: 'created' | 'frozen';
  onClose: () => void;
  onAction?: (action: TenantRecordAction) => void;
  onFreeze?: (tenant: TenantDTO) => void;
}) {
  const { pathname } = useLocation();
  const canViewAudit = useCan('platform.audit.view');
  const detail = useTenantsTable({ page: 1, pageSize: 1, id });
  const tenant = canRetainQueryData(detail.error)
    ? detail.data?.data.find((row) => row.id === id)
    : undefined;
  const denied = detail.error?.status === 401 || detail.error?.status === 403;
  const restricted = denied || detail.error?.status === 404;
  const ready = Boolean(tenant && !detail.error);
  const frozen = Boolean(tenant && (state === 'frozen' || tenant.status === 'suspended'));
  const created = Boolean(tenant && state === 'created' && !frozen);
  const audit = useCenterAudit(
    { enabled: ready && canViewAudit },
    { tenantId: tenant?.id, limit: 3 }
  );
  const quota = useCenterTenantQuota(tenant?.id, { enabled: ready && !created && !frozen });
  const currentQuota =
    canRetainQueryData(quota.error) && quota.data?.tenantId === tenant?.id ? quota.data : undefined;
  const activities = canRetainQueryData(audit.error) ? audit.data : undefined;
  const auditHref = (query: string) => rebaseAdminHref(`/center/audit?${query}`, pathname);
  return (
    <Drawer
      overlaySize="standard"
      rootClassName="keeco-platform-drawer platform-record-overlay tenant-record-detail"
      title={
        <DetailSummary
          icon={<Building2 size={22} aria-hidden />}
          title={
            created ? '企业已创建' : tenant && state === 'frozen' ? '冻结后的企业详情' : '企业详情'
          }
          subtitle={tenant?.name}
          meta={
            tenant && (
              <Tag className="platform-record-status" variant="filled" color="processing">
                {frozen ? '已冻结' : '正常'}
              </Tag>
            )
          }
        />
      }
      open
      onClose={onClose}
      footer={
        <div className="platform-record-actions">
          {frozen ? (
            <>
              <Button variant="filled" color="primary" onClick={onClose}>
                取消
              </Button>
              <Button type="primary" onClick={onClose}>
                返回企业列表
              </Button>
            </>
          ) : (
            <>
              <Button variant="filled" color="primary" onClick={onClose}>
                {created ? '返回列表' : '关闭'}
              </Button>
              {detail.isPending && consoleHref && (
                <Button type="primary" disabled>
                  进入控制台
                </Button>
              )}
              {ready && consoleHref && (
                <Button type="primary" href={consoleHref} target="_blank" rel="noopener noreferrer">
                  进入控制台
                </Button>
              )}
            </>
          )}
        </div>
      }
    >
      <QueryState
        isLoading={detail.isPending}
        loadingLabel="正在读取企业详情"
        isEmpty={(record) => !record}
        data={tenant}
        error={restricted ? null : detail.error}
        onRetry={() => detail.refetch()}
        empty={
          <ContentState
            icon={<LockKeyhole size={32} aria-hidden />}
            title={denied ? '暂无查看详情的权限' : '企业不存在或已不可见'}
            actions={<Button onClick={onClose}>返回企业列表</Button>}
          />
        }
      >
        {(tenant) => {
          const { summary } = tenant;
          const latest = activities?.[0];
          const latestActivity = latest && buildAuditActivitySummary(latest);
          const arrow = <ChevronRight size={16} aria-hidden />;
          return (
            <>
              <p className="platform-record-subtitle">
                {created
                  ? '刚刚创建'
                  : state === 'frozen'
                    ? '刚刚更新'
                    : `创建于 ${formatCreationDate(tenant.createdAt)}`}
              </p>
              {!summary && (
                <StatusNotice tone="warning">统计暂时无法读取，以「—」显示。</StatusNotice>
              )}
              <FieldGrid
                columns={1}
                items={[
                  {
                    key: 'members',
                    label: '活跃成员',
                    value: summary && `${formatCount(summary.activeMembers)} 人`
                  },
                  {
                    key: 'running',
                    label: '运行实例',
                    value:
                      summary &&
                      (summary.queuedInstances == null || (created && !summary.queuedInstances)
                        ? `${formatCount(summary.runningInstances)} 个`
                        : `${formatCount(summary.runningInstances)} 个运行中 · ${formatCount(summary.queuedInstances)} 个排队`)
                  },
                  {
                    key: 'usage',
                    label: '本月用量',
                    value:
                      summary &&
                      [
                        summary.monthlyTokens === null
                          ? 'Token 计量不完整'
                          : formatTokens(summary.monthlyTokens) + ' Token',
                        summary.monthlyCostCents === null
                          ? '费用未完整计价'
                          : formatCost(summary.monthlyCostCents)
                      ].join(' · ')
                  },
                  !frozen &&
                    !created &&
                    onAction && {
                      key: 'quota',
                      label: '每月配额',
                      value: (
                        <Button
                          inline
                          type="link"
                          icon={arrow}
                          iconPlacement="end"
                          onClick={() => onAction({ kind: 'quota', tenant })}
                        >
                          调整配额
                        </Button>
                      )
                    },
                  !frozen &&
                    !created &&
                    onAction && {
                      key: 'edit',
                      label: '企业名称',
                      value: (
                        <Button
                          inline
                          type="link"
                          icon={arrow}
                          iconPlacement="end"
                          onClick={() => onAction({ kind: 'edit', tenant })}
                        >
                          修改名称
                        </Button>
                      )
                    },
                  (frozen || created) &&
                    canViewAudit && {
                      key: 'latest',
                      label: '最近活动',
                      value: latestActivity ? (
                        [latest?.actorEmail, latestActivity.title].filter(Boolean).join(' · ')
                      ) : audit.error || !ready ? null : audit.isPending ? (
                        <LoadingLogo size={18} aria-label="正在读取审计记录" />
                      ) : (
                        '暂无审计记录'
                      )
                    },
                  !created &&
                    canViewAudit && {
                      key: 'audit',
                      label: frozen ? '审计记录' : '最近活动',
                      value: (
                        <Link
                          className="platform-record-link"
                          to={auditHref(
                            `auditTenantId=${encodeURIComponent(tenant.id)}&auditOrigin=`
                          )}
                        >
                          查看全部审计{arrow}
                        </Link>
                      )
                    },
                  !frozen &&
                    !created &&
                    onFreeze && {
                      key: 'freeze',
                      label: '企业状态',
                      value: (
                        <Button
                          inline
                          type="link"
                          icon={arrow}
                          iconPlacement="end"
                          onClick={() => onFreeze(tenant)}
                        >
                          冻结企业
                        </Button>
                      )
                    }
                ]}
              />
              {frozen ? (
                <StatusNotice tone="warning">
                  该企业无法进入控制台，成员也无法访问平台服务。
                </StatusNotice>
              ) : created ? (
                <StatusNotice tone="success">进入企业管理台，邀请首位成员并配置模型。</StatusNotice>
              ) : ready && quota.isPending ? (
                <LoadingLogo size={18} aria-label="正在读取配额" />
              ) : currentQuota ? (
                <StatusNotice>
                  每月 {currentQuota.billingCycleDay} 日重置，模型调用上限为{' '}
                  {quotaSummary(currentQuota)}。
                </StatusNotice>
              ) : null}
              {ready && !frozen && !created && quota.error && (
                <LoadFailure
                  title="配额暂时无法读取。"
                  onRetry={quota.refetch}
                  isFetching={quota.isFetching}
                />
              )}
              {ready && canViewAudit && audit.error && (
                <LoadFailure
                  title="审计记录暂时无法读取。"
                  onRetry={audit.refetch}
                  isFetching={audit.isFetching}
                />
              )}
              <Disclosure className="platform-record-extra">
                <Disclosure.Summary>
                  标识与时间{canViewAudit ? '、最近活动' : ''}
                </Disclosure.Summary>
                <FieldGrid
                  columns={1}
                  items={[
                    { key: 'id', label: '企业 ID', value: tenant.id, copy: true },
                    ...(tenant.tenantIdentifier
                      ? [
                          {
                            key: 'identifier',
                            label: '企业标识',
                            value: tenant.tenantIdentifier,
                            copy: true
                          }
                        ]
                      : []),
                    ...(tenant.enterpriseDomain
                      ? [
                          {
                            key: 'domain',
                            label: '企业域名',
                            value: tenant.enterpriseDomain,
                            copy: true
                          }
                        ]
                      : []),
                    ...(tenant.managerEmails?.length
                      ? [
                          {
                            key: 'managers',
                            label: '管理员邮箱',
                            value: tenant.managerEmails.join('、'),
                            copy: true
                          }
                        ]
                      : []),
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
                {canViewAudit &&
                  (ready && audit.isPending ? (
                    <LoadingLogo size={18} aria-label="正在读取审计记录" />
                  ) : !activities ? null : activities.length === 0 ? (
                    <Text type="secondary">暂无审计记录</Text>
                  ) : (
                    <ul className="tenant-drawer-audit-list">
                      {activities.map((entry) => {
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
                  ))}
              </Disclosure>
            </>
          );
        }}
      </QueryState>
    </Drawer>
  );
}

function formatCreationDate(value: string) {
  const date = new Date(value);
  return Number.isFinite(date.getTime())
    ? date.toLocaleDateString(interfaceLocale(), { dateStyle: 'long' })
    : '—';
}

function quotaTokens(tokens: number) {
  // Rounding a limit could hide a small increase or reduction in the confirmation.
  const exact = formatCount(tokens);
  const compact = tokens.toLocaleString(interfaceLocale(), {
    notation: 'compact',
    maximumSignificantDigits: 16
  });
  return compact.length < exact.length ? compact : exact;
}

function quotaCost(cents: number) {
  return interfaceLocale() === 'zh-CN' ? `${formatCount(cents / 100)} 元` : formatCost(cents);
}

function quotaSummary(quota: TenantQuota) {
  return `${quotaTokens(Number(quota.monthlyTokenLimit))} Token · ${quotaCost(Number(quota.monthlyCostLimitCents))}`;
}

export type TenantChange =
  | { kind: 'edit'; before: string; tenant: TenantDTO }
  | { kind: 'quota'; tenant: TenantDTO; quota: TenantQuota };

export function TenantChangeResult({
  change,
  onBack
}: {
  change: TenantChange;
  onBack: () => void;
}) {
  const { pathname } = useLocation();
  const canViewAudit = useCan('platform.audit.view');
  const { tenant } = change;
  const auditHref = rebaseAdminHref(
    `/center/audit?auditTenantId=${encodeURIComponent(tenant.id)}&auditOrigin=`,
    pathname
  );
  return (
    <PagePanel className="tenant-change-result">
      <ContentState
        className="platform-resource-state"
        icon={<CircleCheck size={36} aria-hidden />}
        title={change.kind === 'edit' ? '企业名称已更新' : tenant.name + '配额已更新'}
        description={
          <>
            <p>
              {change.kind === 'edit'
                ? '成员和资源仍归属同一家企业。'
                : '达到任一上限后，企业模型调用将受限。'}
            </p>
            <FieldGrid
              columns={1}
              items={
                change.kind === 'edit'
                  ? [
                      { label: '原名称', value: change.before },
                      { label: '当前名称', value: tenant.name }
                    ]
                  : [
                      { label: '计费起始日', value: `每月 ${change.quota.billingCycleDay} 日` },
                      { label: '每月限额', value: quotaSummary(change.quota) },
                      canViewAudit && {
                        label: '平台审计',
                        value: (
                          <Link className="platform-record-link" to={auditHref}>
                            查看记录
                            <ChevronRight size={16} aria-hidden />
                          </Link>
                        )
                      }
                    ]
              }
            />
          </>
        }
        actions={
          <Button type="primary" autoFocus onClick={onBack}>
            返回企业列表
          </Button>
        }
      />
    </PagePanel>
  );
}

export type TenantRecordAction = { kind: 'edit' | 'quota'; tenant: TenantDTO };
export function TenantActionDialog({
  action,
  onSaved,
  onClose
}: {
  action: TenantRecordAction;
  onSaved: (change: TenantChange) => void;
  onClose: () => void;
}) {
  const { message } = App.useApp();
  const editTenant = action.kind === 'edit' ? action.tenant : null;
  const quotaTenant = action.kind === 'quota' ? action.tenant : null;
  const [quotaError, setQuotaError] = useState('');
  const [result, setResult] = useState<TenantChange>();
  // Release the form's route blocker before navigating to the saved result.
  useEffect(() => {
    if (result) onSaved(result);
  }, [result, onSaved]);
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
    quotaTenant &&
    canRetainQueryData(quotaQuery.error) &&
    quotaQuery.data?.tenantId === quotaTenant.id
      ? quotaQuery.data
      : undefined;
  const submitEdit = async (values: TenantEditForm) => {
    if (!editTenant || updateTenant.isPending) return;
    try {
      const saved = await updateTenant.mutateAsync({
        id: editTenant.id,
        body: { name: values.name.trim() }
      });
      setResult({ kind: 'edit', before: editTenant.name, tenant: saved });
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
      const saved = await updateQuota.mutateAsync({ id: quotaTenant.id, body });
      setResult({ kind: 'quota', tenant: quotaTenant, quota: saved });
    } catch (err) {
      setQuotaError((err as Error).message || '配额更新失败，请重试');
    }
  };

  return (
    <>
      <Modal
        classNames={tenantModalSlots}
        title={<DetailSummary title="修改企业名称" icon={<Building2 size={22} aria-hidden />} />}
        className="platform-record-overlay"
        open={Boolean(editTenant)}
        destroyOnHidden
        overlaySize="standard"
        onCancel={() => {
          if (!updateTenant.isPending) requestClose();
        }}
        onOk={() => editForm.submit()}
        confirmLoading={updateTenant.isPending}
        cancelButtonProps={{
          color: 'primary',
          variant: 'filled',
          disabled: updateTenant.isPending
        }}
        okText={updateTenant.isPending ? '保存中…' : '保存'}
        cancelText="取消"
      >
        <Form
          key={editTenant?.id}
          form={editForm}
          {...tenantRecordForm}
          initialValues={{ name: editTenant?.name }}
          onValuesChange={(_, values) => setDirty(values.name !== editTenant?.name)}
          onFinish={submitEdit}
        >
          <FieldGrid columns={1} items={[{ label: '原名称', value: editTenant?.name }]} />
          <Form.Item
            className="tenant-form-field"
            label="企业名称"
            name="name"
            rules={[{ required: true, whitespace: true, message: '请输入企业名称' }]}
          >
            <Input autoFocus maxLength={80} showCount placeholder="输入企业名称" />
          </Form.Item>
        </Form>
      </Modal>

      <Drawer
        title={
          <DetailSummary
            icon={<Gauge size={21} aria-hidden />}
            title="调整企业配额"
            subtitle={quotaTenant?.name}
          />
        }
        open={Boolean(quotaTenant)}
        destroyOnHidden
        overlaySize="standard"
        rootClassName="keeco-platform-drawer platform-record-overlay tenant-record-detail"
        onClose={() => {
          if (!updateQuota.isPending) requestClose();
        }}
        footer={
          <div className="platform-record-actions">
            <Button
              color="primary"
              variant="filled"
              onClick={requestClose}
              disabled={updateQuota.isPending}
            >
              取消
            </Button>
            <Button
              type="primary"
              onClick={() => quotaForm.submit()}
              loading={updateQuota.isPending}
              disabled={!currentQuota || Boolean(quotaQuery.error)}
            >
              保存配额
            </Button>
          </div>
        }
      >
        <QueryState
          isLoading={quotaQuery.isPending}
          loadingLabel="正在读取配额"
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
              {...tenantRecordForm}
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
              <p className="platform-record-subtitle">超出任一上限，企业的模型调用将受限。</p>
              <Form.Item
                className="tenant-form-field"
                label="周期起始日"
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
                className="tenant-form-field"
                label="每月 Token"
                name="monthlyTokenLimit"
                rules={[{ required: true, message: '请输入每月 Token 上限' }]}
              >
                <InputNumber
                  formatter={formatQuotaInput}
                  min={0}
                  precision={0}
                  className="tenant-quota-number"
                />
              </Form.Item>
              <Form.Item
                className="tenant-form-field"
                label="每月费用"
                name="monthlyCostLimitYuan"
                rules={[{ required: true, message: '请输入费用上限' }]}
              >
                <InputNumber
                  formatter={(value, info) =>
                    info.userTyping || value == null
                      ? info.input
                      : Number(value).toLocaleString(interfaceLocale(), {
                          minimumFractionDigits: 2,
                          maximumFractionDigits: 2
                        })
                  }
                  suffix="元"
                  min={0}
                  precision={2}
                  className="tenant-quota-number"
                />
              </Form.Item>
              <Form.Item noStyle shouldUpdate>
                {({ getFieldsValue }) => (
                  <QuotaDeltaPreview current={quota} next={getFieldsValue()} />
                )}
              </Form.Item>
              <Form.Item
                className="tenant-form-field"
                label="变更原因"
                name="reason"
                rules={[{ required: true, whitespace: true, message: '请输入变更原因' }]}
              >
                <Input.TextArea
                  rows={4}
                  maxLength={1000}
                  placeholder="扩充研发团队，提高本月资源预算。"
                />
              </Form.Item>
              <ImpactConfirmation />
              <StatusNotice>
                当前配额不限制成员和实例数量。计费周期起始日超出当月天数时，按月末计算。
              </StatusNotice>
              <Disclosure className="platform-record-extra">
                <Disclosure.Summary>未生效的上限</Disclosure.Summary>
                <FieldGrid
                  columns={1}
                  items={[
                    { key: 'users', label: '成员上限', value: formatCount(quota.maxUsers) },
                    { key: 'instances', label: '实例上限', value: formatCount(quota.maxInstances) },
                    {
                      key: 'running',
                      label: '运行实例上限',
                      value: formatCount(quota.maxRunningInstances)
                    }
                  ]}
                />
              </Disclosure>
              {quotaError && (
                <Alert type="error" showIcon title="配额保存失败" description={quotaError} />
              )}
            </Form>
          )}
        </QueryState>
      </Drawer>
      {dirty && !result && (
        <TenantDraftGuard
          originalName={editTenant?.name}
          closing={closingDraft}
          saving={updateTenant.isPending || updateQuota.isPending}
          onStay={() => setClosingDraft(false)}
          onDiscard={onClose}
        />
      )}
    </>
  );
}
export function ImpactConfirmation() {
  return (
    <Form.Item
      className="tenant-form-field"
      label="已确认影响"
      name="acknowledged"
      valuePropName="checked"
      rules={[
        {
          validator: (_, value) =>
            value === true ? Promise.resolve() : Promise.reject(new Error('请确认影响范围'))
        }
      ]}
    >
      <ImpactSwitch />
    </Form.Item>
  );
}

function ImpactSwitch(props: ComponentProps<typeof Switch>) {
  return (
    <span className="tenant-impact-switch">
      <Switch {...props} aria-label="已确认影响" />
      <span aria-hidden>{props.checked ? '开启' : '关闭'}</span>
    </span>
  );
}

function QuotaDeltaPreview({
  current,
  next
}: {
  current: TenantQuota;
  next: Partial<TenantQuotaForm>;
}) {
  const cost = Number(current.monthlyCostLimitCents);
  const tokens = Number(current.monthlyTokenLimit);
  return (
    <FieldGrid
      columns={1}
      items={[
        next.billingCycleDay != null &&
          next.billingCycleDay !== current.billingCycleDay && {
            key: 'day',
            label: '周期变化',
            value: `${current.billingCycleDay} 日 → ${next.billingCycleDay} 日`
          },
        {
          key: 'tokens',
          label: 'Token 变化',
          value: `${quotaTokens(tokens)} → ${quotaTokens(next.monthlyTokenLimit ?? tokens)}`
        },
        {
          key: 'cost',
          label: '费用变化',
          value: `${quotaCost(cost)} → ${quotaCost(next.monthlyCostLimitYuan == null ? cost : Math.round(next.monthlyCostLimitYuan * 100))}`
        }
      ]}
    />
  );
}

function formatQuotaInput(
  value: string | number | undefined,
  info: { userTyping: boolean; input: string }
) {
  if (info.userTyping) return info.input;
  if (value == null) return '';
  const [whole, decimal] = String(value).split('.');
  return formatCount(Number(whole)) + (decimal ? '.' + decimal : '');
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
