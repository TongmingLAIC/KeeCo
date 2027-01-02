import type { RemoteSessionTarget } from './SessionAccess';
import type { SessionViewState } from './sessionReducer';
import type { SessionView } from './types';

type Action = NonNullable<SessionView['remoteAccess']>['actions'][number];

/** A retained snapshot is useful for reading, but cannot authorize a write during recovery. */
export function liveRemoteActions(
  target: RemoteSessionTarget | null,
  state: Pick<SessionViewState, 'status' | 'connection' | 'needsResync' | 'error'> & {
    session: Pick<SessionView, 'id' | 'remoteAccess'> | null;
  }
): readonly Action[] {
  const access = state.session?.remoteAccess;
  if (
    !target ||
    !access ||
    state.status !== 'ready' ||
    state.error !== undefined ||
    state.connection !== 'live' ||
    state.needsResync ||
    state.session?.id !== target.sessionId ||
    access.deviceId !== target.deviceId ||
    !access.actions.includes('read')
  )
    return [];
  return access.actions;
}
