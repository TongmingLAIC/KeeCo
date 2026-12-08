import { StatusNotice } from './StatusNotice';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import type { ButtonProps, MenuProps } from 'antd';
import { Space, Tooltip } from 'antd';
import { Dropdown } from './Dropdown';
import { Button } from './Controls';
import { MoreHorizontal } from 'lucide-react';
import type { MouseEvent, ReactNode } from 'react';
import { useCallback, useState } from 'react';
import './ActionComponents.css';
import { Modal } from './Overlays';

export type HighImpactTone = 'danger' | 'warning';

export interface HighImpactConfirmConfig {
  title: ReactNode;
  okText: ReactNode;
  subject?: ReactNode;
  impact: ReactNode | ReactNode[];
  recoverability?: ReactNode;
  auditNote?: ReactNode;
  cancelText?: ReactNode;
  tone?: HighImpactTone;
}

export interface HighImpactConfirmModalProps {
  open: boolean;
  confirm: HighImpactConfirmConfig;
  confirmLoading?: boolean;
  onCancel: () => void;
  onConfirm: () => void | Promise<void>;
}

export function HighImpactConfirmModal({
  open,
  confirm,
  confirmLoading,
  onCancel,
  onConfirm
}: HighImpactConfirmModalProps) {
  useInterfaceLanguage();
  const tone = confirm.tone ?? 'danger';

  return (
    <Modal
      overlaySize="standard"
      title={confirm.title}
      open={open}
      okText={confirm.okText}
      cancelText={confirm.cancelText ?? interfaceCopy('取消')}
      okButtonProps={{
        danger: tone === 'danger',
        loading: confirmLoading,
        className: tone === 'warning' ? 'tm-high-impact-confirm-ok-warning' : undefined
      }}
      onCancel={onCancel}
      onOk={onConfirm}
    >
      <div className={`tm-high-impact-confirm tm-high-impact-confirm-${tone}`}>
        <dl className="tm-high-impact-confirm-detail">
          {confirm.subject ? (
            <div>
              <dt>{interfaceCopy('操作对象')}</dt>
              <dd>{confirm.subject}</dd>
            </div>
          ) : null}
          <div>
            <dt>{interfaceCopy('影响范围')}</dt>
            <dd>{renderConfirmContent(confirm.impact)}</dd>
          </div>
          {confirm.recoverability ? (
            <div>
              <dt>{interfaceCopy('可恢复性')}</dt>
              <dd>{confirm.recoverability}</dd>
            </div>
          ) : null}
          {confirm.auditNote ? (
            <div>
              <dt>{interfaceCopy('审计记录')}</dt>
              <dd>{confirm.auditNote}</dd>
            </div>
          ) : null}
        </dl>
      </div>
    </Modal>
  );
}

export interface HighImpactConfirmController {
  /**
   * Imperatively open the shared high-impact confirm modal. Use this to replace
   * hand-written `modal.confirm({ okType: 'danger', ... })` calls for
   * delete/suspend/rollback/publish/credential-rotation style actions so every
   * high-impact confirmation shares the same 影响范围 / 可恢复性 / 审计 layout.
   */
  confirm: (config: HighImpactConfirmConfig, onConfirm: () => void | Promise<void>) => void;
  /** Render this once in the page tree so the controller can mount its modal. */
  node: ReactNode;
}

export function useHighImpactConfirm(): HighImpactConfirmController {
  useInterfaceLanguage();
  const [pending, setPending] = useState<{
    config: HighImpactConfirmConfig;
    onConfirm: () => void | Promise<void>;
  } | null>(null);
  const [confirmLoading, setConfirmLoading] = useState(false);

  const confirm = useCallback(
    (config: HighImpactConfirmConfig, onConfirm: () => void | Promise<void>) => {
      setPending({ config, onConfirm });
    },
    []
  );

  const node = pending ? (
    <HighImpactConfirmModal
      open
      confirm={pending.config}
      confirmLoading={confirmLoading}
      onCancel={() => setPending(null)}
      onConfirm={async () => {
        try {
          setConfirmLoading(true);
          await pending.onConfirm();
          setPending(null);
        } finally {
          setConfirmLoading(false);
        }
      }}
    />
  ) : null;

  return { confirm, node };
}

