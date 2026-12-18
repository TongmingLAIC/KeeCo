import type { ReactNode } from 'react';
import { ArrowLeft, ChevronLeft } from 'lucide-react';
import { androidPresentation } from '@keeco/shared/host/mobilePresentation';
import { Modal } from '../basic';
import './DeviceReview.css';

export function DeviceReviewDialog({
  title,
  children,
  footer,
  onCancel
}: {
  title: string;
  children: ReactNode;
  footer: ReactNode;
  onCancel(): void;
}) {
  const android = androidPresentation();
  const Back = android ? ArrowLeft : ChevronLeft;
  return (
    <Modal
      open
      mobileFullscreen
      overlaySize="form"
      title={title}
      className={'device-action-review' + (android ? ' device-action-android' : '')}
      classNames={{
        container: 'device-action-container',
        header: 'device-action-header',
        title: 'device-action-title',
        close: 'device-action-close',
        body: 'device-action-body',
        footer: 'device-action-footer'
      }}
      closeIcon={<Back size={23} strokeWidth={1.8} aria-hidden />}
      onCancel={onCancel}
      footer={footer}
    >
      {children}
    </Modal>
  );
}
