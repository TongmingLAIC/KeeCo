import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { newEntityId } from '@keeco/ids';
import { openSqliteSessionStore, type AppendEventInput } from '@keeco/session';
import { SqliteDatabase } from '@keeco/storage';
import { expect, it } from 'vitest';
import { briefHistoryQuery, listBriefHistory } from '../host/brief-history.js';

const owner = { tenantId: 'tenant', userId: 'owner', ownerId: 'local-owner' };
const workspaceId = 'test-workspace';
const signal = new AbortController().signal;

function issue(title: string, date: string, partial = false, planId?: string): AppendEventInput {
  const eventId = newEntityId();
  const runId = newEntityId();
  const callId = newEntityId();
  return {
    eventId,
    type: 'plugin.delivery',
    source: { kind: 'run', id: runId, eventId },
    actor: { type: 'service', id: 'plugin-host' },
    cause: { runId, callId },
    itemId: `plugin-delivery:${runId}:${callId}`,
    audience: 'members',
    payload: {
      runId,
      callId,
      title: '知识订阅 · 图文简报',
      document: {
        kind: 'brief',
        title,
        items: [{ headline: title + '正文标题', body: '正文' }]
      },
      pluginDelivery: {
        packageKey: 'knowledge-subscription',
        operation: 'knowledge.brief',
        partial,
        artifactId: newEntityId(),
        evidenceId: newEntityId(),
        mediaType: 'text/markdown',
        ...(planId ? { subscriptionPlanId: planId } : {})
      }
    },
    occurredAt: new Date(date)
  };
}

it('recovers weeks of delivered brief issues from SQLite and respects Session visibility', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'keeco-brief-history-'));
  const path = join(dir, 'history.sqlite');
  let db = await SqliteDatabase.open(path);
  try {
    let sessions = await openSqliteSessionStore(db);
    const create = async (userId: string) => {
      const sessionId = newEntityId();
      await sessions.createSession({
        sessionId,
        tenantId: owner.tenantId,
        workspaceId,
        ownerType: 'human',
        ownerId: userId,
        title: '订阅',
        now: new Date('2026-12-01T03:00:00Z')
      });
      return sessionId;
    };
    const sessionId = await create(owner.userId);
    const otherSession = await create('another-user');
    const current = issue('本周简报', '2026-12-10T16:00:00Z');
    await sessions.appendEvents(owner, sessionId, [
      issue('上周简报', '2026-12-10T15:59:59Z'),
      current,
      issue('部分交付', '2026-12-12T03:00:00Z', true),
      issue('未到日期', '2026-12-17T16:00:00Z')
    ]);
    await sessions.appendEvents(owner, otherSession, [
      issue('其他人的简报', '2026-12-11T05:00:00Z')
    ]);

    await db.close();
    db = await SqliteDatabase.open(path);
    sessions = await openSqliteSessionStore(db);
    const week = (day: string) => listBriefHistory(sessions, workspaceId, owner, { day }, signal);
    await expect(week('2026-12-17')).resolves.toMatchObject({
      issues: [
        {
          id: current.eventId,
          itemId: current.itemId,
          sessionId,
          title: '本周简报',
          headlines: ['本周简报正文标题']
        }
      ],
      next: null
    });
    expect((await week('2026-12-10')).issues.map((entry) => entry.title)).toEqual(['上周简报']);
    await sessions.appendEvents(
      owner,
      sessionId,
      Array.from({ length: 22 }, (_, index) => issue('早期简报 ' + index, '2026-12-02T05:00:00Z'))
    );
    const first = await week('2026-12-03');
    const second = await listBriefHistory(
      sessions,
      workspaceId,
      owner,
      briefHistoryQuery.parse({ day: '2026-12-03', before: first.next }),
      signal
    );
    expect(first.issues).toHaveLength(20);
    expect(second.issues).toHaveLength(2);
    expect(new Set([...first.issues, ...second.issues].map((item) => item.id)).size).toBe(22);
    expect(second.next).toBeNull();
    const session = await sessions.getSession(owner, sessionId);
    await sessions.setLifecycle(owner, sessionId, 'tombstoned', session!.revision, new Date());
    await expect(week('2026-12-17')).resolves.toEqual({ issues: [], next: null });
  } finally {
    await db.close();
    await rm(dir, { recursive: true, force: true });
  }
});

