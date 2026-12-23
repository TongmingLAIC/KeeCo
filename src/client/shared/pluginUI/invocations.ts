import type { ComponentType, ReactNode } from 'react';
import type { CollaborationRunActivityView } from '../api/types/conversation-execution';

export interface RecordedInvocation {
  id: string;
  kind: Exclude<CollaborationRunActivityView['kind'], 'analysis'>;
  status: CollaborationRunActivityView['status'];
  activity: CollaborationRunActivityView;
}

export interface InvocationDetail {
  callId: string;
  render(running: boolean, grouped: boolean): ReactNode;
}

export interface InvocationPresentation {
  details?(items: readonly RecordedInvocation[]): readonly InvocationDetail[];
  Observer?: ComponentType<{ item: RecordedInvocation }>;
}
