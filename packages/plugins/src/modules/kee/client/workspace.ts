import type { SessionAttentionPage } from '@keeco/contracts';

export const keeViews = [
  'session',
  'items',
  'activity',
  'follow-up',
  'memory',
  'settings'
] as const;
export type KeeView = (typeof keeViews)[number];

export function keeView(value: string | null): KeeView {
  return keeViews.find((key) => key === value) ?? 'session';
}

export function keePath(view: KeeView) {
  return view === 'session' ? '/kee' : '/kee?view=' + view;
}

export interface QuietHours {
  start: string;
  end: string;
  timeZone: string;
}

export interface AttentionTask {
  id: string;
  name: string;
  enabled: boolean;
  definitionDigest: string;
  reviewMode?: 'remind' | 'draft';
  budget?: {
    maxCalls?: number | null;
    maxAttemptsPerCall?: number | null;
    runDeadlineMs?: number | null;
  };
  schedule: { kind: string; time?: string; timezone: string };
}

export interface KeeBinding {
  homeSessionId: string;
  greeting: string;
  installationId: string;
  status: 'active' | 'paused';
  version: string;
  quietHours: QuietHours | null;
  attention: AttentionTask[];
  instructions: string;
  skills: { name: string; title?: string; description: string; instruction: string }[];
}

interface ActivityRow {
  id: string;
  sessionId: string;
  title: string;
  status: string;
  updatedAt: string;
}

export interface KeeActivityPage {
  runs: (ActivityRow & { source?: string })[];
  items: {
    id: string;
    sessionId: string;
    runId: string;
    text: string;
    rating?: 'up' | 'down' | null;
  }[];
  ratings: { taskId: string; total: number; adopted: number; suggestAdjustment: boolean }[];
  goals: (ActivityRow & { objective: string })[];
  nextCursor: string | null;
}

export type Reminder = KeeActivityPage['items'][number] & { updatedAt: string };

/** Replies that background runs left in the home session for the owner to judge. */
export function reminders(
  { runs, items }: Pick<KeeActivityPage, 'runs' | 'items'>,
  homeSessionId: string
): Reminder[] {
  const background = new Map(
    runs.flatMap((run) => (run.source === 'automation' ? [[run.id, run.updatedAt] as const] : []))
  );
  return items.flatMap((item) => {
    const updatedAt = background.get(item.runId);
    return updatedAt && item.sessionId === homeSessionId ? [{ ...item, updatedAt }] : [];
  });
}

export type WaitingSession = SessionAttentionPage['sessions'][number];

export function pendingCount({ items, connections }: WaitingSession) {
  return items.length + (connections?.length ?? 0);
}

export type Count = { value?: number; partial?: boolean; failed?: boolean };
