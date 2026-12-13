import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { newEntityId } from '@keeco/ids';
import { SqliteDatabase, schemaMismatches, sqliteEngine } from '@keeco/storage';
import { openSqliteAccountIdentityStore } from '@keeco/identity';
import { openSqliteProjects, openSqliteSessionStore } from '@keeco/session';
import {
  highlightEvidenceItemsTable,
  highlightOpsTable,
  highlightProjectFeaturesTable,
  highlightSuppressionsTable,
  highlightUserStateTable,
  humanSourceEventKey,
  openSqliteHighlights
} from '@keeco/highlights';
import { openTestLocalOwner } from './helpers/local-owner.js';
import { openSqliteCoreMemory } from './helpers/local-stores.js';

it.each([false, true])(
  'migrates old favorite ownership atomically and preserves evidence (foreign=%s)',
  async (foreign) => {
    const root = await mkdtemp(join(tmpdir(), 'keeco-highlight-upgrade-'));
    const path = join(root, 'owner.sqlite');
    let db = await SqliteDatabase.open(path);
    try {
      const accounts = await openSqliteAccountIdentityStore(db, {
        sessionTtlMs: 60_000,
        rememberMeTtlMs: 60_000
      });
      const previous = await accounts.localDefault({ ip: null, userAgent: null });
      const legacyId = previous.login.principal.authentication.accountId;
      const owner = await (await openTestLocalOwner(db)).ensure();
      await openSqliteSessionStore(db);
      await openSqliteProjects(db);
      // Stop at the real immutable v1 schema, exactly like an upgrade from that release.
      const beforeUpgrade = new Proxy(db, {
        get(target, key) {
          if (key === 'migrate')
            return async (...args: Parameters<SqliteDatabase['migrate']>) => {
              if (args[0] === 'highlights' && args[1] === 2)
                throw new Error('before-owner-upgrade');
              return target.migrate(...args);
            };
          const value = Reflect.get(target, key);
          return typeof value === 'function' ? value.bind(target) : value;
        }
      });
      await expect(openSqliteHighlights(beforeUpgrade)).rejects.toThrow('before-owner-upgrade');
      const id = newEntityId(),
        subject = foreign ? newEntityId() : legacyId;
      const facts = JSON.stringify({
        id,
        scope: { kind: 'personal', id: subject },
        source: {
          kind: 'memory_record',
          id: newEntityId(),
          memoryScope: { kind: 'personal', id: subject }
        },
        note: '保留原文',
        eventKey: 'historical-memory'
      });
      await db.query('INSERT INTO highlights VALUES(?,?,?,?,?)', [
        id,
        owner.tenantId,
        owner.userId,
        'historical-memory',
        facts
      ]);
      await db.query('INSERT INTO highlight_preferences VALUES(?,?,?,?)', [id, subject, 1, 1]);
      if (foreign) {
        await expect(openSqliteHighlights(db)).rejects.toThrow();
        expect((await db.query('SELECT facts FROM highlights')).rows[0]?.facts).toBe(facts);
        expect(
          (await db.query('SELECT account_id FROM highlight_preferences')).rows[0]?.account_id
        ).toBe(subject);
        expect(
          (
            await db.query(
              "SELECT name FROM sqlite_master WHERE name='host_highlight_facts_backup'"
            )
          ).rows
        ).toHaveLength(0);
      } else {
        await openSqliteHighlights(db);
        await db.close();
        db = await SqliteDatabase.open(path);
        await openSqliteHighlights(db);
        expect(
          (
            await db.query(
              'SELECT id,scope_kind,scope_id,type,source_kind,source_id,note,source_event_key FROM highlights'
            )
          ).rows
        ).toEqual([
          {
            id,
            scope_kind: 'personal',
            scope_id: owner.ownerId,
            type: 'memory_change',
            source_kind: 'memory_record',
            source_id: JSON.parse(facts).source.id,
            note: '保留原文',
            source_event_key: 'historical-memory'
          }
        ]);
        expect((await db.query('SELECT * FROM highlight_user_state')).rows).toEqual([
          {
            user_id: owner.ownerId,
            highlight_id: id,
            hidden: 1,
            pinned: 1,
            pin_updated_at: null
          }
        ]);
        expect(
          (await db.query('SELECT facts FROM host_highlight_facts_backup')).rows[0]?.facts
        ).toBe(facts);
        expect(
          (await db.query('SELECT account_id FROM host_highlight_preferences_backup')).rows[0]
            ?.account_id
        ).toBe(legacyId);
        expect((await db.query('PRAGMA foreign_key_check')).rows).toEqual([]);
      }
    } finally {
      await db.close();
      await rm(root, { recursive: true, force: true });
    }
  }
);

