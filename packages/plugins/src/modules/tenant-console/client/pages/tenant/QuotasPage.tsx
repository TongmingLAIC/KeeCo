import { ManagementToolbarContext } from '@keeco/shared/auth/ManagementScopeContext';
import { useContext, useState, type ReactNode } from 'react';
import { useManagementDraft } from '@keeco/shared/auth/managementDrafts';
import { FieldGrid } from '@keeco/components/advanced/DetailLayout';
import { EnterpriseDetailBack, EnterpriseDetailHeader } from './EnterpriseDetailHeader';
import { Link, useLocation, useSearchParams } from 'react-router-dom';
import { ChartColumn, CreditCard, Gauge, RotateCw, TriangleAlert } from 'lucide-react';
import { App, Button, ContentState, Form, Tag, UnitInputNumber } from '@keeco/components/basic';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { DataTable, ProPageContainer } from '@keeco/components/advanced';
import { PageHeader, PagePanel } from '@keeco/components/advanced/PageSkeletons';
import { MetricCard, MetricGrid } from '@keeco/components/advanced/MetricCard';
import { usageMetricIcons } from '@keeco/plugins/libraries/console/client/pages/shared/analysis/analysisMetrics';
import { useMobileForm } from '@keeco/shared/hooks/useMobileForm';
import type { QuotaRisk, TenantQuota, UpdateTenantQuotaRequest } from '@keeco/shared/api';
import { useCan } from '@keeco/shared/auth';
import {
  useQuotaRisks,
  useTenantQuota,
  useTenantUsage,
  useUpdateTenantQuota
} from '@keeco/shared/hooks';
import { rebaseAdminHref, tenantRoute, useAdminRouteQuery } from '@keeco/shared/menu/consoleRoutes';
import { ManagementRouteButton } from '@keeco/plugins/libraries/console/client/pages/ManagementRouteButton';
import { formatMoney, ledgerDate, presetRange } from './cost/costReport';
import './cost/CostGovernance.css';
import './TenantListToolbar.css';
import './QuotasPage.css';

interface BudgetForm {
  monthlyTokenLimit: number;
  monthlyCostLimitYuan: number;
  memberMonthlyTokenLimit: number;
  memberMonthlyCostLimitYuan: number;
  billingCycleDay: number;
}

const yuan = (cents: number) => cents / 100;
const tokens = (value: number) => value.toLocaleString('zh-CN');
const tokenSummary = (value: number) =>
  value >= 1_000_000
    ? value.toLocaleString('zh-CN', { notation: 'compact', maximumFractionDigits: 2 })
    : tokens(value);
const tokenLimit = (value: number) => (value > 0 ? tokens(value) + ' Tokens' : '不限');
const costLimit = (cents: number) =>
  cents > 0 ? formatMoney('CNY', yuan(cents).toFixed(2)) : '不限';
const grouped = {
  formatter: (value: number | string | undefined) =>
    String(value ?? '').replace(/\B(?=(\d{3})+(?!\d))/g, ','),
  parser: (value: string | undefined) => Number((value ?? '').replace(/,/g, ''))
};
const subjectTypes: Record<QuotaRisk['subjectType'], string> = {
  tenant: '企业',
  team: '团队',
  user: '成员',
  account: '成员'
};
const overagePolicyLabels: Record<QuotaRisk['overagePolicy'], string> = {
  notify: '仅通知，不拦截',
  limit: '限制超额调用',
  block: '拦截超额调用',
  approve: '需审批后继续'
};
const recommendedActionLabels: Record<string, string> = {
  review_quota: '复核额度',
  monitor: '继续观察'
};

function formValues(quota: TenantQuota): BudgetForm {
  return {
    monthlyTokenLimit: quota.monthlyTokenLimit,
    monthlyCostLimitYuan: yuan(quota.monthlyCostLimitCents),
    memberMonthlyTokenLimit: quota.memberMonthlyTokenLimit,
    memberMonthlyCostLimitYuan: yuan(quota.memberMonthlyCostLimitCents),
    billingCycleDay: quota.billingCycleDay
  };
}

