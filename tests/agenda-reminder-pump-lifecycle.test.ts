import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { SqliteDatabase } from '@keeco/storage';
import { openSqliteAuthorityCeilingSource } from '@keeco/identity';
import type { AgendaReminderBatch } from '@keeco/contracts';
import {
  createAgendaService,
  startAgendaReminderPump,
  type AgendaInvocation
} from '@keeco/plugins/agenda';
import { ensureTestLocalOwner } from './helpers/local-owner.js';
import { openSqliteAgendaStore } from './helpers/local-stores.js';
const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});
const gate = () => {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
};
async function world() {
  const root = await mkdtemp(join(tmpdir(), 'keeco-agenda-pump-'));
  cleanup.push(() => rm(root, { recursive: true, force: true }));
  const db = await SqliteDatabase.open(join(root, 'isolated.sqlite'));
  cleanup.push(() => db.close());
  const owner = await ensureTestLocalOwner(db);
  const store = await openSqliteAgendaStore(db);
  const service = createAgendaService({
    store,
    now: () => new Date('2026-11-02T02:00:00.000Z'),
    validateAccount: async (id) => {
      if (id !== owner.ownerId) throw Error('wrong_owner');
    }
  });
  cleanup.push(async () => service.dispose());
  const event = await service.createPersonalEvent(owner.ownerId, 'original', {
    title: 'Private reminder',
    startsAt: '2026-11-02T02:03:00.000Z',
    endsAt: '2026-11-02T03:00:00.000Z'
  });
  const ceilings = await openSqliteAuthorityCeilingSource(db);
  const proof = await ceilings.ceiling({
    subject: { kind: 'local-owner', ownerId: owner.ownerId },
    workspaceId: 'personal'
  });
  if (!proof.ok || !proof.facts.localOwnerAuthentication) throw Error('owner_proof_missing');
  const invocation: AgendaInvocation = {
    kind: 'background',
    principal: {
      ...proof.facts.localOwnerAuthentication,
      scope: { tenantId: owner.tenantId, userId: owner.userId }
    }
  };
  return { db, owner, store, service, event, invocation };
}
for (const phase of ['invocation', 'storage'] as const)
  it(`does not send content after disposal while awaiting ${phase}`, async () => {
    const w = await world(),
      arrived = gate(),
      pending = gate();
    cleanup.push(async () => pending.release());
    const batches: AgendaReminderBatch[] = [];
    if (phase === 'storage') {
      const events = w.store.events.bind(w.store);
      w.store.events = async (owner) => {
        const rows = await events(owner);
        arrived.release();
        await pending.promise;
        return rows;
      };
    }
    const pump = startAgendaReminderPump(
      w.service,
      {
        account: async () => w.owner.ownerId,
        sync: async (batch) => {
          batches.push(batch);
          return {
            supported: true,
            shown: batch.reminders.map(({ eventId, revision }) => ({ eventId, revision })),
            failed: []
          };
        }
      },
      async () => {
        if (phase === 'invocation') {
          arrived.release();
          await pending.promise;
        }
        return w.invocation;
      }
    );
    cleanup.push(async () => {
      pending.release();
      await pump.dispose();
    });
    await arrived.promise;
    const stopping = pump.dispose();
    pending.release();
    await stopping;
    expect(batches.filter((batch) => batch.reminders.length)).toEqual([]);
    expect(batches.at(-1)).toEqual({ accountId: null, reminders: [] });
    expect((await w.store.events(w.owner.ownerId))[0]!.nativeReminderKey).toBeUndefined();
  });
