import type { ReactNode } from 'react';
import { Building2, ChartColumn, Info } from 'lucide-react';
import { PagePanel } from '@keeco/components/advanced/PageSkeletons';
import { ViewTabs } from '@keeco/components/basic/ViewTabs';
import type { AnalysisTrendMetric } from '@keeco/plugins/console-ui/client/pages/shared/analysis/analysisMetrics';
import './PlatformUsageDetail.css';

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
  const Icon = metric === 'tokens' ? Building2 : ChartColumn;
  return (
    <div className="platform-related platform-usage-detail">
      <PagePanel className="platform-usage-list" flush>
        <header className="platform-detail-heading">
          <Icon size={23} aria-hidden />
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
      <PagePanel
        className="platform-usage-summary"
        title={metric === 'tokens' ? '相关信息' : '统计范围'}
        extra={<Info size={17} aria-hidden />}
        flush
      >
        <dl className="platform-fields platform-usage-facts">
          {facts.map(([key, value]) => (
            <div key={key}>
              <dt>{key}</dt>
              <dd>{value}</dd>
            </div>
          ))}
        </dl>
        {actions && <div className="platform-usage-links">{actions}</div>}
      </PagePanel>
    </div>
  );
}