function changesOf(quota: TenantQuota, values: BudgetForm) {
  const next: UpdateTenantQuotaRequest = {
    monthlyTokenLimit: values.monthlyTokenLimit,
    monthlyCostLimitCents: Math.round(values.monthlyCostLimitYuan * 100),
    memberMonthlyTokenLimit: values.memberMonthlyTokenLimit,
    memberMonthlyCostLimitCents: Math.round(values.memberMonthlyCostLimitYuan * 100),
    billingCycleDay: values.billingCycleDay
  };
  const rows: { label: string; before: string; after: string }[] = [];
  const body: UpdateTenantQuotaRequest = {};
  const compare = (key: keyof TenantQuota & keyof UpdateTenantQuotaRequest, label: string) => {
    const value = next[key] as number;
    if (value === quota[key]) return;
    (body as Record<string, number>)[key] = value;
    const show = key.endsWith('CostLimitCents')
      ? costLimit
      : key === 'billingCycleDay'
        ? (day: number) => `每月 ${day} 日`
        : tokenLimit;
    rows.push({ label, before: show(quota[key] as number), after: show(value) });
  };
  compare('monthlyTokenLimit', '企业月度 Tokens');
  compare('monthlyCostLimitCents', '企业月度费用');
  compare('memberMonthlyTokenLimit', '成员标准 Tokens');
  compare('memberMonthlyCostLimitCents', '成员标准费用');
  compare('billingCycleDay', '结算周期起始日');
  return { body, rows };
}

function percentOf(used: number, limit: number) {
  return limit > 0 ? Math.floor((used / limit) * 100) : null;
}

function toneOf(percent: number | null) {
  if (percent === null) return 'neutral' as const;
  if (percent >= 100) return 'error' as const;
  if (percent >= 80) return 'warning' as const;
  return 'neutral' as const;
}

export default function QuotasPage() {
  const { tid } = useAdminRouteQuery();
  return <TenantBudgets key={tid} tenantId={tid} />;
}

