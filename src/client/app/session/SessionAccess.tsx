import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { createContext, useContext, useMemo, type ReactNode } from 'react';
import { useLocation, useParams } from 'react-router-dom';
import * as local from './sessionApi';
import * as submissions from './submission';
import {
  resolveSessionTransport,
  remoteSessionKey,
  type SessionClient,
  type RemoteSessionTarget
} from '../plugins/sessionTransport';

export {
  createRemoteSessionApi,
  remoteSessionLink,
  remoteSessionKey,
  type SessionClient,
  type RemoteSessionTarget
} from '../plugins/sessionTransport';
const Context = createContext<{ api: SessionClient; target: RemoteSessionTarget | null } | null>(
  null
);
export function useSessionApi(): SessionClient {
  return useContext(Context)?.api ?? local;
}
export function useSessionSubmission() {
  const scoped = useContext(Context);
  return useMemo(
    () => (scoped?.target ? submissions.createSessionSubmission(scoped.api) : submissions),
    [scoped]
  );
}
export function useRemoteSession() {
  return useContext(Context)?.target ?? null;
}

export function SessionAccessProvider({ children }: { children: ReactNode }) {
  const location = useLocation();
  const params = useParams();
  const value = useMemo(
    () => resolveSessionTransport(location.search, params.sessionId ?? params.id),
    [location.search, params.sessionId, params.id]
  );
  if ('error' in value)
    return (
      <StatusNotice as="p" tone="error" role="alert">
        {value.error}
      </StatusNotice>
    );
  return (
    <Context.Provider value={value}>
      <div
        className="sess-access-root"
        style={{ display: 'contents' }}
        key={value.target ? remoteSessionKey(value.target) : 'local'}
      >
        {children}
      </div>
    </Context.Provider>
  );
}
