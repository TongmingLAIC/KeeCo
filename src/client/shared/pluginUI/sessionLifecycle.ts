import type { SessionItemView, SessionSubmissionAccepted } from '@keeco/contracts';

export interface SessionOrigin {
  label: string;
  showBack?: boolean;
  preserveOnMobile?: boolean;
  heading?: string;
  purpose?: string;
  destination?: (items: readonly SessionItemView[], id: string) => string;
}
export interface SessionOriginProvider {
  match?(path: string, purpose: unknown): SessionOrigin | undefined;
  launchPrompt?(purpose: unknown): string | undefined;
}

export type SessionSubmission = Pick<SessionSubmissionAccepted, 'sessionId' | 'inputId' | 'runId'>;
export interface SessionObserver {
  onSubmit?(receipt: SessionSubmission, startedAt: number): void;
  onRun?(sessionId: string | undefined, inputId: string, runId: string): void;
  onReply?(sessionId: string | undefined, runId: string | undefined): void | (() => void);
}

export type SessionTaskOrigins = Readonly<Record<string, 'ordinary' | 'background'>>;
