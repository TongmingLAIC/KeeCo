import { useEffect, useState } from 'react';

export interface CompanionMeetingActivity {
  sessionId: string;
  captureId: string;
  state: 'recording' | 'reconnecting' | 'saving' | 'pending' | 'interrupted' | 'stopped';
  observedAt: number;
}
type Message = { type: 'request' } | { type: 'activity'; meetings: CompanionMeetingActivity[] };
const freshForMs = 15_000;
const channelName = (actor: string) => `keeco:companion-meeting:${actor}`;

function transport(actor: string, receive: (value: unknown) => void) {
  const name = channelName(actor);
  const channel = typeof BroadcastChannel === 'function' ? new BroadcastChannel(name) : undefined;
  const local = (event: Event) => receive((event as CustomEvent<unknown>).detail);
  window.addEventListener(name, local);
  if (channel) channel.onmessage = (event) => receive(event.data);
  return {
    send(value: Message) {
      window.dispatchEvent(new CustomEvent(name, { detail: value }));
      channel?.postMessage(value);
    },
    close() {
      window.removeEventListener(name, local);
      channel?.close();
    }
  };
}

/** Observations only: no transcript, credentials, entity allocation, or execution commands. */
export function publishCompanionMeetings(
  actor: string,
  read: () => Omit<CompanionMeetingActivity, 'observedAt'>[]
) {
  let previous: CompanionMeetingActivity[] = [];
  const connection = transport(actor, (value) => {
    if (value && typeof value === 'object' && 'type' in value && value.type === 'request') update();
  });
  function update() {
    const observedAt = Date.now();
    const meetings = read().map((value) => ({ ...value, observedAt }));
    const removed = previous.filter(
      (old) =>
        !meetings.some(
          (value) => value.captureId === old.captureId && value.sessionId === old.sessionId
        )
    );
    previous = meetings;
    if (meetings.length || removed.length)
      connection.send({
        type: 'activity',
        meetings: [
          ...removed.map((value) => ({ ...value, state: 'stopped' as const, observedAt })),
          ...meetings
        ]
      });
  }
  update();
  const timer = window.setInterval(update, 5000);
  return {
    update,
    close() {
      clearInterval(timer);
      if (previous.length)
        connection.send({
          type: 'activity',
          meetings: previous.map((value) => ({
            ...value,
            state: 'stopped',
            observedAt: Date.now()
          }))
        });
      connection.close();
    }
  };
}

function readActivities(value: unknown): CompanionMeetingActivity[] {
  if (
    !value ||
    typeof value !== 'object' ||
    !('type' in value) ||
    value.type !== 'activity' ||
    !('meetings' in value) ||
    !Array.isArray(value.meetings)
  )
    return [];
  return value.meetings
    .slice(0, 32)
    .filter(
      (item): item is CompanionMeetingActivity =>
        !!item &&
        typeof item.sessionId === 'string' &&
        item.sessionId.length <= 128 &&
        typeof item.captureId === 'string' &&
        item.captureId.length <= 128 &&
        Number.isFinite(item.observedAt) &&
        ['recording', 'reconnecting', 'saving', 'pending', 'interrupted', 'stopped'].includes(
          item.state
        )
    );
}

export function useCompanionMeetings(actor: string, enabled: boolean) {
  const [snapshot, setSnapshot] = useState<{ actor: string; meetings: CompanionMeetingActivity[] }>(
    { actor, meetings: [] }
  );
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    setSnapshot({ actor, meetings: [] });
    if (!enabled) return;
    const connection = transport(actor, (message) => {
      const incoming = readActivities(message);
      if (!incoming.length) return;
      setNow(Date.now());
      setSnapshot((previous) => {
        const meetings = new Map(
          (previous.actor === actor ? previous.meetings : []).map((item) => [item.sessionId, item])
        );
        for (const item of incoming) {
          const old = meetings.get(item.sessionId);
          if (old && old.observedAt > item.observedAt) continue;
          if (item.state === 'stopped') {
            if (old?.captureId === item.captureId) meetings.delete(item.sessionId);
          } else meetings.set(item.sessionId, item);
        }
        return { actor, meetings: [...meetings.values()] };
      });
    });
    connection.send({ type: 'request' });
    return () => {
      connection.close();
    };
  }, [actor, enabled]);
  const meetings = enabled && snapshot.actor === actor ? snapshot.meetings : [];
  const nextExpiry = meetings.reduce((next, item) => {
    const expires = item.observedAt + freshForMs + 1;
    return expires > now ? Math.min(next, expires) : next;
  }, Infinity);
  useEffect(() => {
    if (!Number.isFinite(nextExpiry)) return;
    // Once all observations are stale, only a new heartbeat can change the label.
    const timer = window.setTimeout(
      () => setNow(Math.max(nextExpiry, Date.now())),
      Math.max(0, nextExpiry - Date.now())
    );
    return () => clearTimeout(timer);
  }, [nextExpiry]);
  return meetings.map((item) => ({ ...item, stale: now - item.observedAt > freshForMs }));
}

export function companionMeetingLabel(
  meeting: CompanionMeetingActivity & { stale?: boolean }
): string {
  if (meeting.stale) return '会议录音状态待确认';
  return {
    recording: '会议录音中',
    reconnecting: '会议转写重连中',
    saving: '会议正在保存',
    pending: '会议待恢复保存',
    interrupted: '会议录音已中断',
    stopped: '会议录音已停止'
  }[meeting.state];
}
