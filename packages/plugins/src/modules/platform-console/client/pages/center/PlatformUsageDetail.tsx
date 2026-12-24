import type { ReactNode } from 'react';
import type { UsageSummary } from '@keeco/shared/api';
import { interfaceLocale } from '@keeco/shared/interfaceLocale';
import { ChartColumn } from 'lucide-react';
import { PagePanel } from '@keeco/components/advanced/PageSkeletons';
import { ViewTabs } from '@keeco/components/basic/ViewTabs';
import type { AnalysisTrendMetric } from '@keeco/plugins/libraries/console/client/pages/shared/analysis/analysisMetrics';
import { PlatformReportSummary } from '../shared/PlatformReportSummary';
import './PlatformUsageDetail.css';

export function usageRangeCaption(data: UsageSummary | undefined, fallback: string) {
  if (!data) return fallback;
  const start = Date.parse(data.from);
  const end = Date.parse(data.to) - 1;
  if (!Number.isFinite(start) || !Number.isFinite(end) || start > end) return fallback;
  const generated = data.meta && Date.parse(data.meta.generatedAt);
  const last = generated && generated >= start ? Math.min(end, generated) : end;
  return new Intl.DateTimeFormat(interfaceLocale(), {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: 'long',
    day: 'numeric'
  }).formatRange(start, last);
}

export function UsageMetricTabs({
  metric,
  onChange,
  id = 'platform-usage'
}: {
  id?: string;
  metric: AnalysisTrendMetric;
  onChange: (metric: AnalysisTrendMetric) => void;
}) {
  return (
    <ViewTabs
      appearance="pills"
      id={id + '-metric'}
      panelId={id + '-panel'}
      value={metric}
      label="趋势指标"
      onChange={onChange}
      items={[
        { key: 'tokens', label: 'Token 用量' },
        { key: 'cost', label: '费用' },
        { key: 'requests', label: '请求数' }
      ]}
    />
  );
}

export function PlatformUsageDetail({
  metric,
  onChange,
  title,
  range,
  controls,
  facts,
  actions,
  footer,
  children
}: {
  metric: AnalysisTrendMetric;
  onChange: (metric: AnalysisTrendMetric) => void;
  title: string;
  range: ReactNode;
  controls?: ReactNode;
  facts: [string, ReactNode][];
  actions?: ReactNode;
  footer: ReactNode;
  children: ReactNode;
}) {
  return (
    <div className="platform-related platform-report">
      <PagePanel className="platform-usage-list" flush>
        <header className="platform-detail-heading">
          <ChartColumn size={23} aria-hidden />
          <div>
            <h1>{title}</h1>
            {range}
          </div>
        </header>
        <div className="platform-usage-switch">
          <UsageMetricTabs metric={metric} onChange={onChange} />
          {controls}
        </div>
        <div
          id="platform-usage-panel"
          role="tabpanel"
          aria-labelledby={`platform-usage-metric-${metric}-tab`}
        >
          {children}
        </div>
        <footer>{footer}</footer>
      </PagePanel>
      <PlatformReportSummary
        title={metric === 'tokens' ? '相关信息' : '统计范围'}
        facts={facts}
        actions={actions}
      />
    </div>
  );
}
