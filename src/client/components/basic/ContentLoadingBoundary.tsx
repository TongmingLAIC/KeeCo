import {
  createContext,
  Suspense,
  useCallback,
  useContext,
  useId,
  useState,
  useLayoutEffect,
  useMemo,
  useSyncExternalStore,
  type ComponentProps,
  type ReactNode
} from 'react';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { LoadingLogo, loadingMarkSize } from './LoadingLogo';
import './ContentLoadingBoundary.css';

type PendingKind = 'content' | 'module';
type LoadingScope = {
  subscribe(listener: () => void): () => void;
  snapshot(): boolean;
  begin(): void;
  register(kind: PendingKind): () => void;
};
const LoadingContext = createContext<LoadingScope | null>(null);

type Indicators = {
  register(id: string): () => void;
  current: string | undefined;
};
const IndicatorContext = createContext<Indicators | null | undefined>(undefined);

function useIndicatorGroup(): Indicators {
  const [waiting, setWaiting] = useState<string[]>([]);
  const register = useCallback((id: string) => {
    setWaiting((ids) => [...ids, id]);
    return () => setWaiting((ids) => ids.filter((other) => other !== id));
  }, []);
  const current = waiting[0];
  return useMemo(() => ({ register, current }), [register, current]);
}

/** Non-blocking reads share one visible status without hiding ready siblings. */
export function useLoadingIndicator(pending: boolean) {
  const group = useContext(IndicatorContext);
  const id = useId();
  const register = group?.register;
  useLayoutEffect(() => (pending ? register?.(id) : undefined), [pending, register, id]);
  return pending && (group === undefined || group?.current === id);
}

function createScope(parent: LoadingScope | null, mode: 'initial' | 'module'): LoadingScope {
  const pending = new Set<symbol>();
  const listeners = new Set<() => void>();
  let initial = mode === 'initial';
  let engaged = false;
  let busy = false;
  const publish = () => {
    const next = pending.size > 0 && (initial || engaged);
    if (next === busy) return;
    busy = next;
    listeners.forEach((listener) => listener());
  };
  const settle = () => {
    // A fallback unmounts before the next phase registers in the same commit.
    // Keep one indicator through that handoff, without an artificial waiting timer.
    queueMicrotask(() => {
      if (pending.size) return;
      initial = false;
      engaged = false;
      publish();
    });
  };
  return {
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    snapshot: () => busy,
    begin() {
      initial = mode === 'initial';
      publish();
      settle();
    },
    register(kind: PendingKind): () => void {
      // Shell readiness ends when its code is available; section data must not
      // hide its navigation/composer or hold an enclosing startup boundary.
      if (mode === 'module' && kind === 'content') return () => {};
      const id = Symbol();
      pending.add(id);
      if (kind === 'module') engaged = true;
      // A child pane can extend an opening ancestor, but cannot restart a ready ancestor.
      const releaseParent = parent?.register('content');
      publish();
      return () => {
        pending.delete(id);
        releaseParent?.();
        settle();
      };
    }
  };
}

/** Initial data reads join their nearest module/pane opening; later refreshes stay local. */
export function useContentLoading(pending: boolean, kind: PendingKind = 'content') {
  const scope = useContext(LoadingContext);
  useLayoutEffect(() => (pending ? scope?.register(kind) : undefined), [scope, pending, kind]);
}

/** Portalled dialogs and background contributions do not block the underlying page. */
export function ContentLoadingIsolation({
  children,
  quiet = false
}: {
  children: ReactNode;
  quiet?: boolean;
}) {
  const group = useIndicatorGroup();
  return (
    <LoadingContext.Provider value={null}>
      <IndicatorContext.Provider value={quiet ? null : group}>{children}</IndicatorContext.Provider>
    </LoadingContext.Provider>
  );
}

/** AntD mounts its configured indicator only while actually spinning. */
export function ContentSpinIndicator(props: ComponentProps<typeof LoadingLogo>) {
  useContentLoading(true);
  return useLoadingIndicator(true) ? <LoadingLogo {...props} /> : null;
}

function PendingModule() {
  useContentLoading(true, 'module');
  return null;
}

export function ContentLoadingBoundary({
  children,
  layout = 'fill',
  loadingSize,
  loadingLabel,
  mode = 'initial',
  resetKey,
  enabled = true
}: {
  children: ReactNode;
  layout?: 'fill' | 'section' | 'inline';
  loadingSize?: 20 | 32 | 40 | undefined;
  loadingLabel?: string | undefined;
  /** Interactive shells keep their useful controls visible while sections read data. */
  mode?: 'initial' | 'module';
  resetKey?: string;
  enabled?: boolean;
}) {
  return enabled ? (
    <LoadingRegion
      layout={layout}
      mode={mode}
      resetKey={resetKey}
      loadingSize={loadingSize}
      loadingLabel={loadingLabel}
    >
      {children}
    </LoadingRegion>
  ) : (
    <ContentLoadingIsolation>
      <Suspense fallback={null}>{children}</Suspense>
    </ContentLoadingIsolation>
  );
}

function LoadingRegion({
  children,
  layout,
  loadingSize,
  loadingLabel,
  mode,
  resetKey
}: {
  children: ReactNode;
  layout: 'fill' | 'section' | 'inline';
  loadingSize?: 20 | 32 | 40 | undefined;
  loadingLabel?: string | undefined;
  mode: 'initial' | 'module';
  resetKey?: string;
}) {
  useInterfaceLanguage();
  const parent = useContext(LoadingContext);
  const scope = useMemo(() => createScope(parent, mode), [parent, mode]);
  const busy = useSyncExternalStore(scope.subscribe, scope.snapshot, scope.snapshot);
  useLayoutEffect(() => scope.begin(), [scope, resetKey]);
  const inherited = useContext(IndicatorContext);
  const group = useIndicatorGroup();
  const showIndicator = useLoadingIndicator(busy);
  const Tag = layout === 'inline' ? 'span' : 'div';
  return (
    <LoadingContext.Provider value={scope}>
      <Tag
        className={`content-loading-boundary content-loading-boundary--${layout}`}
        aria-busy={busy || undefined}
      >
        <Tag
          className="content-loading-body"
          aria-hidden={busy || undefined}
          inert={busy || undefined}
        >
          <IndicatorContext.Provider
            value={busy ? null : inherited === undefined ? group : inherited}
          >
            <Suspense fallback={<PendingModule />}>{children}</Suspense>
          </IndicatorContext.Provider>
        </Tag>
        {showIndicator && (
          <Tag
            className="content-loading-indicator"
            role="status"
            aria-label={loadingLabel ?? interfaceCopy('加载中')}
          >
            <LoadingLogo size={loadingSize ?? loadingMarkSize[layout]} />
          </Tag>
        )}
      </Tag>
    </LoadingContext.Provider>
  );
}
