import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { sessionInputRefusalLabel } from '@keeco/shared/sessionInputRefusal';
import { IconButton } from '@keeco/components/basic';
import { Button as ControlButton } from '@keeco/components/basic/Controls';
import { useRef, useState } from 'react';
import { ArrowUpFromLine, GripVertical, Pencil, Trash2 } from 'lucide-react';
import type { SessionInputView } from './types';
import { SessionAttachmentGroup } from './SessionAttachment';

const QUEUED_DELIVERY_BACKOFF = /^delivery_attempt_\d+:delivery_unavailable$/;

function textOf(input: SessionInputView): string {
  return input.text ?? interfaceCopy('排队输入 #{{v0}}', { v0: input.inputSeq });
}

/** One row action at a time; a refusal keeps the row and states the reason. */
function useRowAction(disabled: boolean) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const inFlight = useRef(false);
  const run = async (operation: () => Promise<void>) => {
    if (inFlight.current || disabled) return;
    inFlight.current = true;
    setPending(true);
    setError('');
    try {
      await operation();
    } catch (cause) {
      setError(
        cause instanceof Error && cause.message
          ? cause.message
          : interfaceCopy('操作未完成，消息可能已开始执行。请刷新后重试。')
      );
    } finally {
      inFlight.current = false;
      setPending(false);
    }
  };
  return { pending, error, run };
}

function QueueAttachments({ input }: { input: SessionInputView }) {
  if (!input.attachmentVersionIds?.length) return null;
  return (
    <span className="sess-queue-files">
      <SessionAttachmentGroup ids={input.attachmentVersionIds} />
    </span>
  );
}

function RowError({ error }: { error: string }) {
  if (!error) return null;
  return (
    <StatusNotice as="p" tone="error" className="sess-dock-error" role="alert">
      {error}
    </StatusNotice>
  );
}

interface QueuedRowProps {
  input: SessionInputView;
  sortable: boolean;
  /** Another queue operation is in flight, so this row only waits. */
  disabled: boolean;
  readOnly: boolean;
  canWithdraw: boolean;
  editingHere: boolean;
  dragging: boolean;
  dropTarget: boolean;
  /** A queued message is being dragged, so this row is a move target. */
  reordering: boolean;
  onSendNow?: (inputId: string) => Promise<void>;
  onEdit?: (inputId: string) => void;
  onWithdraw: (inputId: string) => Promise<void>;
  onMoveUp: () => void;
  onMoveDown: () => void;
  onDragStart: (inputId: string) => void;
  onDragEnd: () => void;
  onDragOver: (inputId: string) => void;
  onDragLeave: () => void;
  onDrop: (inputId: string) => void;
}

function QueuedRow({
  input,
  sortable,
  disabled,
  readOnly,
  canWithdraw,
  editingHere,
  dragging,
  dropTarget,
  reordering,
  onSendNow,
  onEdit,
  onWithdraw,
  onMoveUp,
  onMoveDown,
  onDragStart,
  onDragEnd,
  onDragOver,
  onDragLeave,
  onDrop
}: QueuedRowProps) {
  const { pending, error, run } = useRowAction(disabled);
  // A row being edited in the composer, or already moving, keeps its place.
  const locked = pending || disabled || editingHere || dragging;
  const text = textOf(input);
  const backoff =
    input.status === 'queued' && QUEUED_DELIVERY_BACKOFF.test(input.blockedReason ?? '');
  return (
    <li
      className="sess-queue-row"
      data-input-id={input.id}
      data-status={input.status}
      data-dragging={dragging || undefined}
      data-drop-target={dropTarget || undefined}
      onDragOver={(event) => {
        if (!reordering) return;
        event.preventDefault();
        event.stopPropagation();
        onDragOver(input.id);
      }}
      onDragLeave={(event) => {
        // Moving into a child also leaves the row; the pointer is still over it.
        if (reordering && !event.currentTarget.contains(event.relatedTarget as Node | null))
          onDragLeave();
      }}
      onDrop={(event) => {
        if (!reordering) return;
        event.preventDefault();
        event.stopPropagation();
        onDrop(input.id);
      }}
    >
      {sortable ? (
        <IconButton
          htmlType="button"
          icon={<GripVertical size={16} aria-hidden />}
          className="sess-queue-grip"
          draggable={!locked}
          label={interfaceCopy('拖拽排序')}
          title={interfaceCopy('拖拽排序')}
          disabled={locked}
          onDragStart={(event) => {
            const transfer = event.dataTransfer;
            if (transfer) {
              const row = event.currentTarget.closest<HTMLElement>('.sess-queue-row');
              transfer.effectAllowed = 'move';
              transfer.setData('text/plain', input.id);
              // Only the grip starts the drag; the row is what the pointer carries.
              if (row) transfer.setDragImage(row, 16, row.offsetHeight / 2);
            }
            onDragStart(input.id);
          }}
          onDragEnd={onDragEnd}
          onKeyDown={(event) => {
            if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
            event.preventDefault();
            if (event.key === 'ArrowUp') onMoveUp();
            else onMoveDown();
          }}
        />
      ) : null}
      <span className="sess-queue-content" title={text}>
        <QueueAttachments input={input} />
        <span className="sess-queue-text">{text}</span>
        {backoff ? (
          <StatusNotice as="span" tone="warning" className="sess-queue-status" role="status">
            {interfaceCopy('服务暂时不可用，消息已保留，正在等待重试。')}
          </StatusNotice>
        ) : null}
      </span>
      {editingHere ? (
        <span className="sess-queue-editing" role="status">
          <Pencil size={14} aria-hidden />
          {interfaceCopy('正在下方编辑')}
        </span>
      ) : (
        <span className="sess-queue-actions">
          {onSendNow ? (
            <ControlButton
              htmlType="button"
              size="small"
              variant="filled"
              className="sess-queue-send"
              disabled={locked}
              loading={pending}
              title={interfaceCopy('停止当前任务，立即发送这条消息')}
              onClick={() => void run(() => onSendNow(input.id))}
              icon={<ArrowUpFromLine size={14} aria-hidden />}
            >
              {interfaceCopy('立即')}
            </ControlButton>
          ) : null}
          {!readOnly && input.status === 'queued' && onEdit ? (
            <IconButton
              htmlType="button"
              label={interfaceCopy('编辑排队消息 {{v0}}', { v0: input.inputSeq })}
              title={interfaceCopy('编辑')}
              disabled={locked || input.text === undefined}
              onClick={() => onEdit(input.id)}
              icon={<Pencil size={16} aria-hidden />}
            />
          ) : null}
          {canWithdraw ? (
            <IconButton
              htmlType="button"
              label={interfaceCopy('移除排队消息 {{v0}}', { v0: input.inputSeq })}
              title={interfaceCopy('移除待发送消息')}
              disabled={locked}
              onClick={() => void run(() => onWithdraw(input.id))}
              icon={<Trash2 size={16} aria-hidden />}
            />
          ) : null}
        </span>
      )}
      <RowError error={error} />
    </li>
  );
}

