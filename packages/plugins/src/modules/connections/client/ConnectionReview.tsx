import type { ReactNode } from 'react';
import { CircleCheck, Clock3, Ellipsis, Info, LockKeyhole, type LucideIcon } from 'lucide-react';
import { ButtonPresentationProvider, Modal } from '@keeco/components/basic';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { resolveBrandingAsset, useBranding } from '@keeco/shared/branding';
import './ConnectionReview.css';

export type ReviewLine = readonly [LucideIcon, ReactNode, ReactNode];

export function ConnectionReview({
  logo,
  title,
  hint,
  domain,
  phase = 'review',
  beforeLines,
  lines,
  children,
  actions
}: {
  logo: ReactNode;
  title: string;
  hint: ReactNode;
  domain: string;
  phase?: 'review' | 'waiting' | 'connected' | 'failed';
  beforeLines?: ReactNode;
  lines: readonly ReviewLine[];
  children?: ReactNode;
  actions: ReactNode;
}) {
  const { profile } = useBranding();
  const Symbol = phase === 'connected' ? CircleCheck : phase === 'failed' ? Clock3 : Info;
  return (
    <div className="connection-review" data-phase={phase}>
      <div className="connection-review-logos">
        <img src={resolveBrandingAsset(profile, 'logo_mark')} alt={profile.productName} />
        {phase === 'connected' || phase === 'failed' ? (
          <Symbol size={22} aria-hidden />
        ) : (
          <Ellipsis size={44} aria-hidden />
        )}
        <span>{logo}</span>
      </div>
      <h2>{title}</h2>
      <StatusNotice
        role={phase === 'failed' ? 'alert' : 'status'}
        tone={phase === 'failed' ? 'warning' : phase === 'connected' ? 'success' : 'info'}
        icon={<Symbol size={14} aria-hidden />}
        className="connection-review-hint"
      >
        {hint}
      </StatusNotice>
      {beforeLines}
      <ul className="connection-review-lines">
        {lines.map(([Icon, label, body], index) => (
          <li key={index}>
            <span>
              <Icon size={18} aria-hidden />
            </span>
            <div>
              <strong>{label}</strong>
              {body}
            </div>
          </li>
        ))}
      </ul>
      {children}
      <footer>
        <span>
          <LockKeyhole size={13} aria-hidden />
          {domain}
        </span>
        <ButtonPresentationProvider value="connection-review-action">
          {actions}
        </ButtonPresentationProvider>
      </footer>
    </div>
  );
}

export function ConnectionReviewDialog({
  title,
  busy,
  onCancel,
  children
}: {
  title: string;
  busy: boolean;
  onCancel(): void;
  children: ReactNode;
}) {
  return (
    <Modal
      open
      title={title}
      overlaySize="picker"
      headerHidden
      mobileCentered
      destroyOnHidden
      rootClassName="connection-review-dialog"
      classNames={{ mask: 'connection-review-mask' }}
      closable={!busy}
      mask={{ closable: !busy }}
      onCancel={() => {
        if (!busy) onCancel();
      }}
      footer={null}
    >
      {children}
    </Modal>
  );
}
