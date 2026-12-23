import type {
  FeishuWorkFinding,
  FeishuWorkRecord,
  OwnerItem,
  FeishuWorkSettings
} from '@keeco/contracts';
import { newEntityId } from '@keeco/ids';
import type { OwnerItems } from '@keeco/execution-plane';
import type { ResidentAgentOwner } from './resident-agent-store.js';
import { requireReview, type ReviewCard, type ReviewState } from './feishu-work-store.js';

type Ref = FeishuWorkFinding['refs'][number];
const identity = (r: Pick<Ref, 'source' | 'id' | 'scope'>) =>
  JSON.stringify([r.source, r.scope, r.id]);
const rank = { urgent: 0, today: 1, waiting: 2, info: 3, resolved: 4 };
const closed = (c: ReviewCard) => c.state === 'done' || c.state === 'dismissed';
const reference = (r: Ref, at: string): FeishuWorkRecord => ({
  source: r.source,
  id: r.id,
  scope: r.scope,
  at,
  text: '',
  ...(r.source === 'approval' ? { instanceCode: r.scope } : {})
});
export function trackedRecords(state: ReviewState) {
  const records = new Map<string, FeishuWorkRecord>();
  for (const card of [...state.cards]
    .filter((c) => !closed(c) && (c.level !== 'resolved' || c.state !== 'candidate'))
    .sort(
      (a, b) =>
        Number(a.state === 'candidate') - Number(b.state === 'candidate') ||
        rank[a.level] - rank[b.level]
    )) {
    for (const r of card.refs) {
      if (card.level === 'resolved' && r.source !== 'approval') continue;
      records.set(identity(r), reference(r, card.updatedAt));
    }
  }
  return [...records.values()];
}

export function localClock(settings: FeishuWorkSettings, now: Date) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: settings.timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23'
  }).formatToParts(now);
  const values = Object.fromEntries(parts.map((p) => [p.type, p.value]));
  return {
    day: [values.year, values.month, values.day].join('-'),
    time: [values.hour, values.minute].join(':')
  };
}

function sameConclusion(old: FeishuWorkFinding, next: FeishuWorkFinding) {
  return (
    old.level === next.level &&
    old.dueAt === next.dueAt &&
    old.summary === next.summary &&
    old.reason === next.reason &&
    old.action === next.action &&
    old.title === next.title &&
    old.draft === next.draft &&
    old.reviewAt === next.reviewAt &&
    JSON.stringify(old.gaps) === JSON.stringify(next.gaps) &&
    JSON.stringify(old.refs) === JSON.stringify(next.refs)
  );
}
function project(item: OwnerItem, c: ReviewCard) {
  if (item.revision === c.itemRevision) return;
  c.state = item.state === 'expired' || item.state === 'dropped' ? 'dismissed' : item.state;
  c.itemRevision = item.revision;
  if (item.reviewAt) c.nextCheck = item.reviewAt;
  else delete c.nextCheck;
  if (item.ignored >= 3) c.snooze = '9999-12-31T00:00:00.000Z';
  if (closed(c)) c.hidden = true;
  c.revision++;
}
export async function syncItems(a: ResidentAgentOwner, items: OwnerItems, state: ReviewState) {
  const rows = await items.byIds(
    a,
    state.cards.flatMap((c) => (c.itemId && !closed(c) ? [c.itemId] : []))
  );
  for (const card of state.cards) {
    if (!card.itemId || closed(card)) continue;
    const item = rows.get(card.itemId);
    if (item) project(item, card);
    else card.hidden = true;
  }
}

export async function releaseCandidates(
  a: ResidentAgentOwner,
  items: OwnerItems,
  state: ReviewState
) {
  for (const card of state.cards) {
    if (!card.itemId || card.state !== 'candidate') continue;
    const item = await items.get(a, card.itemId);
    if (item?.createdBy === 'triage' && item.state === 'candidate') {
      await items.update(
        a,
        item.id,
        { expectedRevision: item.revision, state: 'dismissed' },
        { kind: 'owner' }
      );
    }
  }
}

