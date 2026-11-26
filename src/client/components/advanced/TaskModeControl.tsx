import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { useEffect, useRef, useState, type KeyboardEvent } from 'react';
import { Check, ChevronDown, ListTodo, MessageCircle, Play, Target } from 'lucide-react';
import type { SessionTaskMode } from '@keeco/contracts';
import { Popover } from '@keeco/components/basic';
import './TaskModeControl.css';

const modes = [
  {
    id: 'ask',
    get name() {
      return interfaceCopy('问答');
    },
    get description() {
      return interfaceCopy('读取资料、理解代码，不修改项目');
    },
    Icon: MessageCircle
  },
  {
    id: 'plan',
    get name() {
      return interfaceCopy('计划');
    },
    get description() {
      return interfaceCopy('调查并整理实施方案，等待你审阅');
    },
    Icon: ListTodo
  },
  {
    id: 'execute',
    get name() {
      return interfaceCopy('执行');
    },
    get description() {
      return interfaceCopy('按当前权限实施并验证结果');
    },
    Icon: Play
  }
] as const;

export function taskModeName(mode: SessionTaskMode): string {
  return interfaceCopy(mode === 'ask' ? '问答' : mode === 'plan' ? '计划' : '执行');
}

export interface TaskModeSelection {
  value: SessionTaskMode;
  disabledReason?: string;
  unavailableModes?: Partial<Record<SessionTaskMode, string>>;
  onChange: (mode: SessionTaskMode) => void;
  goal?: { active: boolean; disabledReason?: string; onSelect(): void };
}

export function TaskModeMenu({
  control,
  onClose: close,
  autoFocus = true
}: {
  control: TaskModeSelection;
  onClose: () => void;
  autoFocus?: boolean;
}) {
  useInterfaceLanguage();
  const menu = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!autoFocus) return;
    const focus = () => {
      (
        menu.current?.querySelector<HTMLButtonElement>('[aria-checked="true"]:not(:disabled)') ??
        menu.current?.querySelector<HTMLButtonElement>('button:not(:disabled)')
      )?.focus();
    };
    // The managed portal container can be attached after the content's first effect.
    if (menu.current?.isConnected) focus();
    else {
      const frame = requestAnimationFrame(focus);
      return () => cancelAnimationFrame(frame);
    }
  }, [autoFocus]);
  function keyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      close();
      return;
    }
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    const buttons = [
      ...(menu.current?.querySelectorAll<HTMLButtonElement>('button:not(:disabled)') ?? [])
    ];
    const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
    const next =
      event.key === 'Home'
        ? 0
        : event.key === 'End'
          ? buttons.length - 1
          : (index + (event.key === 'ArrowDown' ? 1 : -1) + buttons.length) % buttons.length;
    buttons[next]?.focus();
  }
  return (
    <div className="task-mode-menu" ref={menu} onKeyDown={keyDown}>
      {control.disabledReason ? (
        <StatusNotice as="p" tone="warning" role="status">
          {control.disabledReason}
        </StatusNotice>
      ) : null}
      <div role="menu" aria-label={interfaceCopy('任务方式')}>
        {modes.map(({ id, name, description, Icon }) => (
          <button
            key={id}
            type="button"
            role="menuitemradio"
            aria-checked={!control.goal?.active && control.value === id}
            disabled={Boolean(control.disabledReason || control.unavailableModes?.[id])}
            title={control.unavailableModes?.[id]}
            onClick={() => {
              control.onChange(id);
              close();
            }}
          >
            <Icon size={16} aria-hidden />
            <span>
              <b>{name}</b>
              <small>{control.unavailableModes?.[id] ?? description}</small>
            </span>
            {!control.goal?.active && control.value === id ? <Check size={16} aria-hidden /> : null}
          </button>
        ))}
        {control.goal ? (
          <button
            type="button"
            role="menuitemradio"
            aria-checked={control.goal.active}
            disabled={Boolean(control.disabledReason || control.goal.disabledReason)}
            title={control.goal.disabledReason}
            onClick={() => {
              close();
              control.goal!.onSelect();
            }}
          >
            <Target size={16} aria-hidden />
            <span>
              <b>{interfaceCopy('目标')}</b>
              <small>
                {control.goal.disabledReason ??
                  interfaceCopy('写下目标，持续推进直到达成并验证结果')}
              </small>
            </span>
            {control.goal.active ? <Check size={16} aria-hidden /> : null}
          </button>
        ) : null}
      </div>
    </div>
  );
}

export function TaskModeControl({ control }: { control: TaskModeSelection }) {
  useInterfaceLanguage();
  const [open, setOpen] = useState(false);
  useEffect(() => () => setOpen(false), []);
  const trigger = useRef<HTMLButtonElement>(null);
  const selected = modes.find((mode) => mode.id === control.value) ?? modes[2];
  const label = control.goal?.active ? interfaceCopy('目标') : selected.name;
  const Icon = control.goal?.active ? Target : selected.Icon;
  function close() {
    setOpen(false);
    trigger.current?.focus();
  }
  return (
    <Popover
      open={open && !control.disabledReason}
      onOpenChange={setOpen}
      trigger="click"
      placement="topLeft"
      arrow={false}
      content={<TaskModeMenu control={control} onClose={close} autoFocus={open} />}
    >
      <button
        ref={trigger}
        type="button"
        className="task-mode-trigger"
        aria-label={interfaceCopy('任务方式：{{v0}}', { v0: label })}
        aria-haspopup="menu"
        aria-expanded={open}
        title={
          control.disabledReason ??
          (control.goal?.active
            ? interfaceCopy('持续推进直到目标达成，可在目标面板暂停或停止')
            : selected.description)
        }
        disabled={Boolean(control.disabledReason)}
      >
        <Icon size={16} aria-hidden />
        <span>{label}</span>
        <ChevronDown size={14} aria-hidden />
      </button>
    </Popover>
  );
}
