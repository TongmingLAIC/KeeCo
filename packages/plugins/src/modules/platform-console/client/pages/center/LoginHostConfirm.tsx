import { Modal, type ModalProps } from '@keeco/components/basic';
import { TriangleAlert } from 'lucide-react';
import './LoginHostConfirm.css';

export function LoginHostConfirm({ title, ...props }: ModalProps) {
  return (
    <Modal
      cancelButtonProps={{ color: 'primary', variant: 'filled' }}
      {...props}
      title={
        <span className="platform-detail-heading login-host-confirm-title">
          <TriangleAlert size={20} aria-hidden />
          <strong>{title}</strong>
        </span>
      }
    />
  );
}
