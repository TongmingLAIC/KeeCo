import type { ComponentType, ReactNode } from 'react';
import type { SessionCreatorCommand, SessionItemView, SessionTaskMode } from '@keeco/contracts';
import type { SessionExtensionOwner } from './sessionExtensions';

export interface SessionProgressSource {
  key: string;
  loaded: boolean;
  entries: readonly {
    revision: string;
    notice: { key: string; title: string; detail: string; attentionKey?: string | undefined };
  }[];
}

export interface SessionPanelHost {
  sessionId?: string;
  session?: {
    id: string;
    lifecycle: string;
    agentDraftTarget?: { agentId: string; version: number; tenantId: string };
  } | null;
  role: string | null;
  enabled: boolean;
  ready: boolean;
  inputs: readonly {
    id: string;
    status: string;
    kind?: string;
    text?: string;
    questionContinuation?: unknown;
  }[];
  items: Record<string, SessionItemView>;
  orderedItems: SessionItemView[];
  toolActivity: SessionExtensionOwner['toolActivity'];
  hasOtherInteraction: boolean;
  refresh(): Promise<unknown>;
  onPublished(input: {
    agent?: { id: string; name: string; subtitle?: string | undefined } | undefined;
    clearSkillSelections?: boolean;
    skillReference?: { skillId: string; revisionId: string; name: string };
  }): void;
}

export interface SessionPanelBinding {
  id: string;
  header?: ReactNode;
  footer?: ReactNode;
  changes?: ReactNode;
  progress?: readonly SessionProgressSource[];
  composerPolicy?: {
    placeholder: string;
    taskMode: SessionTaskMode;
    taskModeReason: string;
    modelUnavailable: string;
  };
  commands?: readonly SessionCreatorCommand[];
  requestCommands?(): void;
  handback?(continuation: { sessionId: string }): Promise<void>;
  humanInput?(text: string): Promise<boolean>;
}

export interface SessionActivity {
  Indicator?: ComponentType<{ sessionId?: string; projectIds?: readonly string[] }>;
  Provider: ComponentType<{
    enabled: boolean;
    getSessionDetail: (
      sessionId: string,
      signal: AbortSignal
    ) => Promise<{ session: { id: string; title: string; projectId?: string | null } }>;
    children: ReactNode;
  }>;
  Row: ComponentType<{ sessionId: string; children: ReactNode }>;
}
