/** One row of capsules floating over the end of the transcript, above the composer.
 * Each capsule is a summary; its popover holds the detail. */
import { useCallback, useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react';
import { Check, ChevronRight, ListChecks, ListTree, Loader2 } from 'lucide-react';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { Button, ListItemButton } from '@keeco/components/basic';
import { PickerPopover, PickerPopoverDialog } from '@keeco/components/basic/PickerPopover';
import { AgentFace, AgentFaceStack } from './AgentFace';
import { memberStatusLabel, type MemberActivityRow } from './CollaborationActivity';
import { LiveElapsed, elapsedLabel } from './LiveActivity';
import { activityStatus, taskRows, type PlanStatus } from './sessionStatusModel';
import type { CollaborationTask } from './collaborationTasks';
import './SessionStatusRow.css';

type CapsuleId = 'plan' | 'activity';

const PLAN_LABEL = {
  running: '进行中',
  pending: '待处理',
  completed: '已完成',
  incomplete: '未完成'
} as const;
const ACTIVITY_LABEL = {
  running: '运行中',
  failed: '失败',
  waiting: '待处理',
  stopped: '已停止',
  completed: '已完成'
} as const;
const STEP_LABEL = { completed: '已完成', in_progress: '进行中', pending: '待处理' } as const;

const NO_ROWS: readonly MemberActivityRow[] = [];
const NO_TASKS: readonly CollaborationTask[] = [];

interface CapsuleProps {
  id: CapsuleId;
  /** What the capsule is about, for the dialog name and the spoken label. */
  name: string;
  label: string;
  secondary: string;
  icon: ReactNode;
  open: CapsuleId | null;
  setOpen: (id: CapsuleId | null) => void;
  /** The popover content; it marks its first row with the ref it is given. */
  dialog: (first: (row: HTMLButtonElement | null) => void) => ReactNode;
}

function Capsule({ id, name, label, secondary, icon, open, setOpen, dialog }: CapsuleProps) {
  const dialogId = useId();
  const trigger = useRef<HTMLButtonElement | HTMLAnchorElement>(null);
  const first = useRef<HTMLButtonElement>(null);
  // Focus follows only a keyboard opening; a click leaves focus on the capsule.
  const focusList = useRef(false);
  const isOpen = open === id;
  const focusFirstRow = useCallback(() => {
    const row = first.current;
    if (row && focusList.current) {
      row.focus();
      focusList.current = row.ownerDocument.activeElement !== row;
    }
  }, []);
  // A row that mounts after the opening transition still receives that focus.
  const attachFirst = useCallback(
    (row: HTMLButtonElement | null) => {
      first.current = row;
      focusFirstRow();
    },
    [focusFirstRow]
  );
  return (
    <PickerPopover
      open={isOpen}
      onOpenChange={(visible) => {
        if (!visible) focusList.current = false;
        setOpen(visible ? id : null);
      }}
      trigger="click"
      placement="topLeft"
      overlaySize="standard"
      destroyOnHidden
      afterOpenChange={(visible) => {
        if (visible) focusFirstRow();
      }}
      content={
        <PickerPopoverDialog
          id={dialogId}
          className="sess-status-dialog"
          aria-label={name}
          onDismiss={() => {
            setOpen(null);
            trigger.current?.focus();
          }}
        >
          {dialog(attachFirst)}
        </PickerPopoverDialog>
      }
    >
      <Button
        ref={trigger}
        size="small"
        shape="round"
        variant="outlined"
        className="sess-status-capsule"
        aria-label={`${name} · ${label} · ${secondary}`}
        aria-expanded={isOpen}
        aria-haspopup="dialog"
        aria-controls={isOpen ? dialogId : undefined}
        onKeyDown={(event) => {
          if (event.key === 'Escape') setOpen(null);
          if (['ArrowDown', 'Enter', ' '].includes(event.key)) {
            event.preventDefault();
            if (isOpen) first.current?.focus();
            else {
              focusList.current = true;
              setOpen(id);
            }
          }
        }}
      >
        <span className="sess-status-capsule-body">
          <span className="sess-status-capsule-icon">{icon}</span>
          <span>{label}</span>
          <span className="sess-status-capsule-count">{secondary}</span>
        </span>
      </Button>
    </PickerPopover>
  );
}

function PlanSteps({ plan }: { plan: PlanStatus }) {
  // Opening the detail lands on the step being worked, wherever it sits in the list.
  const current = useRef<HTMLLIElement>(null);
  useEffect(() => {
    current.current?.scrollIntoView?.({ block: 'nearest' });
  }, []);
  return (
    <>
      {plan.objective ? <p className="sess-plan-objective">{plan.objective}</p> : null}
      <ol className="sess-plan-steps">
        {plan.steps.map((step, index) => {
          const state =
            step.status === 'completed' || step.status === 'in_progress' ? step.status : 'pending';
          return (
            <li key={index} data-status={state} ref={state === 'in_progress' ? current : undefined}>
              <span className="sess-plan-mark" aria-hidden>
                {state === 'completed' ? (
                  <Check size={11} strokeWidth={2.5} />
                ) : state === 'in_progress' && plan.live ? (
                  <Loader2 size={11} strokeWidth={2.5} className="sess-spinner" />
                ) : null}
              </span>
              <span className="sess-sr-only">{STEP_LABEL[state]}</span>
              <span className="sess-plan-text">{step.text}</span>
            </li>
          );
        })}
      </ol>
    </>
  );
}

/** A working member ticks; a finished assignment shows how long it took.
 *  A delegation with no recorded start has no time to show. */
function memberTime(row: MemberActivityRow): ReactNode {
  if (row.startedAt === undefined) return null;
  if (row.endedAt === undefined) return <LiveElapsed startedAt={row.startedAt} />;
  return elapsedLabel(row.endedAt - row.startedAt);
}

function MemberRows({
  rows,
  taskCount,
  first,
  onOpenMember,
  onOpenTasks,
  onLoadOlder,
  setOpen
}: {
  rows: readonly MemberActivityRow[];
  /** Every delegation in the session; the tab lists them all with their prerequisites. */
  taskCount: number;
  first: (row: HTMLButtonElement | null) => void;
  onOpenMember: (key: string, name: string) => void;
  onOpenTasks: () => void;
  onLoadOlder?: (() => void) | undefined;
  setOpen: (id: CapsuleId | null) => void;
}) {
  // A task without an agent member has no conversation to open; it only reports its state.
  const firstMember = rows.findIndex((row) => row.name);
  return (
    <>
      <ul className="sess-status-members">
        {rows.map((row, index) => {
          const time = memberTime(row);
          const meta = (
            <span className="sess-status-member-meta">
              {row.name ? (
                <>
                  <span>{row.name}</span>
                  <span aria-hidden> · </span>
                </>
              ) : null}
              <span>{memberStatusLabel(row.status)}</span>
              {time ? (
                <>
                  <span aria-hidden> · </span>
                  <span>{time}</span>
                </>
              ) : null}
            </span>
          );
          return (
            <li key={row.key}>
              {row.name ? (
                <ListItemButton
                  variant="navigation"
                  ref={index === firstMember ? first : undefined}
                  className="sess-status-member"
                  aria-label={interfaceCopy('查看{{v0}}的会话', { v0: row.name })}
                  title={`${row.name} · ${row.source}`}
                  onClick={() => {
                    setOpen(null);
                    onOpenMember(row.key, row.name);
                  }}
                >
                  <span className="sess-status-member-body">
                    <AgentFace name={row.name} status={row.status} />
                    <span className="sess-status-member-text">
                      <span className="sess-status-member-task">{row.task || row.name}</span>
                      {meta}
                    </span>
                  </span>
                </ListItemButton>
              ) : (
                <div className="sess-status-task">
                  <span className="sess-status-member-body">
                    <span className="sess-status-more-icon">
                      <ListTree size={16} aria-hidden />
                    </span>
                    <span className="sess-status-member-text">
                      <span className="sess-status-member-task">{row.task}</span>
                      {meta}
                    </span>
                  </span>
                </div>
              )}
            </li>
          );
        })}
      </ul>
      {taskCount > 0 ? (
        <div className="sess-status-more">
          <ListItemButton
            variant="navigation"
            onClick={() => {
              setOpen(null);
              onOpenTasks();
            }}
          >
            <span className="sess-status-member-body">
              <span className="sess-status-more-icon">
                <ListTree size={16} aria-hidden />
              </span>
              <span className="sess-status-member-text">{interfaceCopy('协作任务')}</span>
              <span className="sess-status-capsule-count">{taskCount}</span>
              <ChevronRight size={14} aria-hidden />
            </span>
          </ListItemButton>
        </div>
      ) : null}
      {onLoadOlder ? (
        <Button size="small" onClick={onLoadOlder}>
          {interfaceCopy('加载更早记录')}
        </Button>
      ) : null}
    </>
  );
}

/** Summaries of long work in this session: the current checklist and the collaborating members.
 * The same row stays above the composer while the timeline scrolls underneath it. */
export function SessionStatusRow({
  plan,
  members,
  tasks,
  taskCount = 0,
  onOpenMember,
  onOpenTasks,
  onLoadOlder
}: {
  plan: PlanStatus | null | undefined;
  /** `undefined` while member conversations cannot be opened, as in a revoked session. */
  members: readonly MemberActivityRow[] | null | undefined;
  /** Delegations that are not agent members; they count as work without a face. */
  tasks: readonly CollaborationTask[] | undefined;
  /** Every delegation, members included; it decides whether the task tab can be reached. */
  taskCount?: number;
  onOpenMember: (key: string, name: string) => void;
  onOpenTasks: () => void;
  onLoadOlder?: (() => void) | undefined;
}) {
  useInterfaceLanguage();
  const [open, setOpen] = useState<CapsuleId | null>(null);
  const rows = useMemo(
    () => [...(members ?? NO_ROWS), ...taskRows(tasks ?? NO_TASKS)],
    [members, tasks]
  );
  const activity = useMemo(() => activityStatus(rows), [rows]);
  if (!plan && !activity) return null;
  return (
    <div className="sess-status-row" role="group" aria-label={interfaceCopy('会话状态')}>
      {plan ? (
        <Capsule
          id="plan"
          name={interfaceCopy('计划')}
          label={interfaceCopy(PLAN_LABEL[plan.state])}
          secondary={`${plan.done}/${plan.total}`}
          icon={<ListChecks size={15} aria-hidden />}
          open={open}
          setOpen={setOpen}
          dialog={() => <PlanSteps plan={plan} />}
        />
      ) : null}
      {activity ? (
        <Capsule
          id="activity"
          name={interfaceCopy('协作活动')}
          label={interfaceCopy(ACTIVITY_LABEL[activity.state])}
          secondary={String(activity.count)}
          icon={
            activity.faces.length ? (
              <AgentFaceStack rows={activity.faces} />
            ) : (
              <ListTree size={15} aria-hidden />
            )
          }
          open={open}
          setOpen={setOpen}
          dialog={(first) => (
            <MemberRows
              rows={rows}
              taskCount={taskCount}
              first={first}
              onOpenMember={onOpenMember}
              onOpenTasks={onOpenTasks}
              onLoadOlder={onLoadOlder}
              setOpen={setOpen}
            />
          )}
        />
      ) : null}
    </div>
  );
}
