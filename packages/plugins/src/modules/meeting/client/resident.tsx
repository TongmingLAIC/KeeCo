import { authSubjectId } from '@keeco/shared/auth/subject';
import {
  createContext,
  memo,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode
} from 'react';
import { useAuth } from '@keeco/shared/auth';
import {
  unfinishedMeeting,
  useUnifiedMeeting as useMeetingOwner,
  type UnifiedMeeting
} from './useUnifiedMeeting';

type Entry = { sessionId: string; consumers: number; value?: UnifiedMeeting };
const needsAttention = (value: UnifiedMeeting | undefined) =>
  value?.record?.status !== 'ended' &&
  (!!value?.startError || (value?.record?.status === 'interrupted' && !!value.error));

// Only browser resource ownership lives here. Session facts and IDs remain server-owned.
class MeetingOwners {
  entries = new Map<string, Entry>();
  listeners = new Set<() => void>();
  revision = 0;
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };
  snapshot = () => this.revision;
  changed = () => {
    this.revision++;
    this.listeners.forEach((listener) => listener());
  };
  retain(sessionId: string) {
    let entry = this.entries.get(sessionId);
    if (!entry) {
      entry = { sessionId, consumers: 0 };
      this.entries.set(sessionId, entry);
    }
    entry.consumers++;
    this.changed();
    return () => {
      entry.consumers--;
      this.prune(entry);
    };
  }
  publish(entry: Entry, value: UnifiedMeeting) {
    entry.value = value;
    this.changed();
    this.prune(entry);
  }
  private prune(entry: Entry) {
    // StrictMode and route handoffs can release and reacquire in the same commit.
    queueMicrotask(() => {
      if (
        !entry.consumers &&
        !entry.value?.blocked &&
        !needsAttention(entry.value) &&
        this.entries.get(entry.sessionId) === entry
      ) {
        this.entries.delete(entry.sessionId);
        this.changed();
      }
    });
  }
}
const Owners = createContext<{ store: MeetingOwners; subjectId: string } | null>(null);

/** Each activated plugin generation owns its resident captures and account scopes. */
export class MeetingRuntimeScopes {
  private scopes = new Map<string, { store: MeetingOwners; subjectId: string }>();
  get(subjectId: string, actor: string) {
    let scope = this.scopes.get(actor);
    if (!scope) {
      scope = { store: new MeetingOwners(), subjectId };
      this.scopes.set(actor, scope);
    }
    return scope;
  }
}

const MeetingOwner = memo(function MeetingOwner({
  store,
  entry,
  subjectId
}: {
  store: MeetingOwners;
  entry: Entry;
  subjectId: string;
}) {
  const value = useMeetingOwner(entry.sessionId, subjectId, false);
  useLayoutEffect(() => store.publish(entry, value), [store, entry, value]);
  return null;
});

function OwnedMeetings({
  subjectId,
  store,
  children
}: {
  subjectId: string;
  store: MeetingOwners;
  children: ReactNode;
}) {
  const [context] = useState(() => ({ store, subjectId }));
  useSyncExternalStore(store.subscribe, store.snapshot);
  return (
    <Owners.Provider value={context}>
      {[...store.entries.values()].map((entry) => (
        <MeetingOwner key={entry.sessionId} store={store} entry={entry} subjectId={subjectId} />
      ))}
      {children}
    </Owners.Provider>
  );
}

export function MeetingRuntimeProvider({
  children,
  runtime,
  resident = true
}: {
  children?: ReactNode;
  runtime?: MeetingRuntimeScopes;
  resident?: boolean;
}) {
  const { user } = useAuth();
  const subjectId = authSubjectId(user);
  const [local] = useState(() => new MeetingRuntimeScopes());
  if (!user || !subjectId) return children;
  const actor = `${subjectId}:${user.tenantId}:${user.id}`;
  const scope = (runtime ?? local).get(subjectId, actor);
  return resident ? (
    <OwnedMeetings key={actor} subjectId={subjectId} store={scope.store}>
      {children}
    </OwnedMeetings>
  ) : (
    <Owners.Provider value={scope}>{children}</Owners.Provider>
  );
}

const noSubscribe = () => () => {};
const noSnapshot = () => undefined;

export function useRetainedMeeting(sessionId?: string) {
  const store = useContext(Owners)?.store;
  return useSyncExternalStore(store?.subscribe ?? noSubscribe, () => {
    const value = sessionId ? store?.entries.get(sessionId)?.value : undefined;
    return Boolean(
      value?.open || unfinishedMeeting(value?.record) || value?.blocked || needsAttention(value)
    );
  });
}

/** Microphone ownership is a plugin policy, never a composer-host condition. */
export function useMeetingCaptureActive() {
  const context = useContext(Owners);
  useSyncExternalStore(
    context?.store.subscribe ?? noSubscribe,
    context?.store.snapshot ?? (() => 0)
  );
  return (
    !!context &&
    [...context.store.entries.values()].some(({ value }) => value?.recording || value?.busy)
  );
}

export function useResidentMeeting(
  sessionId: string | undefined,
  subjectId: string | undefined,
  initiallyOpen: boolean,
  pane?: { open: boolean; setOpen: (open: boolean) => void }
): UnifiedMeeting {
  const context = useContext(Owners);
  const store = context && context.subjectId === subjectId ? context.store : undefined;
  // Standalone surfaces retain the original hook. In the app this is an inert
  // fallback until the resident owner mounts; it never opens a second capture.
  const fallback = useMeetingOwner(
    store ? undefined : sessionId,
    store ? undefined : subjectId,
    initiallyOpen,
    store ? undefined : pane
  );
  const value = useSyncExternalStore(
    store?.subscribe ?? noSubscribe,
    store && sessionId ? () => store.entries.get(sessionId)?.value : noSnapshot
  );
  useLayoutEffect(
    () => (sessionId && store ? store.retain(sessionId) : undefined),
    [store, sessionId]
  );
  const paneRef = useRef(pane);
  paneRef.current = pane;
  useEffect(() => {
    if (store && sessionId && value?.open) paneRef.current?.setOpen(true);
  }, [store, sessionId, value?.open]);
  useEffect(() => {
    if (!store || !sessionId) return;
    let saved: string | null = null;
    try {
      saved = localStorage.getItem(`keeco.meeting.pane.${subjectId}.${sessionId}`);
    } catch {
      /* Optional UI preference. */
    }
    if (initiallyOpen || saved === 'open') paneRef.current?.setOpen(true);
  }, [store, sessionId, subjectId, initiallyOpen]);
  useEffect(() => {
    if (store && value && pane) value.setOpen(pane.open);
  }, [store, !!value, pane?.open]);
  if (!store || !sessionId) return fallback;
  return {
    ...(value ?? fallback),
    sessionId,
    background: true,
    busy: value?.busy ?? true,
    open: pane?.open ?? value?.open ?? initiallyOpen,
    setOpen: (open) => {
      value?.setOpen(open);
      paneRef.current?.setOpen(open);
    }
  };
}
