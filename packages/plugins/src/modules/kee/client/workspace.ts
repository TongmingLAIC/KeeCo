import type { SessionAttentionPage } from '@keeco/contracts';

export const keeViews = [
  'overview',
  'items',
  'activity',
  'follow-up',
  'memory',
  'settings'
] as const;
export type KeePanelView = (typeof keeViews)[number];

/** Legacy /kee?view= addresses: the retired session view lands on 总览. */
export function keeView(value: string | null): KeePanelView {
  if (value === 'session') return 'overview';
  return keeViews.find((key) => key === value) ?? 'overview';
}

const PANEL_VIEW_KEY = 'keeco.kee.panel-view';

export function readStoredPanelView(): KeePanelView {
  try {
    return keeView(localStorage.getItem(PANEL_VIEW_KEY));
  } catch {
    return 'overview';
  }
}

export function writeStoredPanelView(view: KeePanelView) {
  try {
    localStorage.setItem(PANEL_VIEW_KEY, view);
  } catch {
    // Private mode and disabled storage keep the default for this visit.
  }
}

export function keePath(view: KeePanelView) {
  return '/kee?view=' + view;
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