it('upgrades v2 projections and recovery copies without erasing append-only memory or changing favorite IDs', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-withdrawal-upgrade-'));
  const path = join(root, 'owner.sqlite');
  let db = await SqliteDatabase.open(path);
  try {
    const owner = await (await openTestLocalOwner(db)).ensure();
    await openSqliteSessionStore(db);
    await openSqliteProjects(db);
    const legacy = new Proxy(db, {
      get(target, key) {
        if (key === 'migrate')
          return async (...args: Parameters<SqliteDatabase['migrate']>) => {
            if (args[0] === 'highlights' && args[1] === 3) throw Error('stop at v2');
            return target.migrate(...args);
          };
        const value = Reflect.get(target, key);
        return typeof value === 'function' ? value.bind(target) : value;
      }
    });
    await expect(openSqliteHighlights(legacy)).rejects.toThrow('stop at v2');
    await openSqliteCoreMemory(db, async () => []);
    const markers = new Map<string, string>();
    for (const [scenario, bodies] of Object.entries({
      appended: ['retained', 'retained plus more'],
      restored: ['withdrawn', 'replacement', 'withdrawn'],
      orphaned: []
    })) {
      const id = newEntityId(),
        sourceId = newEntityId(),
        text = bodies[0] ?? 'missing source';
      markers.set(scenario, id);
      if (bodies.length) {
        const at = new Date().toISOString();
        await db.query(
          `INSERT INTO memory_records(id,scope_kind,scope_id,title,body,revision,enabled,private,deleted,created_at,updated_at)
          VALUES(?1,'global',?1,'',?2,?3,1,0,0,?4,?4)`,
          [sourceId, bodies.at(-1)!, bodies.length, at]
        );
        for (const [index, body] of bodies.entries())
          await db.query(
            `INSERT INTO memory_versions(record_id,revision,data,command_id,enabled,erased,updated_at)
            VALUES(?,?,?,?,1,0,?)`,
            [sourceId, index + 1, JSON.stringify({ body, deleted: false }), newEntityId(), at]
          );
      }
      const facts = JSON.stringify({
        id,
        revision: 1,
        title: text,
        note: text,
        excerpt: text,
        source: { id: sourceId, kind: 'memory_record', locator: { quote: text } },
        occurrence: { revision: 1 }
      });
      await db.query('INSERT INTO highlights VALUES(?,?,?,?,?)', [
        id,
        owner.tenantId,
        owner.userId,
        id,
        facts
      ]);
      await db.query('INSERT INTO host_highlight_facts_backup VALUES(?,?)', [id, facts]);
    }
    await openSqliteHighlights(db);
    await db.close();
    db = await SqliteDatabase.open(path);
    await openSqliteProjects(db);
    await openSqliteSessionStore(db);
    await openSqliteHighlights(db);
    for (const [scenario, id] of markers) {
      const [row] = (
        await db.query(
          'SELECT id,revision,redacted,title,note,excerpt,occurrence,source_locator FROM highlights WHERE id=?',
          [id]
        )
      ).rows;
      expect(row).toMatchObject(
        scenario === 'appended'
          ? { id, revision: 1, redacted: 0, excerpt: 'retained' }
          : {
              id,
              revision: 2,
              redacted: 1,
              title: '来源已不可用',
              note: null,
              excerpt: null,
              occurrence: '{}',
              source_locator: null
            }
      );
      const backup = (
        await db.query('SELECT facts FROM host_highlight_facts_backup WHERE id=?', [id])
      ).rows[0]!.facts;
      expect(JSON.parse(String(backup))).toMatchObject(
        scenario === 'appended'
          ? { id, revision: 1, excerpt: 'retained' }
          : { id, revision: 2, redacted: true, excerpt: null, note: null, occurrence: null }
      );
      if (scenario !== 'appended')
        expect(backup).not.toContain(scenario === 'restored' ? 'withdrawn' : 'missing source');
    }
  } finally {
    await db.close();
    await rm(root, { recursive: true, force: true });
  }
});