/** An appended message is already handed to the running task and only waits for it. */
function AppendedRow({
  input,
  disabled,
  canWithdraw,
  onWithdraw
}: {
  input: SessionInputView;
  disabled: boolean;
  canWithdraw: boolean;
  onWithdraw: (inputId: string) => Promise<void>;
}) {
  const { pending, error, run } = useRowAction(disabled);
  return (
    <li
      className="sess-queue-row"
      data-input-id={input.id}
      data-status={input.status}
      data-kind="steer"
    >
      <span className="sess-queue-content" title={textOf(input)}>
        <QueueAttachments input={input} />
        <span className="sess-queue-text">{textOf(input)}</span>
        <span className="sess-queue-status" role="status">
          {interfaceCopy('等待追加到当前任务…')}
        </span>
      </span>
      {canWithdraw ? (
        <span className="sess-queue-actions">
          <IconButton
            htmlType="button"
            label={interfaceCopy('移除排队消息 {{v0}}', { v0: input.inputSeq })}
            title={interfaceCopy('移除待发送消息')}
            disabled={pending || disabled}
            onClick={() => void run(() => onWithdraw(input.id))}
            icon={<Trash2 size={16} aria-hidden />}
          />
        </span>
      ) : null}
      <RowError error={error} />
    </li>
  );
}