export interface HighImpactActionButtonProps extends Omit<ButtonProps, 'danger' | 'onClick'> {
  confirm: HighImpactConfirmConfig;
  disabledReason?: ReactNode;
  onConfirm: () => void | Promise<void>;
}

export function HighImpactActionButton({
  confirm,
  disabled,
  disabledReason,
  loading,
  children,
  className,
  onConfirm,
  ...buttonProps
}: HighImpactActionButtonProps) {
  useInterfaceLanguage();
  const [open, setOpen] = useState(false);
  const [confirmLoading, setConfirmLoading] = useState(false);
  const tone = confirm.tone ?? 'danger';
  const isDisabled = disabled || Boolean(disabledReason);
  const mergedClassName = [
    'tm-high-impact-action-button',
    tone === 'warning' ? 'tm-high-impact-action-button-warning' : '',
    className
  ]
    .filter(Boolean)
    .join(' ');

  const button = (
    <Button
      {...buttonProps}
      className={mergedClassName}
      danger={tone === 'danger'}
      disabled={isDisabled}
      loading={loading || confirmLoading}
      onClick={(event) => {
        stopActionPropagation(event);
        setOpen(true);
      }}
      onMouseDown={stopActionPropagation}
    >
      {children}
    </Button>
  );

  return (
    <>
      {disabledReason ? (
        <Tooltip title={disabledReason}>
          <span
            className="tm-action-disabled-wrap"
            onClick={stopActionPropagation}
            onMouseDown={stopActionPropagation}
          >
            {button}
          </span>
        </Tooltip>
      ) : (
        button
      )}
      <HighImpactConfirmModal
        open={open}
        confirm={confirm}
        confirmLoading={confirmLoading}
        onCancel={() => setOpen(false)}
        onConfirm={async () => {
          try {
            setConfirmLoading(true);
            await onConfirm();
            setOpen(false);
          } finally {
            setConfirmLoading(false);
          }
        }}
      />
    </>
  );
}

export interface TableActionItem {
  key: string;
  label: ReactNode;
  ariaLabel?: string;
  icon?: ReactNode;
  type?: ButtonProps['type'];
  variant?: ButtonProps['variant'];
  primary?: boolean;
  danger?: boolean;
  loading?: boolean;
  disabled?: boolean;
  disabledReason?: ReactNode;
  confirm?: HighImpactConfirmConfig;
  onClick?: () => void | Promise<void>;
}

export interface TableActionGroupProps {
  actions: TableActionItem[];
  maxVisible?: number;
  moreLabel?: string;
  size?: ButtonProps['size'];
  className?: string;
}

