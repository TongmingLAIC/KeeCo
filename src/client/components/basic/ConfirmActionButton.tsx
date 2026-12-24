import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { Alert } from './Alert';
import { Button } from './Controls';
import { useRef, useState, type ComponentProps, type ReactNode } from 'react';
import { Modal } from './Overlays';
import './ConfirmActionButton.css';

export interface ConfirmActionButtonProps extends Omit<
  ComponentProps<typeof Button>,
  'onClick' | 'ref'
> {
  onConfirm: () => void | Promise<unknown>;
  confirmTitle?: ReactNode;
  mobileSheet?: boolean;
  compactConfirmation?: boolean;
  compactConfirmationPresentation?: 'catalog-danger';
  confirmationTone?: 'warning' | 'danger';
  confirmLabel?: string;
  confirmContent?: ReactNode;
  renderTrigger?: (requestConfirmation: () => void) => ReactNode;
  onOpen?: () => void;
  describeError?: (error: unknown) => string;
}

/** Destructive actions only execute from the modal's explicit confirmation. */
export function ConfirmActionButton({
  onConfirm,
  confirmTitle,
  mobileSheet,
  compactConfirmation,
  compactConfirmationPresentation,
  confirmationTone,
  confirmLabel,
  confirmContent = interfaceCopy('请确认后继续。'),
  renderTrigger,
  onOpen,
  describeError,
  children,
  disabled,
  loading,
  danger = true,
  ...props
}: ConfirmActionButtonProps) {
  useInterfaceLanguage();
  const [open, setOpen] = useState(false);
  const [pending, setPending] = useState(false);
  const [failure, setFailure] = useState<{ description?: string | undefined } | null>(null);
  const running = useRef(false);
  const requestConfirmation = () => {
    onOpen?.();
    setFailure(null);
    setOpen(true);
  };
  return (
    <>
      {renderTrigger ? (
        renderTrigger(requestConfirmation)
      ) : (
        <Button
          autoInsertSpace={false}
          {...props}
          danger={danger}
          disabled={disabled}
          loading={loading || pending}
          onClick={(event) => {
            event.stopPropagation();
            requestConfirmation();
          }}
        >
          {children}
        </Button>
      )}
      <Modal
        className={
          mobileSheet
            ? 'keeco-mobile-confirm'
            : compactConfirmation
              ? 'keeco-compact-confirm'
              : undefined
        }
        {...(compactConfirmation && {
          classNames: {
            container: 'compact-confirm-surface',
            title: 'compact-confirm-title',
            header: 'compact-confirm-header',
            footer: 'compact-confirm-actions',
            close: 'compact-confirm-close'
          }
        })}
        open={open}
        confirmationTone={confirmationTone}
        title={
          confirmTitle ?? (
            <>
              {interfaceCopy('确认')}
              {props['aria-label'] ?? children ?? interfaceCopy('删除')}？
            </>
          )
        }
        okText={confirmLabel ?? interfaceCopy('确认')}
        cancelText={interfaceCopy('取消')}
        okButtonProps={{
          danger,
          disabled,
          className:
            compactConfirmationPresentation === 'catalog-danger'
              ? 'keeco-compact-confirm-danger'
              : undefined
        }}
        cancelButtonProps={{
          type: 'text',
          disabled: pending,
          className:
            compactConfirmationPresentation === 'catalog-danger'
              ? 'keeco-compact-confirm-cancel'
              : undefined
        }}
        confirmLoading={pending}
        closable={!pending}
        keyboard={!pending}
        mask={{ closable: !pending }}
        onCancel={() => {
          if (!running.current) setOpen(false);
        }}
        onOk={async () => {
          if (running.current || disabled || loading) return;
          running.current = true;
          setPending(true);
          setFailure(null);
          try {
            await onConfirm();
            setOpen(false);
          } catch (error) {
            setFailure({ description: describeError?.(error) });
          } finally {
            running.current = false;
            setPending(false);
          }
        }}
      >
        {confirmContent}
        {failure ? (
          <Alert
            type="error"
            showIcon
            title={interfaceCopy('操作未完成，请重试。')}
            description={failure.description}
          />
        ) : null}
      </Modal>
    </>
  );
}
