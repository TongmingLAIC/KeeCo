import { Disclosure } from '@keeco/components/basic/Disclosure';
import { formatFullDateTime } from '@keeco/shared/format';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import type { ReactNode } from 'react';
import './InteractionCards.css';

export function ApprovalReceipt({
  title,
  result,
  decidedAt,
  status,
  label
}: {
  title: ReactNode;
  result: ReactNode;
  decidedAt?: string;
  status: string;
  label: string;
}) {
  useInterfaceLanguage();
  const summary = (
    <>
      <span className="sess-approval-history-title">{title}</span>
      <span className="sess-approval-history-status">{result}</span>
    </>
  );
  if (!decidedAt) {
    return (
      <section className="sess-approval-history" data-status={status} aria-label={label}>
        {summary}
      </section>
    );
  }
  return (
    <Disclosure className="sess-approval-history" data-status={status} aria-label={label}>
      <Disclosure.Summary>{summary}</Disclosure.Summary>
      <div className="sess-approval-history-detail">
        <p>
          {interfaceCopy('时间')} <time dateTime={decidedAt}>{formatFullDateTime(decidedAt)}</time>
        </p>
      </div>
    </Disclosure>
  );
}
