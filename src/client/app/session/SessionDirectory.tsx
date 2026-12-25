import { sessionHistory, type HistoryEntry } from '../plugins/sessionHistory';
import { useEffect, useId, useState, type ReactNode } from 'react';
import { Link, useLocation } from 'react-router-dom';
import { ChevronDown, MessageSquare, Plus } from 'lucide-react';
import type { NativeAgentSource, ProjectAppearance } from '@keeco/contracts';
import {
  SidebarDirectory,
  SidebarItemButton,
  SidebarLink
} from '@keeco/components/advanced/SidebarNavigation';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { sessionProjects } from '../plugins/sessionProjects';
import { GroupedHistory, HistorySection, historyDateGroups } from './SessionHistoryGroups';
import { MobileSessionRow } from './MobileSessionList';
import { NativeAgentBadge } from '@keeco/components/advanced/NativeAgentBadge';
import { SessionHistoryLabel } from './SessionHistoryLabel';
import { sessionTitle, sessionTooltip } from '@keeco/shared/sessionTitle';
import { mobileSessionTime } from '@keeco/shared/mobileSessionTime';
import { useMobileForm } from '@keeco/shared/hooks/useMobileForm';
import {
  ActivityIndicator,
  higherPriorityActivity,
  liveSessionActivity,
  SessionActivityIndicator,
  type SessionActivityState
} from './SessionActivityIndicator';
import './SessionDirectory.css';

export interface DirectoryProject {
  id: string;
  name: string;
  appearance?: ProjectAppearance | undefined;
  action?: ReactNode;
  createHref?: string | undefined;
  summary?: ReactNode;
}
export interface DirectoryRow extends HistoryEntry {
  id: string;
  title: string;
  href: string;
  project?: DirectoryProject | undefined;
  updatedAt?: string | undefined;
  liveRun?: unknown;
  readOnly?: boolean;
  active?: boolean;
  externalAgent?: NativeAgentSource | undefined;
  lifecycle?: string | undefined;
}

export function SessionDirectory({
  rows,
  projects = [],
  local = false,
  home = false,
  actions,
  beforeNavigate
}: {
  rows: DirectoryRow[];
  projects?: DirectoryProject[];
  local?: boolean;
  home?: boolean;
  actions?: ReactNode;
  beforeNavigate?: (() => boolean) | undefined;
}) {
  useInterfaceLanguage();
  const sidebar = !useMobileForm() && !home;
  const location = useLocation();
  const grouped = new Map<string, { project: DirectoryProject; sessions: DirectoryRow[] }>();
  for (const project of projects) grouped.set(project.id, { project, sessions: [] });
  const ungrouped: DirectoryRow[] = [];
  const sections: DirectoryRow[] = [];
  for (const row of rows) {
    if (row.project) {
      const bucket = grouped.get(row.project.id);
      if (bucket) bucket.sessions.push(row);
      else grouped.set(row.project.id, { project: row.project, sessions: [row] });
    } else if (sessionHistory(row)?.grouped) sections.push(row);
    else ungrouped.push(row);
  }
  const renderSession = (session: DirectoryRow, groupName?: string) => {
    const activity = liveSessionActivity(session.liveRun);
    const title = sessionTitle(session);
    const nested = Boolean(session.project || groupName);
    const avatar = (session.externalAgent || (sidebar && !groupName)) && (
      <NativeAgentBadge iconOnly fallback="keeco" source={session.externalAgent} />
    );
    const time =
      home &&
      !sessionHistory(session)?.timestamp &&
      session.updatedAt &&
      mobileSessionTime(session.updatedAt, { groupedByDate: !nested });
    const link = (
      <SidebarLink
        kind={home ? 'mobile' : 'entry'}
        className="sess-history-entry"
        nested={nested}
        title={sessionTooltip(session)}
        aria-current={session.active ? 'page' : undefined}
        to={session.href}
        state={home ? { sessionReturnTo: location.pathname + location.search } : undefined}
        onClick={(event) => {
          if (beforeNavigate?.() === false) event.preventDefault();
        }}
      >
        {sidebar ? avatar : !nested && <MessageSquare size={15} aria-hidden />}
        <SessionHistoryLabel
          session={session}
          timeOnly={title === groupName}
          groupedByDate={!nested}
        />
        {time && (
          <small>
            <time dateTime={session.updatedAt}>{time}</time>
          </small>
        )}
        {session.readOnly && <small>{interfaceCopy('只读')}</small>}
        {/* The desktop session rows render the external agent badge and the
            archive marker; the directory rows must not drop them. */}
        {!sidebar && avatar}
        {session.lifecycle === 'archived' && <small>{interfaceCopy('归档')}</small>}
        {local ? (
          <SessionActivityIndicator sessionId={session.id} />
        ) : (
          activity && <ActivityIndicator activity={activity} />
        )}
      </SidebarLink>
    );
    return (
      <li key={session.href}>
        {local && home ? <MobileSessionRow id={session.id}>{link}</MobileSessionRow> : link}
      </li>
    );
  };
  const recentsOnly = home && !grouped.size && !sections.length;
  return (
    <SidebarDirectory className="session-directory" density={home ? 'touch' : undefined}>
      {!recentsOnly && (grouped.size > 0 || actions) && (
        <HistorySection
          title={interfaceCopy('项目与会话')}
          className="sess-history-group"
          actions={actions}
        >
          {Array.from(grouped, ([id, { project, sessions }]) => (
            <DirectoryProjectGroup
              key={id}
              project={project}
              sessions={sessions}
              initiallyExpanded={home && (sessions.length > 0 || !!project.summary)}
              current={sessions.find((s) => s.active)?.id}
              beforeNavigate={beforeNavigate}
            >
              {sessions.map((row) => renderSession(row))}
            </DirectoryProjectGroup>
          ))}
        </HistorySection>
      )}
      <GroupedHistory
        local={local}
        entries={sections}
        activeId={sections.find((s) => s.active)?.id}
        renderEntry={renderSession}
        defaultExpanded
      />
      {(ungrouped.length > 0 || (recentsOnly && actions)) && (
        <HistorySection
          title={interfaceCopy(recentsOnly ? '最近会话' : '未归入项目')}
          className="sess-history-list"
          actions={recentsOnly ? actions : undefined}
        >
          {historyDateGroups(ungrouped).map(([label, entries]) => (
            <section className="sess-history-group" key={label}>
              <h2>{label}</h2>
              <ul>{entries.map((row) => renderSession(row))}</ul>
            </section>
          ))}
        </HistorySection>
      )}
    </SidebarDirectory>
  );
}

