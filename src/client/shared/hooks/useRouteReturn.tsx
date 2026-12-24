import {
  createContext,
  useContext,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode
} from 'react';
import { useLocation, useNavigate, useNavigationType, type Location } from 'react-router-dom';

type Entry = Pick<Location, 'key' | 'pathname' | 'search' | 'hash'>;
type Matches = (entry: Entry) => boolean;
type RouteReturn = {
  previous: Entry | undefined;
  returnedFrom: Location | undefined;
  back: () => boolean;
  backTo: (matches: Matches, fallback?: string) => boolean;
};

const unavailable: RouteReturn = {
  previous: undefined,
  returnedFrom: undefined,
  back: () => false,
  backTo: () => false
};
const RouteReturnContext = createContext({
  key: '',
  value: unavailable,
  scrollPositions: undefined as Map<string, number> | undefined
});

function entryOf({ key, pathname, search, hash }: Location): Entry {
  return { key, pathname, search, hash };
}

/** Scoped locations inside retained surfaces always report POP. Observe the active router above them. */
export function RouteReturnProvider({
  children,
  track,
  scope
}: {
  children: ReactNode;
  track?: Matches;
  scope?: string;
}) {
  const location = useLocation();
  const action = useNavigationType();
  const navigate = useNavigate();
  const scrollPositions = useMemo(() => new Map<string, number>(), [scope]);
  const pending = useRef<{ key: string; to: string } | null>(null);
  const initial = () => ({
    scope,
    location,
    parents: new Map<string, Entry>(),
    returnedFrom: undefined as Location | undefined
  });
  const [visit, setVisit] = useState(initial);
  if (visit.scope !== scope) setVisit(initial());
  else if (visit.location.key !== location.key) {
    const { key } = visit.location;
    const parent = visit.parents.get(key);
    const parents = new Map(visit.parents);
    if (action === 'REPLACE') {
      parents.delete(key);
      // Forward entries survive a replace of their parent.
      for (const [child, from] of parents) {
        if (from.key === key) parents.set(child, entryOf(location));
      }
    }
    if (!track || track(location)) {
      if (action === 'PUSH') parents.set(location.key, entryOf(visit.location));
      if (action === 'REPLACE' && parent) parents.set(location.key, parent);
      if (parents.size > 100) parents.delete(parents.keys().next().value!);
    }
    setVisit({
      scope,
      location,
      parents,
      returnedFrom: action === 'POP' && parent?.key === location.key ? visit.location : undefined
    });
  }
  useLayoutEffect(() => {
    const target = pending.current;
    pending.current = null;
    if (action === 'POP' && target?.key === location.key) navigate(target.to, { replace: true });
  }, [action, location.key, navigate, scope]);
  const context = useMemo(() => {
    const key = visit.location.key;
    const previous = visit.parents.get(key);
    const backTo = (matches: Matches, fallback?: string) => {
      let entry = previous;
      for (let depth = 1; entry; depth++) {
        const parent = visit.parents.get(entry.key);
        if (matches(entry)) {
          navigate(-depth);
          return true;
        }
        if (!parent && fallback) {
          // A direct launch has no outside origin. Replace the first entry, not its child.
          pending.current = { key: entry.key, to: fallback };
          navigate(-depth);
          return true;
        }
        entry = parent;
      }
      return false;
    };
    return {
      key,
      scrollPositions,
      value: { previous, returnedFrom: visit.returnedFrom, back: () => backTo(() => true), backTo }
    };
  }, [visit, navigate, scrollPositions]);
  return <RouteReturnContext.Provider value={context}>{children}</RouteReturnContext.Provider>;
}

export function useRouteReturn(): RouteReturn {
  const { key, value } = useContext(RouteReturnContext);
  return useLocation().key === key ? value : unavailable;
}

/** Restore after the list has loaded, when the scroll range is available. */
export function useRouteScroll<T extends HTMLElement>(selector: string, ready: boolean) {
  const list = useRef<T>(null);
  const { key, scrollPositions } = useContext(RouteReturnContext);
  const location = useLocation();
  useLayoutEffect(() => {
    if (!ready || key !== location.key || !scrollPositions) return;
    const panel = list.current?.closest<HTMLElement>(selector);
    if (!panel) return;
    const top = scrollPositions.get(key);
    if (top !== undefined) panel.scrollTop = top;
    const remember = () => {
      scrollPositions.set(key, panel.scrollTop);
      if (scrollPositions.size > 100) scrollPositions.delete(scrollPositions.keys().next().value!);
    };
    panel.addEventListener('scroll', remember);
    return () => panel.removeEventListener('scroll', remember);
  }, [ready, key, location.key, selector, scrollPositions]);
  return list;
}
