import type { Plugin } from '@keeco/cordis';
import type { PluginClientRequirement, SessionItemView } from '@keeco/contracts';
import type { LucideIcon } from 'lucide-react';
import type { ComponentType, ReactNode } from 'react';

export interface ResourceFrameProps<T extends string> {
  title: string;
  section: T;
  sections: { value: T; label: string; icon: LucideIcon; count?: number }[];
  onChange: (section: T) => void;
  children: ReactNode;
  footer?: ReactNode;
  compact?: boolean;
  showNavigation?: boolean;
  path?: ReactNode;
  actions?: ReactNode;
  className?: string;
  inlineToolbar?: boolean;
  sidebarTitle?: string;
}

export interface RuntimeSessionHistory {
  listSessions(options: { cursor?: string; limit: number }): Promise<{
    sessions: { id: string; title: string }[];
    nextCursor?: string;
  }>;
  getSessionItems(
    sessionId: string,
    options: { before?: number; limit: number; signal: AbortSignal }
  ): Promise<{ items: SessionItemView[]; hasMore?: boolean; before?: number }>;
  presentCall(payload: unknown): {
    identity: string;
    label: string;
    resultSummary?: string;
    status:
      | 'succeeded'
      | 'completed'
      | 'failed'
      | 'cancelled'
      | 'waiting'
      | 'running'
      | 'unknown'
      | 'superseded';
  };
}

export interface RuntimeHost {
  Frame: <T extends string>(props: ResourceFrameProps<T>) => ReactNode;
  QueryMessage: ComponentType<{
    signedIn: boolean;
    loading: boolean;
    error: unknown;
    empty: string;
    emptyDescription?: string;
    children: ReactNode;
    count: number;
    retry: () => unknown;
  }>;
  MessageText: ComponentType<{ text: string }>;
  loadSessionHistory(): Promise<RuntimeSessionHistory>;
}

export interface RuntimeFactory {
  pluginKey: string;
  versions: readonly string[];
  requires?: readonly PluginClientRequirement[];
  create(
    host: RuntimeHost,
    dependencies: ReadonlyMap<string, unknown>
  ): Plugin.Object & {
    /** Only this value is available to other clients. */
    exports?: unknown;
  };
}
