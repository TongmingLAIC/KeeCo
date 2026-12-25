import { useEffect, useId, useState, type ReactNode } from 'react';
import { ChevronDown, ChevronRight } from 'lucide-react';
import {
  SidebarItemButton,
  SidebarSectionButton
} from '@keeco/components/advanced/SidebarNavigation';
import { historySections, type HistoryEntry } from '../plugins/sessionHistory';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import { useMobileForm } from '@keeco/shared/hooks/useMobileForm';
import { sessionTitle } from '@keeco/shared/sessionTitle';
import {
  ActivityIndicator,
  higherPriorityActivity,
  liveSessionActivity,
  useSessionActivities,
  type SessionActivityState
} from './SessionActivityIndicator';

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

export function GroupedHistory<
  T extends HistoryEntry & { id: string; title: string; liveRun?: unknown }
>({
  entries,
  renderEntry,
  activeId,
  id,
  defaultExpanded = false,
  identifySections,
  local
}: {
  entries: T[];
  renderEntry: (entry: T, groupName: string) => ReactNode;
  activeId?: string | null | undefined;
  id?: string;
  /** The phone home list reads at a glance; only the session sidebar collapses. */
  defaultExpanded?: boolean;
  identifySections?: boolean;
  /** Local rows read the live-run roster; rows of another device carry their own run. */
  local?: boolean;
}) {
  const mobile = useMobileForm();
  const activities = useSessionActivities();
  const groupActivity = (rows: T[]) =>
    rows.reduce<SessionActivityState | undefined>((current, entry) => {
      const activity = local
        ? activities.get(entry.id)?.activity
        : liveSessionActivity(entry.liveRun);
      return activity ? higherPriorityActivity(activity, current) : current;
    }, undefined);
  const [toggled, setToggled] = useState<Record<string, boolean>>({});
  const [limits, setLimits] = useState<Record<string, number>>({});
  const sections = historySections(entries, sessionTitle);
  const activeKey = sections
    .flatMap(({ id, groups }) =>
      Array.from(groups, ([groupId, group]) => ({ key: id + ':' + groupId, group }))
    )
    .find(({ group }) => group.entries.some((entry) => entry.id === activeId))?.key;
  useEffect(() => {
    if (activeKey) setToggled((current) => ({ ...current, [activeKey]: true }));
  }, [activeKey, activeId]);
  return sections.map(({ id, title, Icon, OutlineIcon, groups }) => (
    <HistorySection
      key={id}
      {...(identifySections ? { id } : {})}
      title={title()}
      className="sess-history-group"
      defaultExpanded={defaultExpanded}
    >
      {Array.from(groups, ([groupId, group]) => {
        const key = id + ':' + groupId;
        const expanded = toggled[key] ?? mobile;
        const activity = expanded ? undefined : groupActivity(group.entries);
        const Mark = (!mobile && OutlineIcon) || Icon;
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
                title={group.name}
                onClick={() => setToggled((current) => ({ ...current, [key]: !expanded }))}
              >
                <span className="sess-project-tree-mark" aria-hidden>
                  <Mark size={mobile ? 20 : 18} />
                </span>
                <span className="sess-project-title">{group.name}</span>
                {activity ? (
                  <ActivityIndicator activity={activity} />
                ) : (
                  <ChevronDown className="sess-project-disclosure" size={14} aria-hidden />
                )}
              </SidebarItemButton>
            </div>
            {expanded && (
              <div className="sess-project-children">
                <ul>
                  {group.entries
                    .filter((entry, index) => index < limit || entry.id === activeId)
                    .map((entry) => renderEntry(entry, group.name))}
                </ul>
                {group.entries.length > limit && (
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
  ));
}
