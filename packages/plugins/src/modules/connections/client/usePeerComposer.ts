import { usePeerSessionDirectory } from './usePeerSessionDirectory';
export function usePeerComposer(
  remoteSession: { grantId: string; pairingId: string; deviceId: string } | null,
  showActions: boolean
) {
  const ownerSession = remoteSession && remoteSession.grantId === remoteSession.pairingId;
  const createDirectory = usePeerSessionDirectory(
    0,
    ownerSession || showActions ? remoteSession?.deviceId : undefined,
    true
  );
  const remoteComposer =
    ownerSession && !createDirectory.isError
      ? createDirectory.data?.groups.find(
          (group) =>
            group.deviceId === remoteSession.deviceId &&
            (group.createPairingId ?? group.pairingId) === remoteSession.pairingId &&
            !group.refreshFailed &&
            group.state === 'available' &&
            group.sessionsState !== 'unavailable'
        )?.composer
      : undefined;
  const canCreateOnDevice =
    remoteSession &&
    !createDirectory.isError &&
    createDirectory.data?.groups.some(
      (group) =>
        group.deviceId === remoteSession.deviceId &&
        group.state === 'available' &&
        group.sessionsState !== 'unavailable' &&
        group.canCreateSession
    );

  return { remoteComposer, canCreateOnDevice };
}
