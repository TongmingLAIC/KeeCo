import { type ComponentType, type ReactNode } from 'react';
import type { SessionDocumentFile } from './sessionDocuments';

export interface SessionRootProps {
  accountScope: string;
  surface: 'home' | 'session';
  children: ReactNode;
}

export interface SessionWorkspaceProps {
  scope: string;
  revoked: boolean;
  activeTab: string | null;
  activeDocument?: SessionDocumentFile;
  files: SessionDocumentFile[];
  openDocumentTab(file: SessionDocumentFile): void;
  closeDocumentTab(file: SessionDocumentFile): void;
  canQuote: boolean;
  runId?: string;
  onQuote(): void;
  children: ReactNode;
}

export interface SessionInteraction {
  id: string;
  Root?: ComponentType<SessionRootProps>;
  Workspace?: ComponentType<SessionWorkspaceProps>;
}

// Compose once at host startup. Live extensions must not reparent a mounted editor or composer.
export function composeSessionInteractions(interactions: readonly SessionInteraction[]) {
  const ids = new Set<string>();
  for (const { id } of interactions) {
    if (ids.has(id)) throw new Error('Duplicate session interaction: ' + id);
    ids.add(id);
  }
  function compose<Props extends { children: ReactNode }>(
    select: (interaction: SessionInteraction) => ComponentType<Props> | undefined
  ) {
    return function Providers(props: Props) {
      return interactions.reduceRight<ReactNode>((children, interaction) => {
        const Provider = select(interaction);
        return Provider ? (
          <Provider key={interaction.id} {...props}>
            {children}
          </Provider>
        ) : (
          children
        );
      }, props.children);
    };
  }
  return {
    Root: compose<SessionRootProps>((entry) => entry.Root),
    Workspace: compose<SessionWorkspaceProps>((entry) => entry.Workspace)
  };
}
