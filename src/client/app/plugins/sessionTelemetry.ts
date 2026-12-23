import { discoverContributions, uniqueEntries } from '@keeco/shared/pluginUI/discovery';
import type {
  SessionObserver,
  SessionSubmission,
  SessionTaskOrigins
} from '@keeco/shared/pluginUI/sessionLifecycle';

const observers = discoverContributions<SessionObserver>(
  'session.observer',
  import.meta.glob(
    '../../../../packages/plugins/src/modules/**/client/contributions/session.observer.ts',
    { eager: true, import: 'default' }
  )
);

export function observeSubmission(receipt: SessionSubmission, startedAt: number) {
  for (const observer of observers) observer.onSubmit?.(receipt, startedAt);
}
export function observeInputRun(sessionId: string | undefined, inputId: string, runId: string) {
  for (const observer of observers) observer.onRun?.(sessionId, inputId, runId);
}
export function observeReply(sessionId: string | undefined, runId: string | undefined) {
  const cleanups = observers.map((observer) => observer.onReply?.(sessionId, runId));
  return () => {
    for (const cleanup of cleanups) cleanup?.();
  };
}

const taskOrigins = discoverContributions<SessionTaskOrigins>(
  'session.taskOrigins',
  import.meta.glob(
    '../../../../packages/plugins/src/modules/**/client/contributions/session.taskOrigins.ts',
    { eager: true, import: 'default' }
  )
);
const origins = uniqueEntries(
  'session.taskOrigins',
  taskOrigins.flatMap((entries) => Object.entries(entries))
);
export const taskOrigin = (origin: unknown) =>
  typeof origin === 'string' ? origins.get(origin) : undefined;
