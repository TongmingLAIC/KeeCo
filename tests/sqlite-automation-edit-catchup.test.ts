import {
  checkCatchupEdit,
  checkOnceZoneEdit,
  checkRescheduleAfterEdit
} from './helpers/automation-edit-catchup.js';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { SqliteDatabase } from '@keeco/storage';
import { openSqliteAutomationStore } from '@keeco/automation';
import { newEntityId } from '@keeco/ids';

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'keeco-automation-edit-'));
  const db = await SqliteDatabase.open(join(root, 'isolated.sqlite'));
  let now = new Date('2026-10-01T00:00:00Z');
  const store = await openSqliteAutomationStore(db, { now: () => now });
  return {
    root,
    db,
    store,
    actor: { tenantId: newEntityId(), userId: newEntityId() },
    advance: (value: string) => {
      now = new Date(value);
    }
  };
}

it('keeps the missed-occurrence cursor when an unrelated field is edited', async () => {
  const { root, db, store, actor, advance } = await fixture();
  try {
    const task = await store.write(actor, {
      name: 'Daily',
      prompt: 'Run',
      agentId: newEntityId(),
      enabled: true,
      schedule: { kind: 'daily', time: '09:00', timezone: 'Asia/Shanghai' },
      idempotencyKey: 'create'
    });
    expect(task.nextDueAt).toBe('2026-10-01T01:00:00.000Z');

    // Two days of downtime: the dispatcher has not materialized the backlog yet.
    advance('2026-10-03T12:00:00Z');
    const renamed = await store.write(actor, { name: 'Renamed', patchFields: ['name'] }, task.id);
    // Editing the name must not skip the Oct 1/2/3 occurrences.
    expect(renamed.nextDueAt).toBe('2026-10-01T01:00:00.000Z');

    for (let pass = 0; pass < 3; pass++) await store.materializeDue();
    expect((await store.listRuns(actor)).map((run) => run.scheduledAt).sort()).toEqual([
      '2026-10-01T01:00:00.000Z',
      '2026-10-02T01:00:00.000Z',
      '2026-10-03T01:00:00.000Z'
    ]);
  } finally {
    await db.close();
    await rm(root, { recursive: true, force: true });
  }
});

it('re-anchors the cursor when the schedule itself changes', async () => {
  const { root, db, store, actor, advance } = await fixture();
  try {
    const task = await store.write(actor, {
      name: 'Daily',
      prompt: 'Run',
      agentId: newEntityId(),
      enabled: true,
      schedule: { kind: 'daily', time: '09:00', timezone: 'Asia/Shanghai' },
      idempotencyKey: 'create'
    });
    advance('2026-10-03T12:00:00Z');
    const moved = await store.write(
      actor,
      {
        schedule: { kind: 'daily', time: '10:00', timezone: 'Asia/Shanghai' },
        patchFields: ['schedule']
      },
      task.id
    );
    // A real schedule edit resumes from now instead of replaying the old backlog.
    expect(moved.nextDueAt).toBe('2026-10-04T02:00:00.000Z');
  } finally {
    await db.close();
    await rm(root, { recursive: true, force: true });
  }
});

it('freezes overdue execution inputs across edits and receipt retries', async () => {
  const { root, db, store, actor, advance } = await fixture();
  try {
    await checkCatchupEdit(store, actor, advance);
  } finally {
    await db.close();
    await rm(root, { recursive: true, force: true });
  }
});

it('keeps an overdue one-shot when only its display timezone changes', async () => {
  const { root, db, store, actor, advance } = await fixture();
  try {
    await checkOnceZoneEdit(store, actor, advance);
  } finally {
    await db.close();
    await rm(root, { recursive: true, force: true });
  }
});

it('drops obsolete catch-up inputs when a new schedule fires inside their interval', async () => {
  const { root, db, store, actor, advance } = await fixture();
  try {
    await checkRescheduleAfterEdit(store, actor, advance);
  } finally {
    await db.close();
    await rm(root, { recursive: true, force: true });
  }
});
