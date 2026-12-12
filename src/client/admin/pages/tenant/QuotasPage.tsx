import { useState } from 'react';
import { Link, useLocation } from 'react-router-dom';
import { CalendarRange, Coins, Hash, RotateCw, TriangleAlert } from 'lucide-react';
import { App, Button, ContentState, Form, Tag, UnitInputNumber } from '@keeco/components/basic';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { ProPageContainer } from '@keeco/components/advanced';
import { PageHeader, PagePanel } from '@keeco/components/advanced/PageSkeletons';
import { MetricCard, MetricGrid } from '@keeco/components/advanced/MetricCard';
import { FieldGrid } from '@keeco/components/advanced/DetailLayout';
import type { QuotaRisk, TenantQuota, UpdateTenantQuotaRequest } from '@keeco/shared/api';
import { useCan } from '@keeco/shared/auth';
import {
  useQuotaRisks,
  useTenantQuota,
  useTenantUsage,
  useUpdateTenantQuota
} from '@keeco/shared/hooks';
import { rebaseAdminHref, tenantRoute, useAdminRouteQuery } from '../../routing';
import { ManagementRouteButton } from '../ManagementRouteButton';
import { formatMoney, ledgerDate, presetRange } from './cost/costReport';
import './cost/CostGovernance.css';

interface BudgetForm {
  monthlyTokenLimit: number;
  monthlyCostLimitYuan: number;
  memberMonthlyTokenLimit: number;
  memberMonthlyCostLimitYuan: number;
  billingCycleDay: number;
}