it('validates calendar dates and cursors', () => {
  expect(briefHistoryQuery.safeParse({ day: '2026-02-29' }).success).toBe(false);
  expect(briefHistoryQuery.safeParse({ day: '2026-12-10', before: 'invalid' }).success).toBe(false);
  const before = '2026-12-10T08:30:00.000Z|' + newEntityId();
  expect(briefHistoryQuery.parse({ day: '2026-12-10', before }).before).toEqual(before.split('|'));
  expect(briefHistoryQuery.safeParse({ day: '2026-12-10', planId: '' }).success).toBe(false);
  expect(briefHistoryQuery.parse({ day: '2026-12-10' }).planId).toBeUndefined();
});

it('narrows a week to the briefs of one plan and pages over the others', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'keeco-brief-history-plan-'));
  const path = join(dir, 'history.sqlite');
  const db = await SqliteDatabase.open(path);
  try {
    const sessions = await openSqliteSessionStore(db);
    const sessionId = newEntityId();
    await sessions.createSession({
      sessionId,
      tenantId: owner.tenantId,
      workspaceId,
      ownerType: 'human',
      ownerId: owner.userId,
      title: '订阅',
      now: new Date('2026-12-01T03:00:00Z')
    });
    const mine = newEntityId();
    const other = newEntityId();
    // Other plans' briefs and one without a plan sit between this plan's own,
    // so paging must step over them rather than count them.
    await sessions.appendEvents(
      owner,
      sessionId,
      Array.from({ length: 22 }, (_, index) =>
        issue('本方案 ' + index, '2026-12-05T05:00:00Z', false, mine)
      )
    );
    await sessions.appendEvents(owner, sessionId, [
      issue('其他方案', '2026-12-06T05:00:00Z', false, other),
      issue('未记录方案', '2026-12-06T05:00:00Z'),
      issue('其他方案更早', '2026-12-02T05:00:00Z', false, other)
    ]);
    const week = (query: Record<string, unknown> = {}) =>
      listBriefHistory(
        sessions,
        workspaceId,
        owner,
        briefHistoryQuery.parse({ day: '2026-12-10', ...query }),
        signal
      );

    const all = await week();
    expect(all.issues).toHaveLength(20);
    expect(all.issues.some((entry) => entry.planId === other)).toBe(true);
    expect(all.issues.some((entry) => entry.planId === undefined)).toBe(true);

    const first = await week({ planId: mine });
    expect(first.issues).toHaveLength(20);
    expect(first.issues.every((entry) => entry.planId === mine)).toBe(true);
    expect(first.issues.every((entry) => entry.title.startsWith('本方案'))).toBe(true);
    expect(first.next).not.toBeNull();
    const second = await listBriefHistory(
      sessions,
      workspaceId,
      owner,
      briefHistoryQuery.parse({ day: '2026-12-10', planId: mine, before: first.next }),
      signal
    );
    expect(second.issues).toHaveLength(2);
    expect(second.issues.every((entry) => entry.planId === mine)).toBe(true);
    expect(second.next).toBeNull();
    expect(new Set([...first.issues, ...second.issues].map((item) => item.id)).size).toBe(22);

    // A plan that never delivered reads as an empty week, not as everyone's briefs.
    const none = await week({ planId: newEntityId() });
    expect(none).toEqual({ issues: [], next: null });
  } finally {
    await db.close();
    await rm(dir, { recursive: true, force: true });
  }
});