it('upgrades stored favorites to relational rows that keep evidence, curation and withdrawal', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-highlight-relational-'));
  const path = join(root, 'owner.sqlite');
  let db = await SqliteDatabase.open(path);
  try {
    const owner = await (await openTestLocalOwner(db)).ensure();
    const sessions = await openSqliteSessionStore(db);
    await openSqliteProjects(db);
    const sessionId = newEntityId(),
      quoted = newEntityId(),
      evidence = newEntityId();
    await sessions.createSession({
      tenantId: owner.tenantId,
      sessionId,
      workspaceId: 'default',
      ownerType: 'human',
      ownerId: owner.userId,
      title: 'upgrade',
      now: new Date()
    });
    for (const [itemId, text] of [
      [quoted, 'alpha beta'],
      [evidence, 'supporting context']
    ] as const)
      await db.query(
        "INSERT INTO session_items(id,session_id,tenant_id,kind,payload,updated_at) VALUES(?,?,?,'user_message',?,'1970-01-01T00:00:00.000Z')",
        [itemId, sessionId, owner.tenantId, JSON.stringify({ text })]
      );
    const legacy = new Proxy(db, {
      get(target, key) {
        if (key === 'migrate')
          return async (...args: Parameters<SqliteDatabase['migrate']>) => {
            if (args[0] === 'highlights' && args[1] === 4) throw Error('stop at v3');
            return target.migrate(...args);
          };
        const value = Reflect.get(target, key);
        return typeof value === 'function' ? value.bind(target) : value;
      }
    });
    await expect(openSqliteHighlights(legacy)).rejects.toThrow('stop at v3');
    const id = newEntityId(),
      locator = { itemId: quoted, quote: 'alpha' };
    const eventKey = `session_item:${sessionId}:${quoted}:${createHash('sha256').update(JSON.stringify(locator)).digest('hex')}`;
    const facts = JSON.stringify({
      id,
      eventKey,
      scope: { kind: 'session', id: sessionId },
      type: 'decision',
      actor: { kind: 'human', id: owner.userId, task: null },
      title: 'alpha',
      note: '保留的备注',
      excerpt: 'alpha',
      reason: null,
      source: { kind: 'session_item', id: quoted, sessionId, available: true, locator },
      occurrence: { revision: 3, nested: { summary: 'alpha' } },
      evidence: [{ itemId: evidence, text: 'supporting context', role: 'user_message' }],
      status: 'dismissed',
      revision: 2,
      featured: true,
      featureProjectId: 'project-1',
      createdAt: '2026-11-01T08:00:00.000Z',
      updatedAt: '2026-11-02T08:00:00.000Z',
      dismissedAt: '2026-11-02T08:00:00.000Z'
    });
    await db.transaction([
      {
        sql: 'INSERT INTO highlights VALUES(?,?,?,?,?)',
        params: [id, owner.tenantId, owner.userId, eventKey, facts]
      },
      { sql: 'INSERT INTO host_highlight_facts_backup VALUES(?,?)', params: [id, facts] },
      {
        sql: 'INSERT INTO highlight_preferences VALUES(?,?,?,?)',
        params: [id, owner.ownerId, 1, 1]
      },
      {
        sql: 'INSERT INTO highlight_ops VALUES(?,?,?,?,?)',
        params: [newEntityId(), id, owner.userId, 'create', Date.parse('2026-11-01T08:00:00.000Z')]
      }
    ]);

    for (const _open of ['upgrade', 'reopen', 'reopen again']) {
      if (_open !== 'upgrade') {
        await db.close();
        db = await SqliteDatabase.open(path);
      }
      await openSqliteHighlights(db);
    }
    expect(
      (
        await db.query(
          `SELECT scope_kind,scope_id,type,status,revision,redacted,note,source_locator,occurrence,
            source_event_key,created_at,dismissed_at FROM highlights WHERE id=?`,
          [id]
        )
      ).rows.map((row) => ({
        ...row,
        source_locator: JSON.parse(String(row.source_locator)),
        occurrence: JSON.parse(String(row.occurrence))
      }))
    ).toEqual([
      {
        scope_kind: 'session',
        scope_id: sessionId,
        type: 'decision',
        status: 'dismissed',
        revision: 2,
        redacted: 0,
        note: '保留的备注',
        source_locator: locator,
        occurrence: { revision: 3, nested: { summary: 'alpha' }, evidenceItemIds: [evidence] },
        source_event_key: humanSourceEventKey(sessionId, locator),
        created_at: '2026-11-01T08:00:00.000Z',
        dismissed_at: '2026-11-02T08:00:00.000Z'
      }
    ]);
    expect((await db.query('SELECT * FROM highlight_evidence_items')).rows).toEqual([
      { highlight_id: id, item_id: evidence }
    ]);
    expect((await db.query('SELECT * FROM highlight_user_state')).rows).toEqual([
      { user_id: owner.ownerId, highlight_id: id, hidden: 1, pinned: 1, pin_updated_at: null }
    ]);
    expect(
      (await db.query('SELECT project_id,highlight_id,created_by FROM highlight_project_features'))
        .rows
    ).toEqual([{ project_id: 'project-1', highlight_id: id, created_by: owner.userId }]);
    expect((await db.query('SELECT op,actor_kind,actor_id,at FROM highlight_ops')).rows).toEqual([
      { op: 'create', actor_kind: 'human', actor_id: owner.userId, at: '2026-11-01T08:00:00.000Z' }
    ]);
    expect((await db.query('PRAGMA foreign_key_check')).rows).toEqual([]);
    const engine = sqliteEngine(db);
    for (const table of [
      highlightEvidenceItemsTable,
      highlightSuppressionsTable,
      highlightUserStateTable,
      highlightOpsTable,
      highlightProjectFeaturesTable
    ])
      expect(await schemaMismatches(engine, table)).toEqual([]);

    const store = await openSqliteHighlights(db);
    const actor = { tenantId: owner.tenantId, userId: owner.userId };
    expect(await store.read(actor, id)).toMatchObject({
      id,
      status: 'dismissed',
      note: '保留的备注',
      hiddenForMe: true,
      pinnedForMe: true,
      evidence: [{ itemId: evidence, text: 'supporting context' }],
      source: { available: true, locator }
    });
    // The rekeyed source finds the upgraded favorite instead of minting another.
    expect(
      await store.create(actor, {
        scope: { kind: 'session', sessionId },
        type: 'decision',
        source: { kind: 'session_item', sessionId, itemId: quoted, quote: 'alpha' }
      })
    ).toMatchObject({ id, status: 'active' });
    expect((await db.query('SELECT count(*) AS n FROM highlights')).rows).toEqual([{ n: 1 }]);

    await db.query('DELETE FROM session_items WHERE id=?', [evidence]);
    expect(
      (
        await db.query(
          'SELECT redacted,title,note,excerpt,occurrence,source_locator FROM highlights WHERE id=?',
          [id]
        )
      ).rows
    ).toEqual([
      {
        redacted: 1,
        title: '来源已不可用',
        note: null,
        excerpt: null,
        occurrence: '{}',
        source_locator: null
      }
    ]);
    const backup = String(
      (await db.query('SELECT facts FROM host_highlight_facts_backup WHERE id=?', [id])).rows[0]!
        .facts
    );
    expect(JSON.parse(backup)).toMatchObject({ redacted: true, note: null, excerpt: null });
    expect(backup).not.toContain('保留的备注');
    expect(await store.read(actor, id)).toBeNull();
  } finally {
    await db.close();
    await rm(root, { recursive: true, force: true });
  }
});