export function TableActionGroup({
  actions,
  maxVisible = 3,
  moreLabel = interfaceCopy('更多操作'),
  size = 'small',
  className
}: TableActionGroupProps) {
  useInterfaceLanguage();
  const [confirmAction, setConfirmAction] = useState<TableActionItem | null>(null);
  const [loadingKey, setLoadingKey] = useState<string>();
  const safeActions = actions.map((action) =>
    action.danger && !action.confirm
      ? {
          ...action,
          confirm: {
            title: (
              <>
                {interfaceCopy('确认')}
                {action.label}？
              </>
            ),
            okText: action.label,
            impact: interfaceCopy('此操作将修改当前对象，请确认后继续。'),
            tone: 'danger' as const
          }
        }
      : action
  );
  const visibleActions = safeActions.slice(0, maxVisible);
  const overflowActions = safeActions.slice(maxVisible);
  const menuItems: MenuProps['items'] = overflowActions.map((action) => ({
    key: action.key,
    label: action.disabledReason ? (
      <span className="tm-table-action-menu-label">
        <span>{action.label}</span>
        <StatusNotice as="span" tone="warning">
          {action.disabledReason}
        </StatusNotice>
      </span>
    ) : (
      action.label
    ),
    icon: action.icon,
    danger: action.danger || (action.confirm && action.confirm.tone !== 'warning'),
    disabled: action.disabled || Boolean(action.disabledReason)
  }));

  const runAction = async (action: TableActionItem) => {
    try {
      setLoadingKey(action.key);
      await action.onClick?.();
      setConfirmAction(null);
    } finally {
      setLoadingKey(undefined);
    }
  };

  return (
    <>
      <Space className={['tm-table-action-group', className].filter(Boolean).join(' ')} size={6}>
        {visibleActions.map((action) => renderTableActionButton(action, size, runAction))}
        {overflowActions.length > 0 ? (
          <Dropdown
            trigger={['click']}
            menu={{
              items: menuItems,
              onClick: ({ key, domEvent }) => {
                domEvent.stopPropagation();
                const action = overflowActions.find((item) => item.key === key);
                if (!action || action.disabled || action.disabledReason) return;
                if (action.confirm) {
                  setConfirmAction(action);
                  return;
                }
                void runAction(action);
              }
            }}
          >
            <Tooltip title={moreLabel}>
              <Button
                aria-label={moreLabel}
                icon={<MoreHorizontal size={15} aria-hidden />}
                type="text"
                size={size}
                onClick={stopActionPropagation}
                onMouseDown={stopActionPropagation}
              />
            </Tooltip>
          </Dropdown>
        ) : null}
      </Space>
      {confirmAction?.confirm ? (
        <HighImpactConfirmModal
          open
          confirm={confirmAction.confirm}
          confirmLoading={loadingKey === confirmAction.key}
          onCancel={() => setConfirmAction(null)}
          onConfirm={() => runAction(confirmAction)}
        />
      ) : null}
    </>
  );
}

function resolveTableActionType(action: TableActionItem): ButtonProps['type'] {
  if (action.type) return action.type;
  if (action.primary) return 'primary';
  // Row actions share a quiet default; confirmation dialogs own the emphasis.
  return 'text';
}

function renderTableActionButton(
  action: TableActionItem,
  size: ButtonProps['size'],
  runAction: (action: TableActionItem) => Promise<void>
) {
  const buttonType = resolveTableActionType(action);
  const isDanger = Boolean(action.danger || action.confirm?.tone === 'danger');

  if (action.confirm) {
    return (
      <HighImpactActionButton
        key={action.key}
        aria-label={action.ariaLabel}
        className={isDanger ? 'tm-table-action-danger' : undefined}
        disabled={action.disabled}
        disabledReason={action.disabledReason}
        icon={action.icon}
        loading={action.loading}
        size={size}
        type={buttonType}
        variant={action.variant}
        confirm={action.confirm}
        onConfirm={() => runAction(action)}
      >
        {action.label}
      </HighImpactActionButton>
    );
  }

  const isDisabled = action.disabled || Boolean(action.disabledReason);
  const button = (
    <Button
      key={action.key}
      aria-label={action.ariaLabel}
      className={isDanger ? 'tm-table-action-danger' : undefined}
      danger={isDanger}
      disabled={isDisabled}
      icon={action.icon}
      loading={action.loading}
      size={size}
      type={buttonType}
      variant={action.variant}
      onMouseDown={stopActionPropagation}
      onClick={(event: MouseEvent<HTMLElement>) => {
        stopActionPropagation(event);
        void runAction(action);
      }}
    >
      {action.label}
    </Button>
  );

  return action.disabledReason ? (
    <Tooltip key={action.key} title={action.disabledReason}>
      <span
        className="tm-action-disabled-wrap"
        onClick={stopActionPropagation}
        onMouseDown={stopActionPropagation}
      >
        {button}
      </span>
    </Tooltip>
  ) : (
    button
  );
}

function stopActionPropagation(event: MouseEvent<HTMLElement>) {
  event.stopPropagation();
}

function renderConfirmContent(content: ReactNode | ReactNode[]) {
  if (!Array.isArray(content)) return content;
  return (
    <ul className="tm-high-impact-confirm-list">
      {content.map((item, index) => (
        <li key={index}>{item}</li>
      ))}
    </ul>
  );
}
