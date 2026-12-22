import type { ReactNode } from 'react';
import { Button } from '../basic';
import { BottomSheet } from './BottomSheet';
import './DeviceReview.css';

export function DeviceReviewDialog({
  title,
  children,
  footer,
  cancelText,
  onCancel
}: {
  title: string;
  children: ReactNode;
  footer: ReactNode;
  cancelText?: string;
  onCancel(): void;
}) {
  return (
    <BottomSheet
      open
      title={title}
      className="device-action-review"
      onClose={onCancel}
      {...(cancelText ? { footerLayout: 'paired' as const } : {})}
      footer={
        <>
          {cancelText && (
            <Button htmlType="button" onClick={onCancel}>
              {cancelText}
            </Button>
          )}
          {footer}
        </>
      }
    >
      {children}
    </BottomSheet>
  );
}