function TenantBudgets({ tenantId }: { tenantId: string }) {
  const enterprise = useContext(ManagementToolbarContext)?.name;
  const { pathname } = useLocation();
  const { message, modal } = App.useApp();
  const canViewUsage = useCan('usage.viewAll');
  const quota = useTenantQuota({ enabled: Boolean(tenantId), retry: false });
  const usage = useTenantUsage(
    { period: 'billing', sections: 'totals' },
    { enabled: Boolean(tenantId) && canViewUsage, retry: false }
  );
  const risks = useQuotaRisks(undefined, {
    enabled: Boolean(tenantId) && canViewUsage,
    retry: false
  });
  const update = useUpdateTenantQuota();
  const [form] = Form.useForm<BudgetForm>();
  const [params, setParams] = useSearchParams();
  const editing = params.get('view') === 'edit';
  const riskKey = params.get('risk');
  const [dirty, setDirty] = useState(false);
  const guard = useManagementDraft(editing && (dirty || update.isPending), update.isPending);
  const closeDetail = () => {
    const next = new URLSearchParams(params);
    next.delete('view');
    next.delete('risk');
    setParams(next, { replace: true });
  };
  const [saveError, setSaveError] = useState('');
  const href = (suffix: string, values?: Record<string, string>) =>
    rebaseAdminHref(tenantRoute(tenantId, suffix, values), pathname);

  const data = quota.data;
  const totals = canViewUsage && !usage.error ? usage.data?.totals : undefined;
  const period = canViewUsage ? usage.data?.billingPeriod : undefined;
  const warnings = canViewUsage && !risks.error ? risks.data : undefined;
  const warningSummary =
    warnings?.length === 0
      ? '本周期没有达到预警线的对象'
      : (warnings?.length === 1 && warnings[0]?.subjectLabel) || '企业、团队与成员';
  const usedCost = totals?.cost === undefined ? undefined : Number(totals.cost);
  const tokenPercent =
    data && totals ? percentOf(totals.totalTokens, data.monthlyTokenLimit) : null;
  const costPercent =
    data && usedCost !== undefined ? percentOf(usedCost * 100, data.monthlyCostLimitCents) : null;
  const periodStart = period && ledgerDate(new Date(period.start));
  const periodEnd = period && ledgerDate(new Date(Date.parse(period.end) - 1));
  const usageHref = period
    ? href('usage', { ...presetRange('billing', ledgerDate(new Date()), period) })
    : href('usage');
  const partial = totals?.pricingStatus === 'partial' || totals?.pricingStatus === 'unpriced';

  const refresh = () => {
    void quota.refetch();
    if (canViewUsage) {
      void usage.refetch();
      void risks.refetch();
    }
  };
  const startEdit = () => {
    if (!data) return;
    setDirty(false);
    setSaveError('');
    const next = new URLSearchParams(params);
    next.set('view', 'edit');
    setParams(next);
  };
  const submit = (values: BudgetForm) => {
    if (!data) return;
    const { body, rows } = changesOf(data, values);
    if (!rows.length) {
      if (guard) guard.navigate(closeDetail);
      else closeDetail();
      message.info('预算没有变化');
      return;
    }
    modal.confirm({
      title: '保存企业预算',
      okText: '保存',
      cancelText: '取消',
      content: (
        <div className="quota-confirm">
          <ul>
            {rows.map((row) => (
              <li key={row.label}>
                {row.label}：{row.before} → {row.after}
              </li>
            ))}
          </ul>
          <p>
            {body.billingCycleDay !== undefined
              ? '修改结算起始日会改变当前与后续结算周期的起止日期。'
              : ''}
            保存后立即用于新的模型调用，已在进行的调用不受影响。
          </p>
        </div>
      ),
      onOk: async () => {
        try {
          await update.mutateAsync(body);
          if (guard) guard.navigate(closeDetail);
          else closeDetail();
          setSaveError('');
          message.success('企业预算已保存');
        } catch (error) {
          setSaveError(error instanceof Error ? error.message : '保存失败');
        }
      }
    });
  };

  const refreshButton = (
    <Button
      icon={<RotateCw size={14} aria-hidden />}
      loading={quota.isFetching || usage.isFetching || risks.isFetching}
      disabled={!tenantId}
      onClick={refresh}
    >
      刷新
    </Button>
  );

  if (!tenantId || !data) {
    return (
      <ProPageContainer surface="admin">
        <div className="keeco-cost-page">
          <PageHeader title="预算与配额" actions={refreshButton} />
          <PagePanel title="企业月度预算">
            {!tenantId ? (
              <ContentState
                tone="warning"
                title="尚未选择企业"
                description="在顶部切换到一个企业后管理其预算。"
              />
            ) : quota.error ? (
              <ContentState
                tone="error"
                title="预算读取失败"
                description={quota.error.message}
                actions={
                  <Button loading={quota.isFetching} onClick={() => void quota.refetch()}>
                    重试
                  </Button>
                }
              />
            ) : (
              <ContentState busy title="正在读取预算" />
            )}
          </PagePanel>
        </div>
      </ProPageContainer>
    );
  }

  const usageMeta = (limit: string, percent: number | null) =>
    percent === null ? `上限 ${limit}` : `上限 ${limit} · 已用 ${percent}%`;
  const usageUnavailable = !canViewUsage
    ? '当前账号不能查看企业用量'
    : usage.error
      ? '用量读取失败'
      : undefined;
  const costValue =
    usedCost === undefined
      ? '—'
      : formatMoney('CNY', usedCost.toFixed(2)) + (partial ? '（部分）' : '');
  if (editing)
    return (
      <ProPageContainer surface="admin">
        <div className="enterprise-detail-grid tenant-budget-editor">
          <PagePanel>
            <EnterpriseDetailHeader
              icon={Gauge}
              title="企业月度预算"
              description={enterprise ? enterprise + ' · 按月结算' : '按月结算'}
            />
            {saveError && (
              <StatusNotice as="div" tone="error" role="alert" className="keeco-cost-feedback">
                <span>预算未保存：{saveError}</span>
              </StatusNotice>
            )}

            <Form<BudgetForm>
              form={form}
              initialValues={formValues(data)}
              disabled={update.isPending}
              onValuesChange={(_, values) =>
                setDirty(
                  Object.entries(formValues(data)).some(
                    ([key, current]) => values[key as keyof BudgetForm] !== current
                  )
                )
              }
              layout="horizontal"
              labelAlign="left"
              labelCol={{ xs: { span: 24 }, sm: { span: 6 } }}
              wrapperCol={{ xs: { span: 24 }, sm: { span: 18 } }}
              colon={false}
              className="quota-form"
              requiredMark={false}
              onFinish={submit}
            >
              <div className="quota-form-grid">
                <Form.Item
                  name="monthlyTokenLimit"
                  label="企业月度 Tokens"
                  rules={[{ required: true, message: '请输入 Tokens 上限' }]}
                >
                  <UnitInputNumber unit="Tokens" min={0} precision={0} step={100000} {...grouped} />
                </Form.Item>
                <Form.Item
                  name="monthlyCostLimitYuan"
                  label="企业月度费用"
                  rules={[{ required: true, message: '请输入费用上限' }]}
                >
                  <UnitInputNumber unit="元" min={0} precision={2} step={100} />
                </Form.Item>

                <Form.Item
                  name="memberMonthlyTokenLimit"
                  label="成员标准 Tokens"
                  tooltip="团队和成员均未单独设置额度时，使用此标准。"
                  rules={[{ required: true, message: '请输入 Tokens 上限' }]}
                >
                  <UnitInputNumber unit="Tokens" min={0} precision={0} step={10000} {...grouped} />
                </Form.Item>
                <Form.Item
                  name="memberMonthlyCostLimitYuan"
                  label="成员标准费用"
                  rules={[{ required: true, message: '请输入费用上限' }]}
                >
                  <UnitInputNumber unit="元" min={0} precision={2} step={10} />
                </Form.Item>

                <Form.Item
                  name="billingCycleDay"
                  label="每月起始日"
                  tooltip="短月没有该日期时使用月末。"
                  rules={[{ required: true, message: '请输入 1–31 之间的日期' }]}
                >
                  <UnitInputNumber unit="日" min={1} max={31} precision={0} />
                </Form.Item>
              </div>

              <StatusNotice tone="info">
                达到上限后，新的模型调用默认会被拒绝。额度填 0 表示不限，费用以人民币元计。
              </StatusNotice>
              <footer className="enterprise-detail-actions">
                <Button disabled={update.isPending} onClick={closeDetail}>
                  取消
                </Button>
                <Button type="primary" htmlType="submit" loading={update.isPending}>
                  保存预算
                </Button>
              </footer>
            </Form>
          </PagePanel>
          <PagePanel title="相关信息" className="enterprise-detail-facts">
            <FieldGrid
              columns={1}
              items={[
                {
                  label: '统计周期',
                  value: periodStart && periodEnd ? periodStart + ' — ' + periodEnd : '—'
                },
                { label: '已用 Token', value: totals ? tokens(totals.totalTokens) : '—' },
                { label: '已用费用', value: costValue },
                { label: '预警对象', value: warnings ? warningSummary : '—' }
              ]}
            />
            {usageUnavailable && <ContentState title={usageUnavailable} />}
          </PagePanel>
        </div>
      </ProPageContainer>
    );
  if (riskKey) {
    const risk = warnings?.find((item) => item.subjectType + ':' + item.subjectId === riskKey);
    const cost = risk?.primarySource === 'cost';
    const amount = (n: number) =>
      cost ? formatMoney('CNY', yuan(n).toFixed(2)) : tokens(n) + ' Tokens';
    const used = risk && (cost ? risk.usedCostCents : risk.usedTokens);
    const limit = risk && (cost ? risk.costLimitCents : risk.tokenLimit);
    return (
      <ProPageContainer surface="admin">
        <div className="enterprise-detail-grid">
          <PagePanel className="enterprise-detail-facts tenant-risk-details">
            {risk && used !== undefined && limit !== undefined ? (
              <>
                <EnterpriseDetailHeader
                  icon={ChartColumn}
                  title={risk.subjectLabel || subjectTypes[risk.subjectType]}
                  description={subjectTypes[risk.subjectType] + '额度预警'}
                />
                <FieldGrid
                  columns={1}
                  items={[
                    { label: '本期上限', value: amount(limit) },
                    { label: cost ? '已用费用' : '已用 Token', value: amount(used) },
                    {
                      label: '已用比例',
                      value: (cost ? risk.costPercent : risk.tokenPercent) + '%'
                    },
                    {
                      label: cost ? '剩余费用' : '剩余 Token',
                      value: amount(Math.max(0, limit - used))
                    }
                  ]}
                />
              </>
            ) : (
              <ContentState
                busy={risks.isLoading}
                title={
                  !canViewUsage
                    ? '当前账号不能查看企业用量'
                    : risks.error
                      ? '预警读取失败'
                      : risks.isLoading
                        ? '正在读取预警'
                        : '此项预警已不在当前列表'
                }
              />
            )}
            <footer className="enterprise-detail-actions">
              <EnterpriseDetailBack onBack={closeDetail} showIcon={false} />
              {refreshButton}
              {risk?.subjectType === 'team' && (
                <ManagementRouteButton
                  to={href('teams', { team: risk.subjectId, teamView: 'manage' })}
                >
                  团队管理
                </ManagementRouteButton>
              )}
            </footer>
          </PagePanel>
          {risk && (
            <PagePanel title="相关信息" className="enterprise-detail-facts">
              <FieldGrid
                columns={1}
                items={[
                  { label: '预警对象', value: subjectTypes[risk.subjectType] },
                  { label: '统计项目', value: cost ? '费用' : 'Token' },
                  ...(risk.triggeredLevel > 0
                    ? [{ label: '触发阈值', value: risk.triggeredLevel + '%' }]
                    : []),
                  ...(risk.recommendedAction
                    ? [
                        {
                          label: '推荐处理',
                          value:
                            recommendedActionLabels[risk.recommendedAction] ??
                            risk.recommendedAction
                        }
                      ]
                    : []),
                  {
                    label: '超额处理',
                    value: overagePolicyLabels[risk.overagePolicy] ?? risk.overagePolicy
                  },
                  ...(cost ? [{ label: '计价币种', value: '人民币' }] : [])
                ]}
              />
            </PagePanel>
          )}
        </div>
      </ProPageContainer>
    );
  }
  const rows: BudgetRow[] = [
    {
      key: 'tokens',
      item: '月度 Token',
      scope: '全企业',
      limit: tokenLimit(data.monthlyTokenLimit),
      usage: totals ? tokens(totals.totalTokens) + ' Tokens' : '—',
      status: budgetStatus(tokenPercent, data.monthlyTokenLimit)
    },
    {
      key: 'cost',
      item: '月度费用',
      scope: '全企业',
      limit: costLimit(data.monthlyCostLimitCents),
      usage: costValue,
      status: budgetStatus(costPercent, data.monthlyCostLimitCents)
    },
    {
      key: 'memberTokens',
      item: '标准 Token 额度',
      scope: '每位成员',
      limit: tokenLimit(data.memberMonthlyTokenLimit),
      status: budgetStatus(null, data.memberMonthlyTokenLimit)
    },
    {
      key: 'memberCost',
      item: '标准费用额度',
      scope: '每位成员',
      limit: costLimit(data.memberMonthlyCostLimitCents),
      status: budgetStatus(null, data.memberMonthlyCostLimitCents)
    },
    {
      key: 'cycle',
      item: '结算起始日',
      scope: '全企业',
      limit: (
        <>
          每月 {data.billingCycleDay} 日
          {periodStart && periodEnd && (
            <small title={periodStart + ' — ' + periodEnd}>
              {periodStart.slice(5)} — {periodEnd.slice(5)}
            </small>
          )}
        </>
      ),
      status: <BudgetBadge label="生效中" />
    }
  ];
  for (const risk of warnings ?? []) {
    const target =
      risk.subjectType === 'team'
        ? href('teams', { team: risk.subjectId, teamView: 'manage' })
        : risk.subjectType === 'tenant'
          ? undefined
          : href('users', { users_q: risk.subjectLabel });
    const name = risk.subjectLabel || subjectTypes[risk.subjectType];
    const cost = risk.primarySource === 'cost';
    const percent = Math.max(risk.tokenPercent, risk.costPercent);
    rows.push({
      key: risk.subjectType + ':' + risk.subjectId,
      item: (
        <Link
          to={{
            search: new URLSearchParams([
              ...params,
              ['risk', risk.subjectType + ':' + risk.subjectId]
            ]).toString()
          }}
        >
          {cost ? '费用预警' : 'Token 预警'}
        </Link>
      ),
      scope: (
        <>
          {target ? <Link to={target}>{name}</Link> : name}
          {risk.subjectLabel && <small>{subjectTypes[risk.subjectType]}</small>}
        </>
      ),
      limit: cost ? costLimit(risk.costLimitCents) : tokenLimit(risk.tokenLimit),
      usage: cost
        ? formatMoney('CNY', yuan(risk.usedCostCents).toFixed(2))
        : tokens(risk.usedTokens) + ' Tokens',
      status:
        percent >= 100 ? (
          <BudgetBadge label="已达上限" tone="error" />
        ) : (
          <BudgetBadge label={`已用 ${percent}%`} tone="warning" />
        )
    });
  }

  return (
    <ProPageContainer surface="admin">
      <div className="keeco-cost-page enterprise-budget-overview">
        <PageHeader
          title="预算与配额"
          description="设置企业每个结算周期的模型调用预算与成员标准额度。"
          actions={refreshButton}
          primaryAction={
            <Button type="primary" onClick={startEdit}>
              编辑预算
            </Button>
          }
        />
        <MetricGrid label="本周期预算">
          <MetricCard
            label="本周期费用"
            icon={CreditCard}
            loading={canViewUsage && usage.isLoading}
            unavailable={Boolean(usageUnavailable) || usedCost === undefined}
            value={costValue}
            meta={
              usageUnavailable ??
              (usedCost === undefined
                ? '费用未返回'
                : usageMeta(costLimit(data.monthlyCostLimitCents), costPercent))
            }
            tone={toneOf(costPercent)}
            to={canViewUsage ? usageHref : undefined}
          />
          <MetricCard
            label="本周期 Token"
            icon={usageMetricIcons.tokens}
            loading={canViewUsage && usage.isLoading}
            unavailable={Boolean(usageUnavailable)}
            value={totals ? tokenSummary(totals.totalTokens) : '—'}
            meta={usageUnavailable ?? usageMeta(tokenLimit(data.monthlyTokenLimit), tokenPercent)}
            tone={toneOf(tokenPercent)}
            to={canViewUsage ? usageHref : undefined}
          />
          <MetricCard
            label="达到预警线"
            icon={TriangleAlert}
            loading={canViewUsage && risks.isLoading}
            unavailable={!canViewUsage || Boolean(risks.error)}
            value={warnings?.length ?? '—'}
            unit="项"
            tone={warnings?.length ? 'warning' : 'neutral'}
            meta={
              !canViewUsage ? '当前账号不能查看企业用量' : risks.error ? '读取失败' : warningSummary
            }
          />
        </MetricGrid>
        <PagePanel className="tenant-budget-panel" title="企业月度预算与预警" flush>
          <BudgetTable rows={rows} />
          <div className="tenant-budget-footer">
            <span>当前显示 {rows.length} 条记录</span>
            <span>
              {data.createdAt && (
                <>创建 {new Date(data.createdAt).toLocaleString('zh-CN', { hour12: false })} · </>
              )}
              最近更新 {new Date(data.updatedAt).toLocaleString('zh-CN', { hour12: false })}
            </span>
          </div>
          {canViewUsage &&
            (risks.error ? (
              <StatusNotice as="div" tone="error" role="alert" className="keeco-cost-feedback">
                <span>预警读取失败：{risks.error.message}</span>
                <Button type="link" loading={risks.isFetching} onClick={() => void risks.refetch()}>
                  重试
                </Button>
              </StatusNotice>
            ) : !warnings ? (
              <ContentState busy title="正在读取预警" />
            ) : null)}
        </PagePanel>
        <PagePanel
          title="团队与成员额度"
          description="团队额度、团队成员默认额度和单个成员额度在团队与成员中设置；成员实际可用额度同时受团队与企业预算限制。"
          extra={
            <ManagementRouteButton variant="outlined" to={href('teams')}>
              前往团队与成员
            </ManagementRouteButton>
          }
        />
      </div>
    </ProPageContainer>
  );
}

