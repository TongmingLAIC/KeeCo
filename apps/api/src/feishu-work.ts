import { createHash } from 'node:crypto';
import type { AutomationNotifySink } from '@keeco/automation';
import type {
  FeishuWorkRead,
  FeishuWorkSettings,
  FeishuWorkView,
  FeishuWorkPreview,
  FeishuWorkFinding
} from '@keeco/contracts';
import { newEntityId } from '@keeco/ids';
import { requireCollaboration } from './collaboration-bridge.js';
import type { OwnerItems } from '@keeco/execution-plane';
import type { ResidentAgent, ResidentAgentOwner as Actor } from './resident-agent-store.js';
import type { createFeishuWorkReader } from './personal/feishu-work-reader.js';
import { WorkSourceError } from './personal/feishu-work-reader-authority.js';
import {
  WorkStore,
  requireReview,
  ReviewError,
  type ReviewState,
  type WorkSnapshot
} from './feishu-work-store.js';
import {
  commitFindings,
  releaseCandidates,
  localClock,
  respondToFinding,
  syncItems,
  trackedRecords,
  type Answer
} from './feishu-work-cards.js';

type Reader = ReturnType<typeof createFeishuWorkReader>;
type Options = {
  actor: () => Promise<Actor | null>;
  home: (a: Actor) => Promise<ResidentAgent | null>;
  store: WorkStore;
  items: OwnerItems;
  reader: Reader;
  notify?: AutomationNotifySink;
  generate: (
    a: Actor,
    model: string,
    prompt: string,
    requestId: string,
    signal: AbortSignal,
    validate: () => Promise<void>
  ) => Promise<string>;
  now?: () => Date;
};
export function reviewFailure(error: unknown) {
  if (error instanceof ReviewError || error instanceof WorkSourceError) return error.message;
  if (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError'))
    return '检查已中断，请稍后重试。';
  return '飞书检查未完成，请检查账号、模型和所选资料权限后重试。';
}
const digest = (input: unknown) => createHash('sha256').update(JSON.stringify(input)).digest('hex');
const ownerKey = (a: Actor) => JSON.stringify([a.tenantId, a.ownerId, a.userId]);
const empty = (): FeishuWorkView => ({
  revision: 0,
  enabled: false,
  findings: [],
  coverage: [],
  running: false
});
const due = (s: ReviewState, now: Date) =>
  s.cards.some(
    (c) =>
      !c.hidden &&
      !['done', 'dismissed'].includes(c.state) &&
      (c.snooze ? [c.snooze] : [c.nextCheck, c.reviewAt]).some(
        (t) => t && Date.parse(t) <= now.valueOf()
      )
  );
const scopeDigest = ({
  installationId,
  connectionId,
  mail,
  chatIds,
  approvals,
  purchase
}: FeishuWorkSettings) =>
  digest([installationId, connectionId, mail, [...chatIds].sort(), approvals, purchase]);
function quiet(home: ResidentAgent, now: Date) {
  if (!home.quietHours) return false;
  const { start, end, timeZone } = JSON.parse(home.quietHours);
  const time = new Intl.DateTimeFormat('en-GB', {
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
    timeZone
  }).format(now);
  return start < end ? time >= start && time < end : time >= start || time < end;
}
type Preview = {
  id: string;
  owner: string;
  home: string;
  expires: number;
  settings: FeishuWorkSettings;
  cursors: Record<string, string>;
};
export class FeishuWork {
  private readonly now: () => Date;
  private previewed: Preview | undefined;
  private readonly lifetime = new AbortController();
  private running: { controller: AbortController; work: Promise<void> } | undefined;
  private nextWake = 0;
  constructor(private readonly o: Options) {
    this.now = o.now ?? (() => new Date());
  }
  async close() {
    this.lifetime.abort();
    this.previewed = undefined;
    await this.running?.work.catch(() => {});
  }
  private async active(a: Actor, home?: string) {
    this.lifetime.signal.throwIfAborted();
    const owner = await this.o.actor();
    requireReview(owner && ownerKey(a) === ownerKey(owner), '请使用当前本机账号。', 403);
    const r = await this.o.home(a);
    requireReview(
      r &&
        r.ownerId === a.ownerId &&
        r.ownerUserId === a.userId &&
        (!home || home === r.homeSessionId) &&
        r.status === 'active',
      '请先恢复本人 KeeBot 的后台运行。'
    );
    return r;
  }
  private async check(a: Actor, s: WorkSnapshot, signal: AbortSignal) {
    signal.throwIfAborted();
    const home = await this.active(a, s.data?.home);
    requireReview(await this.o.store.current(a, s));
    signal.throwIfAborted();
    return home;
  }
  private async verify(a: Actor, s: WorkSnapshot, signal: AbortSignal) {
    const state = s.data;
    requireReview(state?.enabled);
    await this.o.reader.verify(state.settings, a, signal, state.cursors);
    return this.check(a, s, signal);
  }
  async view(a: Actor): Promise<FeishuWorkView> {
    const s = await this.o.store.load(a);
    const data = s.data;
    if (!data) return { ...empty(), revision: s.revision };
    const result: FeishuWorkView = {
      ...empty(),
      enabled: data.enabled,
      revision: s.revision,
      settings: data.settings,
      updatedAt: data.updatedAt,
      managedItemIds: data.cards.flatMap((c) =>
        c.itemId && (data.enabled || c.state === 'candidate') ? [c.itemId] : []
      ),
      ...(data.checkedAt ? { checkedAt: data.checkedAt } : {}),
      ...(data.briefAt ? { briefAt: data.briefAt } : {}),
      running: !!data.lease && data.lease.until > this.now().valueOf()
    };
    if (!data.enabled) return result;
    try {
      await this.verify(a, s, AbortSignal.timeout(12000));
      await syncItems(a, this.o.items, data);
      result.coverage = data.coverage;
      if (data.error) result.error = data.error;
      else
        result.findings = data.cards
          .filter((c) => !c.hidden && !c.snooze && !['done', 'dismissed'].includes(c.state))
          .map((c) => {
            const {
              itemRevision: _,
              nextCheck,
              hidden: _hidden,
              snooze: _s,
              reviewId: _run,
              ...card
            } = c;
            return { ...card, ...(nextCheck ? { reviewAt: nextCheck } : {}) };
          });
    } catch (error) {
      result.error = reviewFailure(error);
    }
    return result;
  }
  async preview(a: Actor, settings: FeishuWorkSettings): Promise<FeishuWorkPreview> {
    const home = (await this.active(a)).homeSessionId;
    const signal = AbortSignal.any([this.lifetime.signal, AbortSignal.timeout(120000)]);
    const revalidate = async () => {
      signal.throwIfAborted();
      await this.active(a, home);
    };
    const now = this.now();
    const result = await this.o.reader.read(settings, {
      actor: a,
      signal,
      now,
      cursors: {},
      tracked: [],
      revalidate
    });
    const check = async () => {
      await this.o.reader.verify(settings, a, signal, result.cursors);
      await revalidate();
    };
    const blocked = () => ({ previewId: '', coverage: result.coverage, findings: [] });
    try {
      await check();
    } catch (e) {
      result.coverage.push({
        source: '授权',
        checkedAt: now.toISOString(),
        complete: false,
        read: 0,
        gaps: [reviewFailure(e)]
      });
      return blocked();
    }
    if (!result.coverage.some((c) => c.complete || c.read > 0)) return blocked();
    const findings = await requireCollaboration().judge(settings, result.records, now, (prompt) =>
      this.o.generate(a, settings.modelId, prompt, newEntityId(), signal, check)
    );
    await check();
    const id = newEntityId();
    // A preview never commits the read window. Activation must re-read it under the confirmed grant.
    const cursors = Object.fromEntries(
      Object.entries(result.cursors).filter(
        ([key]) => key === 'appIdentity' || key === 'userIdentity'
      )
    );
    this.previewed = {
      id,
      settings,
      owner: ownerKey(a),
      home,
      cursors,
      expires: this.now().valueOf() + 300000
    };
    return { previewId: id, coverage: result.coverage, findings: findings.slice(0, 5) };
  }
  async configure(
    a: Actor,
    command: {
      action: 'check' | 'enable' | 'pause' | 'remove' | 'resume';
      previewId?: string | undefined;
      revision: number;
    }
  ) {
    const s = await this.o.store.load(a);
    requireReview(s.revision === command.revision);
    let data = s.data;
    const action = command.action;
    let keepCards = false;
    const now = this.now();
    if (action === 'check') {
      requireReview(data?.enabled);
      await this.launch(a, true);
      return this.view(a);
    }
    if (action === 'enable') {
      const p = this.previewed;
      requireReview(
        p && p.id === command.previewId && p.owner === ownerKey(a) && p.expires > now.valueOf(),
        '预览已过期，请重新预览后确认。'
      );
      await this.active(a, p.home);
      await this.o.reader.verify(p.settings, a, AbortSignal.timeout(12000), p.cursors);
      data = {
        home: p.home,
        settings: p.settings,
        id: newEntityId(),
        enabled: true,
        updatedAt: now.toISOString(),
        nextPoll: 0,
        coverage: [],
        cursors: p.cursors,
        cards: [],
        notices: []
      };
      const prior = s.data;
      if (prior) {
        if (prior.budget) data.budget = prior.budget;
        keepCards =
          prior.home === p.home &&
          scopeDigest(prior.settings) === scopeDigest(p.settings) &&
          prior.cursors.userIdentity === p.cursors.userIdentity &&
          prior.cursors.appIdentity === p.cursors.appIdentity;
        if (keepCards) {
          data.cards = prior.cards.map((c) => ({ ...c, hidden: true }));
          if (prior.briefAt) data.briefAt = prior.briefAt;
          if (prior.separated) data.separated = prior.separated;
        }
      }
      this.previewed = undefined;
    } else {
      requireReview(data);
      if (action === 'remove') data = null;
      else {
        if (action === 'resume') await this.active(a, data.home);
        data.enabled = action === 'resume';
        data.updatedAt = now.toISOString();
        data.nextPoll = 0;
        data.notices = [];
        delete data.lease;
        if (data.enabled) data.error = '正在重新核对来源。';
      }
    }
    await this.o.store.write(a, s, data, {
      configure: true,
      requireActive: !!data?.enabled,
      commit: async (_tx, items) => {
        if ((action === 'remove' || (action === 'enable' && !keepCards)) && s.data)
          await releaseCandidates(a, items, s.data);
      }
    });
    this.running?.controller.abort();
    this.nextWake = 0;
    if (data?.enabled) this.wake();
    return this.view(a);
  }
  async respond(a: Actor, answer: Answer) {
    const s = await this.o.store.load(a);
    const data = s.data;
    requireReview(data?.enabled && !data.error);
    await this.verify(a, s, AbortSignal.timeout(12000));
    delete data.lease;
    await this.o.store.write(a, s, data, {
      requireActive: true,
      commit: async (_tx, items) => {
        await syncItems(a, items, data);
        await respondToFinding(a, items, data, answer, this.now());
      }
    });
    this.running?.controller.abort();
    this.nextWake = 0;
    if (answer.action === 'recheck' || answer.action === 'separate') await this.launch(a, true);
    return this.view(a);
  }
  wake() {
    if (this.lifetime.signal.aborted || this.running || this.now().valueOf() < this.nextWake)
      return;
    this.nextWake = this.now().valueOf() + 15000;
    void this.launch().catch(() => {});
  }
  private async launch(actor?: Actor, force = false): Promise<void> {
    if (this.running) {
      const current = this.running;
      await current.work.catch(() => {});
      if (!current.controller.signal.aborted && !force) return;
      if (this.running && this.running !== current) return this.running.work;
    }
    const controller = new AbortController();
    const signal = AbortSignal.any([
      this.lifetime.signal,
      controller.signal,
      AbortSignal.timeout(150000)
    ]);
    const work = this.tick(signal, force, actor).finally(() => {
      if (this.running?.controller === controller) this.running = undefined;
    });
    this.running = { controller, work };
    return work;
  }
  private async tick(signal: AbortSignal, force: boolean, requested?: Actor) {
    const a = await this.o.actor();
    if (!a || (requested && ownerKey(requested) !== ownerKey(a))) return;
    let s = await this.o.store.load(a);
    const now = this.now();
    const before = s.data;
    if (!before?.enabled || (before.lease && before.lease.until > now.valueOf())) return;
    const clock = localClock(before.settings, now);
    const brief =
      clock.time >= before.settings.briefTime &&
      (!before.briefAt || localClock(before.settings, new Date(before.briefAt)).day !== clock.day);
    if (
      !force &&
      before.nextPoll > now.valueOf() &&
      (before.error || (!due(before, now) && !brief))
    ) {
      if (before.notices.length && !before.error) await this.deliver(a, s, signal);
      return;
    }
    await this.active(a, before.home);
    s = await this.o.store.claim(a, s, now);
    const data = s.data!;
    const runId = data.lease!.id;
    try {
      const revalidate = async () => {
        await this.check(a, s, signal);
      };
      const tracked = trackedRecords(data);
      const result = await this.o.reader.read(data.settings, {
        actor: a,
        signal,
        now,
        cursors: data.cursors,
        tracked: tracked.slice(0, 60),
        revalidate
      });
      if (tracked.length > 60)
        result.coverage.push({
          source: '跟进复查',
          read: 0,
          checkedAt: now.toISOString(),
          complete: false,
          gaps: ['本轮最多逐条复查 60 份来源，已优先处理主动跟进和紧急事项。']
        });
      const check = async () => {
        await this.o.reader.verify(data.settings, a, signal, result.cursors);
        await revalidate();
      };
      await check();
      const findings = await this.analyse(a, data, result, now, signal, async () => {
        await check();
        const { day } = localClock(data.settings, now);
        const calls = data.budget?.day === day ? data.budget.calls : 0;
        requireReview(calls < 24, '已达到每日分析预算。');
        data.budget = { day, calls: calls + 1 };
        // Saved before the paid call, so a failed, paused or interrupted review still counts it.
        s = await this.o.store.write(a, s, data, { requireActive: true });
        return check;
      });
      await check();
      data.cursors = result.cursors;
      data.coverage = result.coverage;
      data.checkedAt = now.toISOString();
      data.nextPoll =
        now.valueOf() + (data.settings.approvals || data.settings.chatIds.length ? 120000 : 300000);
      delete data.error;
      delete data.lease;
      s = await this.o.store.write(a, s, data, {
        requireActive: true,
        commit: async (tx, items) => {
          signal.throwIfAborted();
          await commitFindings(a, items, data, findings, runId, now);
          await tx.query(
            'UPDATE feishu_work_reviews SET finished_at=?,outcome=?,read_count=?,finding_count=? WHERE id=?',
            [
              this.now().toISOString(),
              result.coverage.every((c) => c.complete) ? 'complete' : 'partial',
              result.records.length,
              findings.length,
              runId
            ]
          );
          signal.throwIfAborted();
        }
      });
    } catch (error) {
      // Never advance a cursor on a failed analysis, including a failed transaction.
      const old = await this.o.store.load(a);
      if (old.data?.lease?.id === runId) {
        delete old.data.lease;
        old.data.error = reviewFailure(error);
        old.data.nextPoll = now.valueOf() + 120000;
        await this.o.store.write(a, old, old.data, {
          commit: async (tx) => {
            await tx.query(
              "UPDATE feishu_work_reviews SET finished_at=?,outcome='failed' WHERE id=?",
              [this.now().toISOString(), runId]
            );
          }
        });
      }
      if (force) throw error;
      return;
    }
    if (data.notices.length) await this.deliver(a, s, signal);
  }
  private async analyse(
    a: Actor,
    data: ReviewState,
    result: FeishuWorkRead,
    now: Date,
    signal: AbortSignal,
    charge: () => Promise<() => Promise<void>>
  ): Promise<FeishuWorkFinding[]> {
    const hash = digest(
      result.records.map((r) => (r.source === 'approval' ? { ...r, at: '' } : r))
    );
    if (hash === data.lastInput && !due(data, now) && !data.error)
      return data.cards
        .filter((c) => !c.hidden)
        .map(
          ({ key, level, title, summary, reason, action, draft, dueAt, reviewAt, refs, gaps }) => ({
            key,
            level,
            title,
            summary,
            reason,
            action,
            refs,
            gaps,
            ...(draft ? { draft } : {}),
            ...(dueAt ? { dueAt } : {}),
            ...(reviewAt ? { reviewAt } : {})
          })
        );
    const findings = await requireCollaboration().judge(
      data.settings,
      result.records,
      now,
      async (prompt) => {
        const check = await charge();
        return this.o.generate(a, data.settings.modelId, prompt, newEntityId(), signal, check);
      },
      data.cards,
      data.separated
    );
    data.lastInput = hash;
    return findings;
  }
  private async deliver(a: Actor, s: WorkSnapshot, signal: AbortSignal) {
    const data = s.data!;
    if (!data.notices.length || !this.o.notify) return;
    const home = await this.verify(a, s, signal);
    if (quiet(home, this.now())) return;
    await syncItems(a, this.o.items, data);
    const live = data.cards.filter(
      (c) =>
        !c.hidden && !c.snooze && !['done', 'dismissed'].includes(c.state) && c.level !== 'resolved'
    );
    const pending = data.notices.filter((n) => live.some((c) => !n.cardId || n.cardId === c.id));
    const n = pending.at(-1);
    if (n) {
      const focus = pending.length === 1 ? n.cardId : undefined;
      await this.check(a, s, signal);
      await this.o.notify.create({
        tenantId: a.tenantId,
        userId: a.userId,
        sourceKey: 'feishu-work:' + n.id,
        title:
          pending.length > 1
            ? '多项飞书工作有更新'
            : focus
              ? '飞书工作需要核实'
              : '飞书工作简报已更新',
        body: '打开 KeeBot 查看最新依据和未核实的资料。',
        actionRoute: '/kee?view=follow-up' + (focus ? '&finding=' + focus : ''),
        actionLabel: '查看',
        level: 'info'
      });
    }
    data.notices = [];
    await this.o.store.write(a, s, data, { requireActive: true });
  }
}
