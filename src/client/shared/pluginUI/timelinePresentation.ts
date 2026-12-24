import type {
  SessionItemView,
  SurfaceComponent,
  PluginDeliveryDocument,
  PluginDeliveryAttachment,
  PluginDeliveryLayout
} from '@keeco/contracts';
import type { ComponentType, ReactElement, ReactNode } from 'react';
import type { Options } from 'react-markdown';

export type ReplyExecution = { runId: string; itemId: string; sessionId: string };
export interface ReplyActionProps {
  target: ReplyExecution;
  beforeNavigate?: (() => boolean) | undefined;
}

export interface ApprovalHistoryIndex {
  add(item: SessionItemView): void;
  readonly hasEntries: boolean;
  references(
    item: SessionItemView,
    input: () => unknown,
    include: (candidate: SessionItemView | undefined) => void
  ): void;
}

export interface LocalDelivery {
  sessionId: string;
  time?: string | undefined;
  archived: boolean;
}

export interface PublicationMedia extends Partial<PluginDeliveryAttachment> {
  artifactId: string;
  attachments?: PluginDeliveryAttachment[];
  evidenceId?: string;
  name?: string;
  operation?: string;
  packageKey?: string;
  installationId?: string;
  subscriptionPlanId?: string;
  partial?: boolean;
}

export interface PublicationContext {
  document: PluginDeliveryDocument;
  localDelivery?: LocalDelivery | undefined;
  media?: PublicationMedia | undefined;
}

export type PublicationRenderer = (slots: {
  layout: PluginDeliveryLayout;
  title: string;
  cover: ReactNode;
  controls: ReactNode;
  citations: ReactNode;
  children: ReactNode;
  AttachmentDownload: ComponentType<{ id: string; name?: string; children?: ReactNode }>;
}) => ReactElement;

export interface TimelinePresentation {
  publication?(context: PublicationContext): PublicationRenderer | undefined;

  replyAction?: { id: string; View: ComponentType<ReplyActionProps> };
  input?: {
    origin: string;
    text(item: SessionItemView): string;
    View: ComponentType<{ item: SessionItemView }>;
  };
  attentionSources?(head?: SessionItemView, reply?: SessionItemView): boolean;
  event?: { type: string; View: ComponentType<{ item: SessionItemView }> };
  remarkPlugins?: Options['remarkPlugins'];
  renderNotice?(item: SessionItemView, onChanged: () => void): ReactElement | undefined;
  renderCode?(language: string, text: string): ReactElement | undefined;
  renderSurface?(component: SurfaceComponent, index: number): ReactElement | undefined;
}
