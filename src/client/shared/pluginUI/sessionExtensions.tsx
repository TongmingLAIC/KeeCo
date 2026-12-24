import {
  Component,
  Suspense,
  createContext,
  useContext,
  useLayoutEffect,
  useMemo,
  type ReactNode
} from 'react';
import { SlotSignalContext, useSlotSignal } from '@keeco/client-ui';
import { SurfaceFailureContext } from './index';
import type { SessionUIContribution } from './session';
import type { PluginWorkspaceHost } from './workspace';

export const SessionInstallationsContext = createContext<readonly string[]>([]);

export interface SessionExtensionOwner {
  scopeKey: string;
  sessionId?: string;
  openedAt?: number;
  installationIds?: readonly string[];
  /** A change key for matching tool calls, without exposing arguments or results. */
  toolActivity?: (
    matches: (tool: string, operation?: string) => boolean,
    scope?: 'current' | 'running' | 'history'
  ) => string | undefined;
  hasWorkspaceView?: (pluginKey: string, prefix: string) => boolean;
  workspace?: PluginWorkspaceHost;
}
declare module '@keeco/client-ui' {
  interface SlotMap {
    'session.extensions': { kind: 'list'; scope: 'session-maybe'; owner: SessionExtensionOwner };
  }
}

export class SessionContributions {
  constructor(readonly owner: Pick<SessionExtensionOwner, 'scopeKey' | 'sessionId'>) {}
  readonly openedAt = Date.now();
  private entries = new Map<object, SessionUIContribution>();
  private listeners = new Set<() => void>();
  private value: readonly SessionUIContribution[] = [];
  snapshot = () => this.value;
  accepts(owner: Pick<SessionExtensionOwner, 'scopeKey' | 'sessionId'>) {
    return owner.scopeKey === this.owner.scopeKey && owner.sessionId === this.owner.sessionId;
  }
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };
  set(token: object, value?: SessionUIContribution) {
    if (value === this.entries.get(token)) return;
    if (value) this.entries.set(token, value);
    else this.entries.delete(token);
    this.value = [...this.entries.values()];
    this.listeners.forEach((listener) => listener());
  }
}
export const ContributionContext = createContext<SessionContributions | null>(null);

/** Projected nodes render outside the discovery slot, so they need their own boundary. */
class ContributionBoundary extends Component<
  { lease: ContributionLease; children: ReactNode },
  { failed: boolean }
> {
  state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  componentDidCatch(error: Error) {
    this.props.lease.fail(error);
  }
  render() {
    return this.state.failed || !this.props.lease.active ? null : this.props.children;
  }
}

function ContributionView({ render }: { render(): ReactNode }) {
  return render();
}

/** One occurrence can retire only its own output and callbacks, never the host store. */
class ContributionLease {
  active = false;
  private failed = false;
  constructor(
    readonly store: SessionContributions | null,
    readonly owner: Pick<SessionExtensionOwner, 'scopeKey' | 'sessionId'>,
    readonly signal: AbortSignal | undefined,
    readonly retire: (() => void) | undefined
  ) {}
  mount() {
    this.active =
      !!this.signal && !this.signal.aborted && !this.failed && !!this.store?.accepts(this.owner);
  }
  remove = () => {
    this.active = false;
    this.store?.set(this);
  };
  fail = (error: unknown) => {
    if (this.failed) return;
    this.failed = true;
    this.remove();
    this.retire?.();
    console.error('Session extension retired after a failure', error);
  };
  publish(value: SessionUIContribution) {
    if (this.active && !this.signal?.aborted) this.store?.set(this, value);
  }
  guard<Args extends unknown[]>(callback: (...args: Args) => unknown) {
    return (...args: Args) => {
      if (!this.active || this.signal?.aborted) return;
      try {
        void Promise.resolve(callback(...args)).catch(this.fail);
      } catch (error) {
        this.fail(error);
      }
    };
  }
  node = (children: ReactNode) => (
    <ContributionBoundary lease={this}>
      <SlotSignalContext.Provider value={this.signal}>
        <Suspense fallback={null}>{children}</Suspense>
      </SlotSignalContext.Provider>
    </ContributionBoundary>
  );
  project(value: SessionUIContribution): SessionUIContribution {
    const composer = value.composer;
    return {
      ...value,
      actions: value.actions?.map((action) => ({
        ...action,
        onExecute: this.guard(action.onExecute)
      })),
      timelineEntries: value.timelineEntries?.map((entry) => ({
        ...entry,
        node: this.node(entry.node)
      })),
      workspace: value.workspace?.map((entry) => ({
        ...entry,
        render: () => this.node(<ContributionView render={entry.render} />)
      })),
      panels: value.panels && {
        header: value.panels.header == null ? undefined : this.node(value.panels.header),
        footer: value.panels.footer == null ? undefined : this.node(value.panels.footer),
        changes: value.panels.changes == null ? undefined : this.node(value.panels.changes)
      },
      overlay: value.overlay == null ? value.overlay : this.node(value.overlay),
      composer: composer && {
        ...composer,
        controls: composer.controls == null ? composer.controls : this.node(composer.controls),
        action: composer.action && {
          ...composer.action,
          onOpen: composer.action.onOpen && this.guard(composer.action.onOpen)
        },
        onModelChange: composer.onModelChange && this.guard(composer.onModelChange),
        onModelsChange: composer.onModelsChange && this.guard(composer.onModelsChange),
        onDraft: composer.onDraft && this.guard(composer.onDraft),
        onSubmitBackground: composer.onSubmitBackground && this.guard(composer.onSubmitBackground)
      }
    };
  }
}

/** Requires the current host scope AND a live plugin occurrence; stale owners cannot contribute. */
export function useSessionContribution(
  owner: Pick<SessionExtensionOwner, 'scopeKey' | 'sessionId'>,
  value: SessionUIContribution
) {
  const store = useContext(ContributionContext);
  const signal = useSlotSignal();
  const retire = useContext(SurfaceFailureContext);
  const { scopeKey, sessionId } = owner;
  const lease = useMemo(
    () => new ContributionLease(store, { scopeKey, sessionId }, signal, retire),
    [store, scopeKey, sessionId, signal, retire]
  );
  const projected = useMemo(() => lease.project(value), [lease, value]);
  useLayoutEffect(() => {
    lease.mount();
    signal?.addEventListener('abort', lease.remove, { once: true });
    return () => {
      signal?.removeEventListener('abort', lease.remove);
      lease.remove();
    };
  }, [lease, signal]);
  useLayoutEffect(() => lease.publish(projected), [lease, projected]);
}