interface BudgetRow {
  key: string;
  item: ReactNode;
  scope: ReactNode;
  limit: ReactNode;
  usage?: string;
  status: ReactNode;
}

function BudgetBadge({
  label,
  tone = 'success'
}: {
  label: string;
  tone?: 'success' | 'warning' | 'error' | 'default';
}) {
  return (
    <Tag variant="filled" className="tenant-list-badge" color={tone} data-tone={tone}>
      {label}
    </Tag>
  );
}

function budgetStatus(percent: number | null, limit: number) {
  if (limit === 0) return <BudgetBadge label="不限" tone="default" />;
  if (percent === null) return <BudgetBadge label="已设置" />;
  const tone = toneOf(percent);
  return <BudgetBadge label={`已用 ${percent}%`} tone={tone === 'neutral' ? 'success' : tone} />;
}

function BudgetTable({ rows }: { rows: BudgetRow[] }) {
  const compact = useMobileForm();
  return (
    <DataTable<BudgetRow>
      className="tenant-budget-table"
      rowKey="key"
      dataSource={rows}
      pagination={false}
      zebra={false}
      tableLayout="fixed"
      columns={[
        {
          title: '预算项目',
          key: 'item',
          render: (_, row) => (
            <div className="tenant-budget-item">
              <CreditCard size={18} aria-hidden />
              <div>
                <strong>{row.item}</strong>
                {compact && <div className="tenant-budget-scope">{row.scope}</div>}
              </div>
            </div>
          )
        },
        {
          title: '适用范围',
          key: 'scope',
          width: '18.78%',
          hidden: compact,
          render: (_, row) => row.scope
        },
        {
          title: '上限或周期',
          key: 'limit',
          width: compact ? '37%' : '18.26%',
          render: (_, row) => (
            <>
              {row.limit}
              {compact && row.usage && <small>已用 {row.usage}</small>}
            </>
          )
        },
        {
          title: '本期用量',
          key: 'usage',
          width: '16.87%',
          hidden: compact,
          render: (_, row) => row.usage ?? '—'
        },
        {
          title: '状态',
          key: 'status',
          width: compact ? 90 : '17.74%',
          render: (_, row) => row.status
        }
      ]}
    />
  );
}
