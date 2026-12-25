import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { newEntityId } from '@keeco/ids';
import { openSqliteSessionStore, type AppendEventInput } from '@keeco/session';
import { SqliteDatabase } from '@keeco/storage';
import { expect, it } from 'vitest';
import { latestPlanBrief } from '../host/brief-latest.js';

const owner = { tenantId: 'tenant', userId: 'owner', ownerId: 'local-owner' };
const workspaceId = 'test-workspace';
const signal = new AbortController().signal;
const plan = '01a208bb-1c64-773b-ac97-83c5d05bcba5';

function brief(
  title: string,
  date: string,
  options: { planId?: string; partial?: boolean } = {}
): AppendEventInput {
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
      title,
      document: { kind: 'brief', title, items: [{ headline: title + '标题', body: '正文' }] },
      pluginDelivery: {
        packageKey: 'knowledge-subscription',
        installationId: newEntityId(),
        operation: 'knowledge.brief',
        partial: options.partial ?? false,
        artifactId: newEntityId(),
        evidenceId: newEntityId(),
        mediaType: 'text/markdown',
        ...(options.planId ? { subscriptionPlanId: options.planId } : {})
      }
    },
    occurredAt: new Date(date)
  };
}

it('finds the newest complete brief of one plan in the owner’s sessions only', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'keeco-plan-brief-'));
  const path = join(dir, 'brief.sqlite');
  const db = await SqliteDatabase.open(path);
  try {
    const sessions = await openSqliteSessionStore(db);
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
    const first = await create(owner.userId);
    const second = await create(owner.userId);
    const otherPlan = await create(owner.userId);
    const someoneElse = await create('another-user');
    const newest = brief('手动生成的新简报', '2026-12-23T10:00:00Z', { planId: plan });
    await sessions.appendEvents(owner, first, [
      brief('较早的简报', '2026-12-20T10:00:00Z', { planId: plan }),
      brief('未完成的部分交付', '2026-12-24T10:00:00Z', { planId: plan, partial: true })
    ]);
    await sessions.appendEvents(owner, second, [newest]);
    await sessions.appendEvents(owner, otherPlan, [
      brief('另一个方案的简报', '2026-12-25T10:00:00Z', { planId: newEntityId() }),
      brief('没有记录方案的简报', '2026-12-25T10:00:00Z')
    ]);
    await sessions.appendEvents(owner, someoneElse, [
      brief('别人的简报', '2026-12-26T10:00:00Z', { planId: plan })
    ]);

    const found = await latestPlanBrief(sessions, workspaceId, owner, plan, signal);
    expect(found).toMatchObject({
      sessionId: second,
      itemId: newest.itemId,
      artifactId: (newest.payload as { pluginDelivery: { artifactId: string } }).pluginDelivery
        .artifactId,
      publishedAt: '2026-12-23T10:00:00.000Z',
      document: { kind: 'brief', title: '手动生成的新简报' }
    });
    expect(await latestPlanBrief(sessions, workspaceId, owner, newEntityId(), signal)).toBeNull();
  } finally {
    await db.close();
    await rm(dir, { recursive: true, force: true });
  }
});