export default function InputQueue({
  queued,
  rejected = [],
  pending = [],
  continuationPending = false,
  paused = false,
  readOnly = false,
  editingInputId,
  onSendNow,
  onMove,
  onEdit,
  onWithdraw,
  onResume,
  onRetry
}: {
  queued: SessionInputView[];
  /** Appended messages stored for the running task but not yet adopted by it. */
  pending?: SessionInputView[];
  continuationPending?: boolean;
  rejected?: SessionInputView[];
  readOnly?: boolean;
  paused?: boolean;
  /** The queued message currently loaded in the composer for editing. */
  editingInputId?: string;
  /** Stops the running task and sends this message next. */
  onSendNow?: (inputId: string) => Promise<void>;
  /** Moves a queued message before another one; `null` is the end of the queue. */
  onMove?: (inputId: string, beforeInputId: string | null) => Promise<void>;
  /** Loads the queued message into the composer. */
  onEdit?: (inputId: string) => void;
  onWithdraw: (inputId: string) => Promise<void>;
  onResume?: () => Promise<void>;
  onRetry?: (input: SessionInputView) => void;
}) {
  useInterfaceLanguage();
  const [activeInput, setActiveInput] = useState<string>();
  const operation = useRef(false);
  const runInputAction = async (inputId: string, action: () => Promise<void>) => {
    if (operation.current) return;
    operation.current = true;
    setActiveInput(inputId);
    try {
      await action();
    } finally {
      operation.current = false;
      setActiveInput(undefined);
    }
  };
  const [controlError, setControlError] = useState('');
  const [resuming, setResuming] = useState(false);
  const [dragging, setDragging] = useState<string>();
  const [dropTarget, setDropTarget] = useState<string>();
  const sortable = Boolean(onMove) && !readOnly;
  const ids = queued.map((input) => input.id);
  /** Places `inputId` at `to`, expressed as the message it then precedes.
   * A refused move is stated above the queue; the list keeps the saved order. */
  const move = (inputId: string, to: number) => {
    if (!onMove) return;
    const from = ids.indexOf(inputId);
    if (from < 0 || to < 0 || to >= ids.length || from === to) return;
    const before = from < to ? (ids[to + 1] ?? null) : ids[to]!;
    setControlError('');
    void runInputAction(inputId, () =>
      onMove(inputId, before).catch((cause: unknown) => {
        setControlError(
          cause instanceof Error && cause.message
            ? cause.message
            : interfaceCopy('顺序未保存，请重试。')
        );
      })
    );
  };
  const endDrag = () => {
    setDragging(undefined);
    setDropTarget(undefined);
  };
  const holdPaused = paused && (queued.length > 0 || continuationPending);
  if (!queued.length && !pending.length && !rejected.length && !holdPaused) return null;
  return (
    <section className="sess-queue" aria-label={interfaceCopy('待发送消息')}>
      {holdPaused ? (
        <div className="sess-queue-paused" role="status">
          <span>{interfaceCopy('队列已暂停')}</span>
          {onResume ? (
            <ControlButton
              htmlType="button"
              size="small"
              disabled={resuming || !!activeInput}
              onClick={async () => {
                if (operation.current) return;
                operation.current = true;
                setResuming(true);
                setControlError('');
                try {
                  await onResume();
                } catch {
                  setControlError(interfaceCopy('操作未完成，请重试。'));
                } finally {
                  operation.current = false;
                  setResuming(false);
                }
              }}
            >
              {interfaceCopy('继续')}
            </ControlButton>
          ) : null}
        </div>
      ) : null}
      {controlError ? (
        <StatusNotice as="p" tone="error" className="sess-dock-error" role="alert">
          {controlError}
        </StatusNotice>
      ) : null}
      {pending.length ? (
        <ol className="sess-queue-list" aria-label={interfaceCopy('已追加')}>
          {pending.map((input) => (
            <AppendedRow
              key={input.id}
              input={input}
              disabled={!!activeInput}
              canWithdraw={!readOnly && input.claim === null}
              onWithdraw={(id) => runInputAction(id, () => onWithdraw(id))}
            />
          ))}
        </ol>
      ) : null}
      {queued.length ? (
        <ol
          className="sess-queue-list"
          onDragOver={(event) => {
            // Files dropped here stay the composer's concern.
            if (!dragging) return;
            event.preventDefault();
            event.stopPropagation();
            setDropTarget(undefined);
          }}
          onDrop={(event) => {
            if (!dragging) return;
            event.preventDefault();
            // Reaching the list itself means below its last message.
            const source = dragging;
            endDrag();
            move(source, ids.length - 1);
          }}
        >
          {queued.map((input, index) => (
            <QueuedRow
              key={input.id}
              input={input}
              sortable={sortable}
              disabled={!!activeInput && activeInput !== input.id}
              readOnly={readOnly}
              canWithdraw={!readOnly || input.remoteWithdrawAllowed === true}
              editingHere={editingInputId === input.id}
              dragging={dragging === input.id}
              dropTarget={dropTarget === input.id}
              reordering={!!dragging}
              onSendNow={
                onSendNow && !readOnly ? (id) => runInputAction(id, () => onSendNow(id)) : undefined
              }
              onEdit={onEdit}
              onWithdraw={(id) => runInputAction(id, () => onWithdraw(id))}
              onMoveUp={() => move(input.id, index - 1)}
              onMoveDown={() => move(input.id, index + 1)}
              onDragStart={setDragging}
              onDragEnd={endDrag}
              onDragOver={setDropTarget}
              onDragLeave={() => setDropTarget(undefined)}
              onDrop={(target) => {
                const source = dragging;
                endDrag();
                if (source) move(source, ids.indexOf(target));
              }}
            />
          ))}
        </ol>
      ) : null}
      {rejected.length > 0 ? (
        <div className="sess-queue-rejected">
          <h3>
            {interfaceCopy('未发送')} · {rejected.length}
          </h3>
          <ol className="sess-queue-list">
            {rejected.map((input) => (
              <li key={input.id} className="sess-queue-row" data-status={input.status}>
                <span className="sess-queue-content">
                  <span className="sess-queue-text">{input.text}</span>
                  <StatusNotice as="span" tone="info" role="status">
                    {input.blockedReason?.startsWith('delivery_attempt_')
                      ? interfaceCopy('多次投递未完成，请重试。')
                      : sessionInputRefusalLabel(input.blockedReason)}
                  </StatusNotice>
                </span>
                {onRetry && (
                  <span className="sess-queue-actions">
                    <ControlButton htmlType="button" size="small" onClick={() => onRetry(input)}>
                      {interfaceCopy('编辑后重试')}
                    </ControlButton>
                  </span>
                )}
              </li>
            ))}
          </ol>
        </div>
      ) : null}
    </section>
  );
}
