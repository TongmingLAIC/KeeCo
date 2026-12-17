import type { ReactNode } from 'react';
import { CircleCheck, Info, ShieldAlert, TriangleAlert } from 'lucide-react';
import { PagePanel } from '@keeco/components/advanced/PageSkeletons';

export function EnterpriseResult({
  title,
  description,
  actions,
  success = false,
  failure = false,
  empty = false,
  children
}: {
  title: string;
  description: string;
  actions: ReactNode;
  success?: boolean;
  failure?: boolean;
  empty?: boolean;
  children?: ReactNode;
}) {
  const Icon = empty ? Info : success ? CircleCheck : failure ? TriangleAlert : ShieldAlert;
  const result = (
    <div
      className="enterprise-result"
      data-failure={failure || undefined}
      data-empty={empty || undefined}
      role={success || empty ? 'status' : 'alert'}
    >
      <span className="enterprise-result-icon" data-success={success || undefined}>
        <Icon size={36} aria-hidden />
      </span>
      <h1>{title}</h1>
      <p>{description}</p>
      {children && (
        <div className="enterprise-result-facts enterprise-detail-facts">{children}</div>
      )}
      <div className="enterprise-result-actions">{actions}</div>
    </div>
  );
  return empty ? result : <PagePanel>{result}</PagePanel>;
}
