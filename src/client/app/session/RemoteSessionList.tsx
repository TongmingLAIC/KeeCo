import { useEffect, useId, useState, type ReactNode } from 'react';
import { useLocation } from 'react-router-dom';
import type { PeerSessionDirectoryGroup } from '@keeco/contracts';
import { SidebarItemButton, SidebarLink } from '@keeco/components/advanced/SidebarNavigation';
import { peerSessionReadOnly } from '@keeco/plugins/connections/client/peerSessionPresentation';
import { ProjectIcon } from '@keeco/shared/icons/ProjectIcon';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { NativeAgentBadge } from '../permissions/NativeAgentBadge';
import { remoteSessionLink } from './SessionAccess';
import {
  ActivityIndicator,
  higherPriorityActivity,
  liveSessionActivity,
  type SessionActivityState
} from './SessionActivityIndicator';

type SessionRow = PeerSessionDirectoryGroup['sessions'][number];

export function RemoteSessionList({
  group,
  home = false,
  beforeNavigate
}: {
  group: PeerSessionDirectoryGroup;
  home?: boolean;
  beforeNavigate?: (() => boolean) | undefined;
}) {
  useInterfaceLanguage();
  const location = useLocation();
  const query = new URLSearchParams(location.search);
  const active =
    query.get('device') === group.deviceId
      ? group.sessions.find(
          (session) =>
            location.pathname === `/session/${session.id}` &&
            query.get('grant') === session.grantId &&
            query.get('pairing') === (session.pairingId ?? group.pairingId)
        )
      : undefined;
  const projects = new Map<string, { name: string; sessions: SessionRow[] }>();
  const ungrouped: SessionRow[] = [];
  for (const session of group.sessions) {
    if (session.project) {
      const { id, name } = session.project;
      const project = projects.get(id);
      if (project) project.sessions.push(session);
      else projects.set(id, { name, sessions: [session] });
    } else {
      ungrouped.push(session);
    }
  }

  const renderSession = (session: SessionRow) => {
    const activity = liveSessionActivity(session.liveRun);
    return (
      <li key={`${session.id}:${session.grantId}`}>
        <SidebarLink
          className="sess-history-entry"
          nested={Boolean(session.project)}
          aria-current={session === active ? 'page' : undefined}
          to={remoteSessionLink({
            pairingId: session.pairingId ?? group.pairingId,
            deviceId: group.deviceId,
            grantId: session.grantId,
            sessionId: session.id
          })}
          state={home ? { sessionReturnTo: location.pathname + location.search } : undefined}
          onClick={(event) => {
            if (beforeNavigate?.() === false) event.preventDefault();
          }}
        >
          {!home && <NativeAgentBadge iconOnly source={undefined} fallback="agent" />}
          <span>{session.title || interfaceCopy('新会话')}</span>
          {peerSessionReadOnly(session.actions) && <small>{interfaceCopy('只读')}</small>}
          {activity && <ActivityIndicator activity={activity} />}
        </SidebarLink>
      </li>
    );
  };

  return (
    <div className="sess-history-group">
      {Array.from(projects, ([id, project]) => (
        <RemoteProjectGroup
          key={`${group.deviceId}:${id}`}
          name={project.name}
          sessions={project.sessions}
          initiallyExpanded={home}
          current={active?.project?.id === id ? active.id : undefined}
        >
          {project.sessions.map(renderSession)}
        </RemoteProjectGroup>
      ))}
      {ungrouped.length > 0 && (
        <>
          {projects.size > 0 && (
            <h3 className="sess-project-subheading">{interfaceCopy('未归入项目')}</h3>
          )}
          <ul>{ungrouped.map(renderSession)}</ul>
        </>
      )}
    </div>
  );
}

function RemoteProjectGroup({
  name,
  sessions,
  initiallyExpanded,
  current,
  children
}: {
  name: string;
  sessions: SessionRow[];
  initiallyExpanded: boolean;
  current: string | undefined;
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
          aria-label={name}
          aria-describedby={activity ? `${id}-activity` : undefined}
          onClick={() => setExpanded(!expanded)}
        >
          <ProjectIcon size={15} state={expanded ? 'expanded' : 'collapsed'} />
          <span className="sess-project-title">{name}</span>
          {activity && <ActivityIndicator id={`${id}-activity`} activity={activity} />}
        </SidebarItemButton>
      </div>
      <div className="sess-project-children" id={id} hidden={!expanded}>
        <ul>{children}</ul>
      </div>
    </div>
  );
}