async function bind(a: ResidentAgentOwner, items: OwnerItems, card: ReviewCard) {
  const { item } = await items.propose(
    a,
    {
      kind: 'follow_up',
      title: '有一项飞书工作需要核实',
      nextActor: 'owner',
      evidence: [{ kind: 'signal', id: card.id }]
    },
    { actor: { kind: 'unattended', runId: card.reviewId }, trust: 'external', createdBy: 'triage' }
  );
  card.itemId = item.id;
  card.itemRevision = item.revision;
}

function notice(state: ReviewState, card: ReviewCard) {
  state.notices = state.notices.filter((n) => n.cardId !== card.id);
  if (state.settings.notify) state.notices.push({ id: newEntityId(), cardId: card.id });
}

export async function commitFindings(
  a: ResidentAgentOwner,
  items: OwnerItems,
  state: ReviewState,
  findings: FeishuWorkFinding[],
  runId: string,
  now: Date
) {
  const at = now.toISOString();
  await syncItems(a, items, state);
  const actor = { kind: 'unattended' as const, runId };
  const previous = new Map(state.cards.map((c) => [c.key, c]));
  const cards: ReviewCard[] = [];
  for (const finding of findings) {
    const old = previous.get(finding.key);
    previous.delete(finding.key);
    if (old && closed(old)) {
      cards.push(old);
      continue;
    }
    const changed = !old || !sameConclusion(old, finding);
    const riskChanged =
      old?.level !== finding.level ||
      old.dueAt !== finding.dueAt ||
      old.reason !== finding.reason ||
      old.action !== finding.action ||
      (finding.refs.some((ref) => ref.source === 'approval') && old.summary !== finding.summary);
    const card: ReviewCard = {
      ...finding,
      reviewId: runId,
      id: old?.id ?? newEntityId(),
      updatedAt: changed ? at : old.updatedAt,
      revision: (old?.revision ?? 0) + Number(changed || !!old?.hidden),
      state: old?.state ?? 'candidate',
      ...(old?.itemId ? { itemId: old.itemId } : {}),
      ...(old?.itemRevision ? { itemRevision: old.itemRevision } : {}),
      ...(old?.snooze ? { snooze: old.snooze } : {}),
      ...(old?.nextCheck ? { nextCheck: old.nextCheck } : {})
    };
    const due = !!card.nextCheck && Date.parse(card.nextCheck) <= now.valueOf();
    const wake = !!card.snooze && Date.parse(card.snooze) <= now.valueOf();
    if (wake) {
      delete card.snooze;
      card.revision++;
    }
    if (card.state === 'candidate' && (due || wake)) delete card.nextCheck;
    if (riskChanged || card.snooze)
      state.notices = state.notices.filter((n) => n.cardId !== card.id);
    if (card.level === 'resolved') {
      delete card.nextCheck;
      delete card.snooze;
    } else {
      if (!card.itemId && card.level !== 'info') await bind(a, items, card);
      if (!card.snooze && ((card.level === 'urgent' && riskChanged) || wake || due))
        notice(state, card);
      if (card.itemId && card.state !== 'candidate' && (due || wake)) {
        const next = new Date(now.valueOf() + 86400000).toISOString();
        const target =
          card.reviewAt && card.reviewAt > at && card.reviewAt < next ? card.reviewAt : next;
        if (card.itemRevision)
          project(
            await items.update(
              a,
              card.itemId,
              { expectedRevision: card.itemRevision, reviewAt: target },
              actor
            ),
            card
          );
        card.nextCheck = target;
      }
    }
    cards.push(card);
  }
  // A missing row may mean a lost grant or an unfinished page. Keep its binding but hide the old advice.
  for (const old of previous.values()) {
    if (
      old.state === 'open' ||
      old.state === 'waiting' ||
      Date.parse(old.updatedAt) > now.valueOf() - 7 * 86400000
    )
      cards.push({ ...old, hidden: true });
  }
  state.cards = cards.sort(
    (x, y) => rank[x.level] - rank[y.level] || y.updatedAt.localeCompare(x.updatedAt)
  );
  state.notices = state.notices.filter(
    (n) => !n.cardId || cards.some((c) => c.id === n.cardId && !c.hidden && !closed(c) && !c.snooze)
  );
  const clock = localClock(state.settings, now);
  if (
    clock.time >= state.settings.briefTime &&
    (!state.briefAt || localClock(state.settings, new Date(state.briefAt)).day !== clock.day)
  ) {
    state.briefAt = at;
    state.notices = state.notices.filter((n) => n.cardId);
    if (
      state.settings.notify &&
      cards.some((c) => !c.hidden && !c.snooze && !closed(c) && c.level !== 'resolved')
    )
      state.notices.push({ id: newEntityId() });
  }
}

