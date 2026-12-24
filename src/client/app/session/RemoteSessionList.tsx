import type { ReactNode } from 'react';
import { useLocation } from 'react-router-dom';
import type { PeerSessionDirectoryGroup } from '@keeco/contracts';
import { peerSessionReadOnly } from '@keeco/plugins/connections/client/peerSessionPresentation';
import { remoteSessionLink } from './SessionAccess';
import { SessionDirectory } from './SessionDirectory';
import { peerHomePath } from '../desktop/isDesktopHome';

export function RemoteSessionList({
  group,
  home = false,
  actions,
  beforeNavigate
}: {
  group: PeerSessionDirectoryGroup;
  home?: boolean;
  actions?: ReactNode;
  beforeNavigate?: (() => boolean) | undefined;
}) {
  const location = useLocation();
  const query = new URLSearchParams(location.search);
  const projectEntry = (project: NonNullable<PeerSessionDirectoryGroup['projects']>[number]) => ({
    ...project,
    createHref:
      home && group.canCreateSession && group.composer?.projectCreation && !query.has('homeProject')
        ? peerHomePath(group.deviceId) + '&homeProject=' + encodeURIComponent(project.id)
        : undefined
  });
  const rows = group.sessions.map((session) => {
    const pairingId = session.pairingId ?? group.pairingId;
    return {
      ...session,
      lifecycle:
        session.lifecycle === 'open' || session.lifecycle === 'active'
          ? (session.lifecycle as 'open' | 'active')
          : session.lifecycle === 'archived' || session.lifecycle === 'tombstoned'
            ? (session.lifecycle as 'archived' | 'tombstoned')
            : undefined,
      project: session.project && projectEntry(session.project),
      href: remoteSessionLink({
        pairingId,
        deviceId: group.deviceId,
        grantId: session.grantId,
        sessionId: session.id
      }),
      active:
        location.pathname === `/session/${session.id}` &&
        query.get('device') === group.deviceId &&
        query.get('grant') === session.grantId &&
        query.get('pairing') === pairingId,
      readOnly: peerSessionReadOnly(session.actions)
    };
  });
  return (
    <SessionDirectory
      key={group.deviceId}
      rows={rows}
      home={home}
      projects={group.projects?.map(projectEntry) ?? []}
      actions={actions}
      beforeNavigate={beforeNavigate}
    />
  );
}
