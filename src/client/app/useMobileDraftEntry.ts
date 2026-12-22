import { createContext, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import type { MobileDraftDestination } from '@keeco/contracts/mobile-device';
import {
  getSessionGeneration,
  isSessionAttemptPending,
  onSessionChange
} from '@keeco/shared/api/session';
import type { AuthUser } from '@keeco/shared/auth';
import { isLocalOwner } from '@keeco/shared/auth/subject';
import { hostCapability } from '@keeco/shared/host/hostCapabilities';
import { listenForMobileSystemEntry } from './mobileSystemEntry';

type DraftEntry = {
  ownerId: string;
  take: () => MobileDraftDestination | undefined;
};
export const MobileDraftEntryContext = createContext<DraftEntry | undefined>(undefined);

// A system entry has no draft, URI or attachment authority. Only the visible personal
// composer may claim it once, after the session and the native picker are ready.
export function useMobileDraftEntry(user?: AuthUser) {
  const { ownerId, id, tenantId, deviceId } = isLocalOwner(user) ? user : {};
  const generation = useSyncExternalStore(onSessionChange, getSessionGeneration);
  const navigate = useNavigate();
  const location = useLocation();
  const atHome = location.pathname === '/' && !location.search && !location.state;
  const home = useRef({ atHome, navigate });
  const [request, setRequest] = useState<DraftEntry>();
  const active = useRef<DraftEntry | undefined>(undefined);
  useLayoutEffect(() => {
    if (home.current.atHome && !atHome) {
      active.current = undefined;
      setRequest(undefined);
    }
    home.current = { atHome, navigate };
  }, [atHome, navigate]);
  useLayoutEffect(() => {
    if (!ownerId || !id || !tenantId || !hostCapability('mobileRuntime')) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const clear = () => {
      clearTimeout(timer);
      active.current = undefined;
      setRequest(undefined);
    };
    const ready = () =>
      !document.hidden && !isSessionAttemptPending() && generation === getSessionGeneration();
    const hide = () => {
      if (document.hidden) clear();
    };
    const stop = listenForMobileSystemEntry(
      (path) => {
        clear();
        void home.current.navigate(path);
      },
      (destination) => {
        if (!ready()) return false;
        clear();
        const expires = Date.now() + 15000;
        const entry: DraftEntry = {
          ownerId,
          take: () => {
            if (
              active.current !== entry ||
              !home.current.atHome ||
              !ready() ||
              Date.now() >= expires
            )
              return;
            clear();
            return destination;
          }
        };
        active.current = entry;
        timer = setTimeout(clear, 15000);
        setRequest(entry);
        if (!home.current.atHome) void home.current.navigate('/');
        return true;
      }
    );
    document.addEventListener('visibilitychange', hide);
    return () => {
      stop();
      clear();
      document.removeEventListener('visibilitychange', hide);
    };
  }, [ownerId, id, tenantId, deviceId, generation]);
  return atHome && request?.ownerId === ownerId ? request : undefined;
}