for (const transition of ['stop', 'account-change'] as const)
  it(`does not persist a late host acknowledgement after ${transition}`, async () => {
    const w = await world(),
      arrived = gate(),
      pending = gate();
    let account: string | null = w.owner.ownerId;
    const batches: AgendaReminderBatch[] = [];
    const pump = startAgendaReminderPump(
      w.service,
      {
        account: async () => account,
        sync: async (batch) => {
          batches.push(batch);
          if (batch.reminders.length) {
            arrived.release();
            await pending.promise;
          }
          return {
            supported: true,
            shown: batch.reminders.map(({ eventId, revision }) => ({ eventId, revision })),
            failed: []
          };
        }
      },
      async () => w.invocation
    );
    cleanup.push(async () => {
      pending.release();
      await pump.dispose();
    });
    const tick = pump.tick();
    await arrived.promise;
    const stopping = transition === 'stop' ? pump.dispose() : undefined;
    if (transition === 'account-change') account = null;
    pending.release();
    await tick;
    await stopping;
    expect(batches.filter((batch) => batch.reminders.length)).toHaveLength(1);
    expect(batches.at(-1)).toEqual({ accountId: null, reminders: [] });
    expect((await w.store.events(w.owner.ownerId))[0]!.nativeReminderKey).toBeUndefined();
    if (transition === 'account-change') {
      account = w.owner.ownerId;
      await pump.tick();
      expect(batches.at(-1)?.reminders[0]?.announce).toBe(true);
      expect((await w.store.events(w.owner.ownerId))[0]!.nativeReminderKey).toBeTypeOf('string');
    }
  });
it('rechecks the current account after the awaited invocation and recovers on a later tick', async () => {
  const w = await world(),
    arrived = gate(),
    pending = gate();
  let account: string | null = w.owner.ownerId;
  const batches: AgendaReminderBatch[] = [];
  const pump = startAgendaReminderPump(
    w.service,
    {
      account: async () => account,
      sync: async (batch) => {
        batches.push(batch);
        return { supported: true, shown: [], failed: [] };
      }
    },
    async () => {
      arrived.release();
      await pending.promise;
      return w.invocation;
    }
  );
  cleanup.push(async () => {
    pending.release();
    await pump.dispose();
  });
  const tick = pump.tick();
  await arrived.promise;
  account = null;
  pending.release();
  await tick;
  expect(batches.every((batch) => batch.accountId === null)).toBe(true);
  account = w.owner.ownerId;
  await pump.tick();
  expect(batches.at(-1)?.reminders[0]?.eventId).toBe(w.event.id);
});

it('does not persist a receipt if disposal happens during the original post-send source revalidation', async () => {
  const w = await world(),
    arrived = gate(),
    pending = gate();
  let answered = false;
  const events = w.store.events.bind(w.store);
  w.store.events = async (owner) => {
    const rows = await events(owner);
    if (answered) {
      arrived.release();
      await pending.promise;
    }
    return rows;
  };
  const pump = startAgendaReminderPump(
    w.service,
    {
      account: async () => w.owner.ownerId,
      sync: async (batch) => {
        if (batch.reminders.length) answered = true;
        return {
          supported: true,
          shown: batch.reminders.map(({ eventId, revision }) => ({ eventId, revision })),
          failed: []
        };
      }
    },
    async () => w.invocation
  );
  cleanup.push(async () => {
    pending.release();
    await pump.dispose();
  });
  await arrived.promise;
  const stopping = pump.dispose();
  pending.release();
  await stopping;
  expect((await events(w.owner.ownerId))[0]!.nativeReminderKey).toBeUndefined();
});

it('rechecks stop after the awaited final owner lookup and never hands content to the host', async () => {
  const w = await world(),
    arrived = gate(),
    pending = gate();
  let reading = false;
  const events = w.store.events.bind(w.store);
  w.store.events = async (owner) => {
    reading = true;
    return events(owner);
  };
  const batches: AgendaReminderBatch[] = [];
  const pump = startAgendaReminderPump(
    w.service,
    {
      account: async () => {
        if (reading) {
          arrived.release();
          await pending.promise;
        }
        return w.owner.ownerId;
      },
      sync: async (batch) => {
        batches.push(batch);
        return { supported: true, shown: [], failed: [] };
      }
    },
    async () => w.invocation
  );
  cleanup.push(async () => {
    pending.release();
    await pump.dispose();
  });
  await arrived.promise;
  const stopping = pump.dispose();
  expect(pump.dispose()).toBe(stopping);
  pending.release();
  await stopping;
  expect(batches.every((batch) => batch.accountId === null)).toBe(true);
  expect((await events(w.owner.ownerId))[0]!.nativeReminderKey).toBeUndefined();
});
