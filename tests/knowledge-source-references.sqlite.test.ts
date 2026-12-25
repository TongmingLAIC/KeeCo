import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { SqliteDatabase } from '@keeco/storage';
import { newEntityId } from '@keeco/ids';
import { KnowledgeSubscriptionPlans } from '../packages/plugins/src/modules/knowledge-subscription/host/plans.js';
import { initializeCdnSettings } from '../packages/plugins/src/modules/knowledge-subscription/host/cdn-settings.js';
import type { LocalPluginAdmission } from '../packages/plugin-platform/src/composition/local-authority-contracts.js';

it.each(
  ['News "Lab"', String.raw`News\Lab`].flatMap((name) =>
    ['rename', 'remove', 'concurrent rename'].map((operation) => ({ name, operation }))
  )
)('keeps plan references consistent when $operation handles $name', async ({ name, operation }) => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-source-references-'));
  const db = await SqliteDatabase.open(join(root, 'isolated.sqlite'));
  try {
    const sources = JSON.stringify([{ name: 'Builtin', listing: 'https://builtin.example/news' }]);
    const sourcesPath = join(root, 'sources.json');
    await writeFile(sourcesPath, sources);
    await db.migrate('knowledge-subscription-host-settings', 1, [
      {
        sql: 'CREATE TABLE knowledge_subscription_host_settings (key TEXT PRIMARY KEY,value TEXT NOT NULL)'
      }
    ]);
    await initializeCdnSettings(db);
    const admission: LocalPluginAdmission = {
      resolve: vi.fn().mockResolvedValue({}),
      assert: async () => {},
      withCommit: async (_actor, _binding, task) => task()
    };
    const plans = new KnowledgeSubscriptionPlans(
      db,
      {
        configuration: {
          sourcesPath,
          sourcesSha256: createHash('sha256').update(sources).digest('hex')
        }
      },
      admission,
      async () => ({
        listing: 'https://source.example/news',
        articles: [{ title: 'News', url: 'https://source.example/item' }]
      }),
      async () => {}
    );
    await plans.initialize();
    const actor = { tenantId: newEntityId(), userId: newEntityId(), ownerId: newEntityId() };
    const sourceId = newEntityId();
    await db.query(
      'INSERT INTO knowledge_subscription_sources (id,owner_id,name,listing) VALUES(?,?,?,?)',
      [sourceId, actor.ownerId, name, 'https://source.example/news']
    );
    const plan = await plans.save(actor, {
      name: 'Saved plan',
      sources: [name, 'Builtin'],
      focus: '',
      days: 14,
      orientation: 'portrait'
    });
    if (operation === 'rename') await plans.updateSource(actor, { sourceId, name: 'Renamed' });
    else if (operation === 'remove') await plans.removeSource(actor, { sourceId });
    else {
      const coordinate = db.coordinate.bind(db);
      let release!: () => void;
      const ready = new Promise<void>((resolve) => {
        release = resolve;
      });
      let waiting = 0;
      const spy = vi
        .spyOn(db, 'coordinate')
        .mockImplementation(async <T>(key: string, task: () => Promise<T>): Promise<T> => {
          if (key === 'knowledge-subscription-sources:' + actor.ownerId) {
            waiting++;
            if (waiting === 1) await ready;
            else if (waiting === 2) release();
          }
          return coordinate(key, task);
        });
      try {
        await Promise.all(
          ['First', 'Second'].map((name) => plans.updateSource(actor, { sourceId, name }))
        );
      } finally {
        spy.mockRestore();
      }
    }
    const row = (
      await db.query(
        'SELECT sources,days,orientation FROM knowledge_subscription_plans WHERE id=?',
        [plan.id]
      )
    ).rows[0]!;
    const finalName = (
      await db.query('SELECT name FROM knowledge_subscription_sources WHERE id=?', [sourceId])
    ).rows[0]?.name;
    expect(JSON.parse(String(row.sources))).toEqual(
      operation === 'remove' ? ['Builtin'] : [String(finalName), 'Builtin']
    );
    // A source change rewrites only the source list; the plan's own window and
    // canvas are not its to touch.
    expect(row.days).toBe(14);
    expect(row.orientation).toBe('portrait');
  } finally {
    await db.close();
    await rm(root, { recursive: true, force: true });
  }
});

// A plan saved before the look-back window and the video canvas existed must
// still load, and read as the defaults: five days, following the host.
it('gives plans saved before the window and canvas existed their defaults', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-plan-upgrade-'));
  const db = await SqliteDatabase.open(join(root, 'isolated.sqlite'));
  try {
    const sources = JSON.stringify([{ name: 'Builtin', listing: 'https://builtin.example/news' }]);
    const sourcesPath = join(root, 'sources.json');
    await writeFile(sourcesPath, sources);
    // The plans table as an older build left it: no days, no orientation.
    await db.migrate('knowledge-subscription-plans', 1, [
      {
        sql: `CREATE TABLE knowledge_subscription_plans (
        id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, name TEXT NOT NULL, sources TEXT NOT NULL,
        focus TEXT NOT NULL, version INTEGER NOT NULL, UNIQUE(owner_id,name)
      )`
      }
    ]);
    const ownerId = newEntityId();
    const old = newEntityId();
    await db.query(
      'INSERT INTO knowledge_subscription_plans(id,owner_id,name,sources,focus,version) VALUES(?,?,?,?,?,?)',
      [old, ownerId, '旧方案', JSON.stringify(['Builtin']), '', 3]
    );
    await db.migrate('knowledge-subscription-host-settings', 1, [
      {
        sql: 'CREATE TABLE knowledge_subscription_host_settings (key TEXT PRIMARY KEY,value TEXT NOT NULL)'
      }
    ]);
    await initializeCdnSettings(db);
    const plans = new KnowledgeSubscriptionPlans(
      db,
      {
        configuration: {
          sourcesPath,
          sourcesSha256: createHash('sha256').update(sources).digest('hex')
        }
      },
      {
        resolve: vi.fn().mockResolvedValue({}),
        assert: async () => {},
        withCommit: async (_actor, _binding, task) => task()
      },
      async () => ({ listing: 'https://source.example/news', articles: [] }),
      async () => {}
    );
    await plans.initialize();
    const actor = { tenantId: newEntityId(), userId: newEntityId(), ownerId };
    const listed = await plans.list(actor);
    expect(listed.plans).toEqual([
      {
        id: old,
        name: '旧方案',
        sources: ['Builtin'],
        focus: '',
        days: 5,
        orientation: 'follow',
        version: 3
      }
    ]);
    // The version is untouched: reading an old plan is not an edit of it.
    const saved = await plans.save(
      actor,
      {
        name: '旧方案',
        sources: ['Builtin'],
        focus: '',
        days: 30,
        orientation: 'landscape',
        version: 3
      },
      old
    );
    expect(saved).toMatchObject({ id: old, version: 4, days: 30, orientation: 'landscape' });
  } finally {
    await db.close();
    await rm(root, { recursive: true, force: true });
  }
});