const yuan = (cents: number) => cents / 100;
const tokens = (value: number) => value.toLocaleString('zh-CN');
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
  const [editing, setEditing] = useState(false);
  const [saveError, setSaveError] = useState('');
  const href = (suffix: string, values?: Record<string, string>) =>
    rebaseAdminHref(tenantRoute(tenantId, suffix, values), pathname);

  const data = quota.data;
  const totals = usage.data?.totals;
  const period = usage.data?.billingPeriod;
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
    form.setFieldsValue(formValues(data));
    setSaveError('');
    setEditing(true);
  };
  const submit = (values: BudgetForm) => {
    if (!data) return;
    const { body, rows } = changesOf(data, values);
    if (!rows.length) {
      setEditing(false);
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
          setEditing(false);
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

  return (
    <ProPageContainer surface="admin">
      <div className="keeco-cost-page">
        <PageHeader
          title="预算与配额"
          description="设置企业每个结算周期的模型调用预算与成员标准额度。"
          actions={refreshButton}
        />
        <MetricGrid label="本周期预算">
          <MetricCard
            label="本周期 Tokens"
            icon={Hash}
            loading={canViewUsage && usage.isLoading}
            unavailable={Boolean(usageUnavailable)}
            value={totals ? tokens(totals.totalTokens) : '—'}
            meta={usageUnavailable ?? usageMeta(tokenLimit(data.monthlyTokenLimit), tokenPercent)}
            tone={toneOf(tokenPercent)}
            to={canViewUsage ? usageHref : undefined}
          />
          <MetricCard
            label="本周期费用"
            icon={Coins}
            loading={canViewUsage && usage.isLoading}
            unavailable={Boolean(usageUnavailable) || usedCost === undefined}
            value={
              usedCost === undefined
                ? '—'
                : formatMoney('CNY', usedCost.toFixed(2)) + (partial ? '（部分）' : '')
            }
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
            label="结算周期"
            icon={CalendarRange}
            value={
              periodStart && periodEnd
                ? periodStart.slice(5) + ' — ' + periodEnd.slice(5)
                : `每月 ${data.billingCycleDay} 日起`
            }
            meta={
              (periodStart ? periodStart.slice(0, 4) + ' 年 · ' : '') +
              `每月 ${data.billingCycleDay} 日开始新周期`
            }
          />
          <MetricCard
            label="达到预警线"
            icon={TriangleAlert}
            loading={canViewUsage && risks.isLoading}
            unavailable={!canViewUsage || Boolean(risks.error)}
            value={risks.data?.length ?? '—'}
            unit="项"
            tone={risks.data?.length ? 'warning' : 'neutral'}
            meta={
              !canViewUsage
                ? '当前账号不能查看企业用量'
                : risks.error
                  ? '读取失败'
                  : '企业、团队与成员'
            }
          />
        </MetricGrid>
        <PagePanel
          title="企业月度预算"
          description="全企业每个结算周期的模型调用合计。达到上限后，新的模型调用默认会被拒绝；0 表示不限。"
          extra={
            !editing && (
              <Button variant="outlined" onClick={startEdit}>
                编辑预算
              </Button>
            )
          }
        >
          {saveError && (
            <StatusNotice as="div" tone="error" role="alert" className="keeco-cost-feedback">
              <span>预算未保存：{saveError}</span>
            </StatusNotice>
          )}
          {editing ? (
            <Form<BudgetForm>
              form={form}
              layout="vertical"
              className="quota-form"
              requiredMark={false}
              onFinish={submit}
            >
              <h3 className="quota-form-heading">企业合计</h3>
              <div className="quota-form-grid">
                <Form.Item
                  name="monthlyTokenLimit"
                  label="企业月度 Tokens"
                  extra="0 表示不限。"
                  rules={[{ required: true, message: '请输入 Tokens 上限' }]}
                >
                  <UnitInputNumber unit="Tokens" min={0} precision={0} step={100000} {...grouped} />
                </Form.Item>
                <Form.Item
                  name="monthlyCostLimitYuan"
                  label="企业月度费用"
                  extra="按人民币元填写，0 表示不限。"
                  rules={[{ required: true, message: '请输入费用上限' }]}
                >
                  <UnitInputNumber unit="元" min={0} precision={2} step={100} />
                </Form.Item>
              </div>
              <h3 className="quota-form-heading">成员标准额度</h3>
              <div className="quota-form-grid">
                <Form.Item
                  name="memberMonthlyTokenLimit"
                  label="成员标准 Tokens"
                  extra="成员所在团队与成员本人都未单独设置时使用；0 表示不限。"
                  rules={[{ required: true, message: '请输入 Tokens 上限' }]}
                >
                  <UnitInputNumber unit="Tokens" min={0} precision={0} step={10000} {...grouped} />
                </Form.Item>
                <Form.Item
                  name="memberMonthlyCostLimitYuan"
                  label="成员标准费用"
                  extra="按人民币元填写，0 表示不限。"
                  rules={[{ required: true, message: '请输入费用上限' }]}
                >
                  <UnitInputNumber unit="元" min={0} precision={2} step={10} />
                </Form.Item>
              </div>
              <h3 className="quota-form-heading">结算周期</h3>
              <div className="quota-form-grid">
                <Form.Item
                  name="billingCycleDay"
                  label="每月起始日"
                  extra="短月没有该日期时使用月末。"
                  rules={[{ required: true, message: '请输入 1–31 之间的日期' }]}
                >
                  <UnitInputNumber unit="日" min={1} max={31} precision={0} />
                </Form.Item>
              </div>
              <div className="quota-form-actions">
                <Button type="primary" htmlType="submit" loading={update.isPending}>
                  保存预算
                </Button>
                <Button type="text" disabled={update.isPending} onClick={() => setEditing(false)}>
                  取消
                </Button>
              </div>
            </Form>
          ) : (
            <div className="quota-facts">
              <FieldGrid
                items={[
                  { label: '企业月度 Tokens', value: tokenLimit(data.monthlyTokenLimit) },
                  { label: '企业月度费用', value: costLimit(data.monthlyCostLimitCents) },
                  { label: '成员标准 Tokens', value: tokenLimit(data.memberMonthlyTokenLimit) },
                  { label: '成员标准费用', value: costLimit(data.memberMonthlyCostLimitCents) },
                  { label: '结算周期起始日', value: `每月 ${data.billingCycleDay} 日` },
                  {
                    label: '最近更新',
                    value: new Date(data.updatedAt).toLocaleString('zh-CN', { hour12: false })
                  }
                ]}
              />
            </div>
          )}
        </PagePanel>
        {canViewUsage && (
          <PagePanel
            title="达到预警线"
            description="本结算周期用量达到预警比例的企业、团队与成员。"
            flush
          >
            {risks.error ? (
              <ContentState
                tone="error"
                title="预警读取失败"
                description={risks.error.message}
                actions={
                  <Button loading={risks.isFetching} onClick={() => void risks.refetch()}>
                    重试
                  </Button>
                }
              />
            ) : !risks.data ? (
              <ContentState busy title="正在读取预警" />
            ) : !risks.data.length ? (
              <ContentState
                title="本周期没有达到预警线的对象"
                description="企业、团队或成员的用量达到预警比例后会列在这里。"
              />
            ) : (
              <ul className="quota-risks" aria-label="达到预警线">
                {risks.data.map((risk) => (
                  <QuotaRiskRow
                    key={risk.subjectType + ':' + risk.subjectId}
                    risk={risk}
                    href={
                      risk.subjectType === 'team'
                        ? href('teams', { team: risk.subjectId })
                        : risk.subjectType === 'tenant'
                          ? undefined
                          : href('users', { users_q: risk.subjectLabel })
                    }
                  />
                ))}
              </ul>
            )}
          </PagePanel>
        )}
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

function QuotaRiskRow({ risk, href }: { risk: QuotaRisk; href?: string }) {
  const percent = Math.max(risk.tokenPercent, risk.costPercent);
  const name = risk.subjectLabel || subjectTypes[risk.subjectType];
  const detail =
    risk.primarySource === 'cost'
      ? `费用 ${formatMoney('CNY', yuan(risk.usedCostCents).toFixed(2))} / ${costLimit(risk.costLimitCents)}`
      : `Tokens ${tokens(risk.usedTokens)} / ${tokenLimit(risk.tokenLimit)}`;
  return (
    <li className="quota-risk-row">
      <span className="quota-risk-name">
        {href ? <Link to={href}>{name}</Link> : name}
        <Tag bordered={false}>{subjectTypes[risk.subjectType]}</Tag>
      </span>
      <span className="quota-risk-detail">{detail}</span>
      <Tag bordered={false} color={percent >= 100 ? 'error' : 'warning'}>
        {percent >= 100 ? '已达上限' : `已用 ${percent}%`}
      </Tag>
    </li>
  );
}