export type Answer = {
  id: string;
  revision: number;
  action: 'track' | 'waiting' | 'later' | 'dismiss' | 'done' | 'recheck' | 'ignore' | 'separate';
  refIndex?: number | undefined;
  until?: string | undefined;
};
export async function respondToFinding(
  a: ResidentAgentOwner,
  items: OwnerItems,
  state: ReviewState,
  answer: Answer,
  now: Date
) {
  const c = state.cards.find((row) => row.id === answer.id);
  requireReview(c && !closed(c) && !c.hidden && c.revision === answer.revision);
  const at = now.toISOString();
  const until = answer.until ? new Date(answer.until).toISOString() : undefined;
  requireReview(
    (!until || until > at) && (answer.action !== 'later' || until),
    '请选择未来的复查时间。',
    422
  );
  const owner = { kind: 'owner' as const };
  const next =
    until ??
    (c.reviewAt && c.reviewAt > at ? c.reviewAt : new Date(now.valueOf() + 86400000).toISOString());
  const action = answer.action;
  if (action === 'separate') {
    const ref = answer.refIndex === undefined ? undefined : c.refs[answer.refIndex];
    requireReview(
      c.key.startsWith('order:') &&
        c.refs.length > 1 &&
        ref &&
        ref.source !== 'approval' &&
        c.level !== 'resolved'
    );
    (state.separated ??= {})[identity(ref)] = c.key.split('|')[0]!;
    c.hidden = true;
    c.revision++;
    state.notices = state.notices.filter((n) => n.cardId !== c.id);
    delete state.lastInput;
    state.nextPoll = 0;
    return;
  }
  if (action === 'recheck') {
    delete state.lastInput;
    state.nextPoll = 0;
    return;
  }
  requireReview(c.level !== 'resolved' || action === 'done' || action === 'dismiss');
  if (action === 'ignore') {
    requireReview(c.itemId && c.itemRevision && c.state !== 'candidate');
    const item = await items.respond(a, c.itemId, {
      expectedRevision: c.itemRevision,
      response: 'ignore'
    });
    project(item, c);
    if (item.ignored < 3 && item.reviewAt) c.snooze = item.reviewAt;
    state.notices = state.notices.filter((n) => n.cardId !== c.id);
    return;
  }
  if (!c.itemId && (action === 'track' || action === 'waiting')) await bind(a, items, c);
  if (c.itemId && c.itemRevision) {
    const expectedRevision = c.itemRevision;
    if (action === 'later') {
      if (c.state !== 'candidate')
        project(
          await items.respond(a, c.itemId, { expectedRevision, response: 'later', until: next }),
          c
        );
    } else if (action === 'done' || action === 'dismiss') {
      const target = c.state === 'candidate' ? 'dismissed' : action === 'done' ? 'done' : 'dropped';
      project(await items.update(a, c.itemId, { expectedRevision, state: target }, owner), c);
    } else {
      project(
        await items.update(
          a,
          c.itemId,
          {
            expectedRevision,
            ...(c.state === 'candidate' ? { state: 'open' } : {}),
            nextActor: action === 'waiting' ? 'other' : 'owner',
            reviewAt: next
          },
          owner
        ),
        c
      );
    }
  } else if (action === 'dismiss' || action === 'done')
    c.state = action === 'done' ? 'done' : 'dismissed';
  if (action === 'later') c.snooze = next;
  else delete c.snooze;
  if (!closed(c)) c.nextCheck = next;
  c.revision++;
  state.notices = state.notices.filter((n) => n.cardId !== c.id);
  state.nextPoll = Math.min(state.nextPoll, Date.parse(next));
}
