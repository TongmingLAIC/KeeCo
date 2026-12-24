import { useId, useState, type ReactNode } from 'react';
import { ChevronDown, ChevronRight } from 'lucide-react';
import {
  SidebarItemButton,
  SidebarSectionButton
} from '@keeco/components/advanced/SidebarNavigation';
import { spectrumIcons } from '@keeco/shared/icons/SpectrumIcon';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import { sessionTitle } from './sessionTitle';

export function historyDateGroups<T extends { updatedAt?: string | undefined }>(entries: T[]) {
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const yesterday = new Date(today);
  yesterday.setDate(yesterday.getDate() - 1);
  const week = new Date(today);
  week.setDate(week.getDate() - 7);
  const values = new Map<string, T[]>();
  for (const entry of entries) {
    const time = new Date(entry.updatedAt ?? '');
    const label =
      time >= today
        ? interfaceCopy('今天')
        : time >= yesterday
          ? interfaceCopy('昨天')
          : time >= week
            ? interfaceCopy('近 7 天')
            : interfaceCopy('更早');
    const rows = values.get(label);
    if (rows) rows.push(entry);
    else values.set(label, [entry]);
  }
  return [...values.entries()];
}

export function HistorySection({
  title,
  children,
  id,
  className,
  actions,
  defaultExpanded = true
}: {
  title: string;
  children: ReactNode;
  id?: string;
  className?: string;
  actions?: ReactNode;
  defaultExpanded?: boolean;
}) {
  const autoId = useId();
  const [expanded, setExpanded] = useState(defaultExpanded);
  return (
    <>
      <div className="sess-project-heading">
        <h2>
          <SidebarSectionButton
            htmlType="button"
            className="sess-section-toggle"
            aria-expanded={expanded}
            aria-controls={id ?? autoId}
            onClick={() => setExpanded(!expanded)}
          >
            {title}
            {expanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
          </SidebarSectionButton>
        </h2>
        {actions}
      </div>
      <section id={id ?? autoId} className={className} aria-label={title} hidden={!expanded}>
        {children}
      </section>
    </>
  );
}

type ScheduledRun = {
  id: string;
  title: string;
  scheduledTaskId?: string | undefined;
  scheduledTaskName?: string | undefined;
  scheduledAt?: string | undefined;
};

export function ScheduledHistory<T extends ScheduledRun>({
  entries,
  renderEntry,
  activeId,
  id,
  defaultExpanded = false
}: {
  entries: T[];
  renderEntry: (entry: T, taskName: string) => ReactNode;
  activeId?: string | null | undefined;
  id?: string;
  /** The phone home list reads at a glance; only the session sidebar collapses. */
  defaultExpanded?: boolean;
}) {
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(new Set());
  const [limits, setLimits] = useState<Record<string, number>>({});
  if (!entries.length) return null;
  const tasks = new Map<string, { name: string; runs: T[] }>();
  for (const entry of entries) {
    const key = entry.scheduledTaskId ?? entry.id;
    const task = tasks.get(key);
    if (task) task.runs.push(entry);
    else tasks.set(key, { name: entry.scheduledTaskName ?? sessionTitle(entry), runs: [entry] });
  }
  return (
    <HistorySection
      {...(id ? { id } : {})}
      title={interfaceCopy('定时任务运行记录')}
      className="sess-history-group sess-scheduled-history"
      defaultExpanded={defaultExpanded}
    >
      {Array.from(tasks, ([key, task]) => {
        task.runs.sort((a, b) => (b.scheduledAt ?? '').localeCompare(a.scheduledAt ?? ''));
        const expanded = !collapsed.has(key);
        const limit = limits[key] ?? 5;
        return (
          <div className="sess-project-tree-item" key={key}>
            <div className="sess-project-tree-row">
              <SidebarItemButton
                kind="disclosure"
                type="text"
                htmlType="button"
                className="sess-project-tree-name"
                aria-expanded={expanded}
                title={task.name}
                onClick={() =>
                  setCollapsed((current) => {
                    const next = new Set(current);
                    if (!next.delete(key)) next.add(key);
                    return next;
                  })
                }
              >
                <span className="sess-project-tree-mark" aria-hidden>
                  <spectrumIcons.calendar size={20} />
                </span>
                <span className="sess-project-title">{task.name}</span>
                <ChevronDown className="sess-project-disclosure" size={14} aria-hidden />
              </SidebarItemButton>
            </div>
            {expanded && (
              <div className="sess-project-children">
                <ul>
                  {task.runs
                    .filter((entry, index) => index < limit || entry.id === activeId)
                    .map((entry) => renderEntry(entry, task.name))}
                </ul>
                {task.runs.length > limit && (
                  <SidebarItemButton
                    kind="pagination"
                    nested
                    htmlType="button"
                    className="sess-text-button sess-history-pagination"
                    onClick={() => setLimits((current) => ({ ...current, [key]: limit + 10 }))}
                  >
                    {interfaceCopy('显示更多')}
                    <ChevronDown size={13} aria-hidden />
                  </SidebarItemButton>
                )}
              </div>
            )}
          </div>
        );
      })}
    </HistorySection>
  );
}