function DirectoryProjectGroup({
  project,
  sessions,
  initiallyExpanded,
  current,
  beforeNavigate,
  children
}: {
  project: DirectoryProject;
  sessions: DirectoryRow[];
  initiallyExpanded: boolean;
  current: string | undefined;
  beforeNavigate?: (() => boolean) | undefined;
  children: ReactNode;
}) {
  const id = useId();
  const [expanded, setExpanded] = useState(initiallyExpanded || Boolean(current));
  useEffect(() => {
    if (current) setExpanded(true);
  }, [current]);
  const activity =
    !expanded &&
    sessions.reduce<SessionActivityState | undefined>((previous, session) => {
      const state = liveSessionActivity(session.liveRun);
      return state ? higherPriorityActivity(state, previous) : previous;
    }, undefined);
  return (
    <div className="sess-project-tree-item">
      <div className="sess-project-tree-row">
        <SidebarItemButton
          kind="disclosure"
          type="text"
          className="sess-project-tree-name"
          aria-expanded={expanded}
          aria-controls={id}
          aria-label={project.name}
          title={project.name}
          aria-describedby={activity ? `${id}-activity` : undefined}
          onClick={() => setExpanded(!expanded)}
        >
          <span className="sess-project-tree-mark">
            {sessionProjects && (
              <sessionProjects.Mark
                {...(project.appearance ? { appearance: project.appearance } : {})}
                size={18}
                state={expanded ? 'expanded' : 'collapsed'}
              />
            )}
          </span>
          <span className="sess-project-title">{project.name}</span>
          {activity ? (
            <ActivityIndicator id={`${id}-activity`} activity={activity} />
          ) : (
            <ChevronDown className="sess-project-disclosure" size={14} aria-hidden />
          )}
        </SidebarItemButton>
        {project.createHref && (
          <Link
            to={project.createHref}
            className="session-directory-create"
            aria-label={interfaceCopy('在 {{v0}} 中新建会话', { v0: project.name })}
            onClick={(event) => {
              if (beforeNavigate?.() === false) event.preventDefault();
            }}
          >
            <Plus size={18} aria-hidden />
          </Link>
        )}
        {project.action}
      </div>
      <div className="sess-project-children" id={id} hidden={!expanded}>
        {sessions.length > 0 && <ul>{children}</ul>}
        {!sessions.length && !project.summary && (
          <span className="sess-project-empty">{interfaceCopy('还没有项目会话')}</span>
        )}
        {project.summary}
      </div>
    </div>
  );
}
