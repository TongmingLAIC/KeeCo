import type { ReactNode } from 'react';
import { Info } from 'lucide-react';
import { PagePanel } from '@keeco/components/advanced/PageSkeletons';
import { ButtonPresentationProvider } from '@keeco/components/basic';
import './PlatformReportSummary.css';

export function PlatformReportSummary({
  title = '相关信息',
  facts,
  actions
}: {
  title?: string;
  facts: [string, ReactNode][];
  actions?: ReactNode;
}) {
  return (
    <PagePanel
      className="platform-report-summary"
      title={title}
      extra={<Info size={17} aria-hidden />}
      flush
    >
      <dl className="platform-fields">
        {facts.map(([key, value]) => (
          <div key={key}>
            <dt>{key}</dt>
            <dd>{value}</dd>
          </div>
        ))}
      </dl>
      {actions && (
        <ButtonPresentationProvider value="report-action">
          <div className="platform-report-links">{actions}</div>
        </ButtonPresentationProvider>
      )}
    </PagePanel>
  );
}
