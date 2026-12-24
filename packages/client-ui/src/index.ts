import { createContext, useContext, type ComponentType, type ReactNode } from 'react';

export { reserveAuthorizationWindow } from './authorizationWindow.js';

export const CLIENT_UI_API_VERSION = 1;
/** Host binding. A renderer supplies an occurrence-scoped cancellation signal. */
export const SlotSignalContext = createContext<AbortSignal | undefined>(undefined);
export const useSlotSignal = () => useContext(SlotSignalContext);
export type SlotKind = 'single' | 'list' | 'keyed';
export type SlotScope = 'root' | 'session' | 'session-maybe';
export type Dispose = () => void;

/** Host-assigned provenance, separate from the contribution's candidate ID. */
export interface SlotSource {
  readonly account?: string;
  /** Real installation ID supplied by the backend, absent for shipped host bindings. */
  readonly installationId?: string;
  /** Protocol key of a shipped host binding; never a synthetic entity ID. */
  readonly bundledPluginKey?: string;
  readonly moduleId: string;
  readonly version: string;
  readonly generation: string;
}

export interface ProjectPanelOwner {
  project: { id: string; active: boolean; onBrowse?: () => void };
}

/** Draft operations are scoped to this mounted composer, never an authorization grant. */
export interface ComposerAction {
  id: string;
  contributionKey?: string;
  label: string;
  icon?: ComponentType<{ size?: number; 'aria-hidden'?: boolean }>;
  disabledReason?: string;
  onExecute(): void;
}
export interface ComposerActionsOwner {
  scopeKey: string;
  sessionId?: string;
  value: string;
  onValueChange(value: string): void;
  disabled: boolean;
  disabledReason?: string;
  actions: readonly ComposerAction[];
  menuLabel?: string;
  onConfigure?: () => void;
}

export interface PluginSettingsOwner {
  scopeKey: string;
  purpose?: string;
}

export interface PluginModelOwner {
  scopeKey: string;
  capability: string;
  value?: string;
  onChange?: (value: string) => void;
  disabledReason?: string;
  options?: readonly { value: string; label: string; description?: string; disabled?: boolean }[];
  error?: string;
  onRefresh?: () => void;
}

export interface ResourceDescription {
  digest: string;
  contentLength: number;
  name?: string;
  mediaType?: string;
  documentId?: string;
  documentVersion?: number;
}

/** References and capabilities are supplied by the authorized host occurrence. */
export interface ResourceViewerOwner {
  sessionId: string;
  resourceId: string;
  versionRef: string;
  description: ResourceDescription;
  mode: 'preview' | 'source';
  readOnly: true;
  fallback: ReactNode;
  readSnapshot: (
    operation: string,
    target?: Record<string, unknown>,
    signal?: AbortSignal
  ) => Promise<unknown>;
}

/**
 * What a conversation already knows about one tool call when its row is rendered.
 * It carries durable facts and optional navigation within the mounted session.
 */
export interface SessionCallOwner {
  sessionId: string;
  itemId: string;
  runId?: string;
  callId?: string;
  /** Plugin installation recorded by the host's tool binding, when present. */
  installationId?: string;
  /** The recorded tool, for example `plugin.native-<installationId>`. */
  tool?: string;
  /** The operation inside a plugin tool, such as `run_workflow`; otherwise the tool itself. */
  identity: string;
  status:
    | 'running'
    | 'succeeded'
    | 'completed'
    | 'failed'
    | 'cancelled'
    | 'unknown'
    | 'waiting'
    | 'superseded';
  /** Session call details and interactive controls are visible when expanded. */
  expanded?: boolean;
  /** The structured result, once the call has one. */
  result?: unknown;
  /** Focus an existing browser resource associated with this session. */
  openBrowserResource?: (resourceId: string) => Promise<void>;
}

/** What the host knows about one mounted home layout. */
export interface HomePanelOwner {
  /** Identifies the mounted home; a change remounts the panel and cancels its signal. */
  scopeKey: string;
  /** False while the home is kept out of view; a panel pauses background work until it returns. */
  active: boolean;
}

/** How the host names a contribution where it lets people choose it. Fixed copy only. */
export interface SlotPresentation {
  /** A getter is read on each host render, so it can follow the interface language. */
  title: string | (() => string);
  description?: string;
}

/** Augment this module directly to describe additional extension points. */
export interface SlotMap {
  'application.runtime': { kind: 'list'; scope: 'root'; owner: { scopeKey: string } };
  'composer.actions': { kind: 'list'; scope: 'session-maybe'; owner: ComposerActionsOwner };
  'files.section': { kind: 'keyed'; scope: 'root'; owner: { scopeKey: string } };
  'plugin.settings': { kind: 'keyed'; scope: 'root'; owner: PluginSettingsOwner };
  'plugin.model': { kind: 'keyed'; scope: 'root'; owner: PluginModelOwner };
  'project.panel': { kind: 'list'; scope: 'root'; owner: ProjectPanelOwner };
  'resource.viewer': { kind: 'keyed'; scope: 'session'; owner: ResourceViewerOwner };
  /** Below a tool call's own row, where the conversation shows what the call did. */
  'session.call': { kind: 'list'; scope: 'session'; owner: SessionCallOwner };
  /** Latest call per operation, in the shared status row above the composer. */
  'session.call.status': { kind: 'list'; scope: 'session'; owner: SessionCallOwner };
  /** Shown on the home after its plugin is favorited. The host draws the frame and the title; the plugin draws the content. */
  'home.panel': {
    kind: 'list';
    scope: 'root';
    owner: HomePanelOwner;
    presentation: SlotPresentation;
  };
}

export type SlotName = keyof SlotMap & string;
export type SlotOwner<N extends SlotName> = SlotMap[N]['owner'];
/** Only positions the host offers as a choice accept presentation; elsewhere it is a contract error. */
type SlotPresentationOf<N extends SlotName> = SlotMap[N] extends { presentation: infer P }
  ? { presentation: P }
  : { presentation?: never };
export type SlotRegistration<N extends SlotName> = {
  name: N;
  order?: number;
  priority?: number;
  matches?: (props: SlotOwner<N>) => boolean;
} & SlotPresentationOf<N> &
  (SlotMap[N]['kind'] extends 'list'
    ? { id: string; key?: never }
    : SlotMap[N]['kind'] extends 'keyed'
      ? { key: string; id?: never }
      : { id?: never; key?: never });

/** Only registration capabilities; components receive owner props, never the context. */
export interface Slots {
  /** A plugin may own nested extension points; declarations disappear with its lifetime. */
  declare<N extends SlotName>(definition: {
    name: N;
    kind: SlotMap[N]['kind'];
    scope: SlotMap[N]['scope'];
  }): Dispose;
  register<N extends SlotName>(
    options: SlotRegistration<N>,
    load: () => Promise<ComponentType<SlotOwner<N>>>
  ): Dispose;
  /** Runs once for each declaration lifetime and cleans up before redeclaration. */
  inject<N extends SlotName>(name: N, effect: () => void | Dispose): Dispose;
}
