import type { ComponentType, ReactNode } from 'react';
import { useLocation } from 'react-router-dom';
import type { PeerSessionDirectoryGroup, PeerSessionProject } from '@keeco/contracts';
import { peerSessionReadOnly } from './peerSessionPresentation';

export interface DirectoryHost {
  remoteSessionLink(target: {
    pairingId: string;
    deviceId: string;
    grantId: string;
    sessionId: string;
  }): string;
  peerHomePath(deviceId: string): string;
  Directory: ComponentType<{
    rows: Array<
      PeerSessionDirectoryGroup['sessions'][number] & {
        href: string;
        active: boolean;
        readOnly: boolean;
      }
    >;
    home: boolean;
    projects: Array<PeerSessionProject & { createHref?: string | undefined }>;
    actions?: ReactNode;
    beforeNavigate?: (() => boolean) | undefined;
  }>;
}

export function RemoteSessionList({
  host: { Directory, remoteSessionLink, peerHomePath },
  group,
  home = false,
  actions,
  beforeNavigate
}: {
  host: DirectoryHost;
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
    <Directory
      key={group.deviceId}
      rows={rows}
      home={home}
      projects={group.projects?.map(projectEntry) ?? []}
      actions={actions}
      beforeNavigate={beforeNavigate}
    />
  );
}
