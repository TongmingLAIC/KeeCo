import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { newEntityId } from '@keeco/ids';
import { applyCoreMemorySchema } from '@keeco/local-schema';
import { postgresEngine, SqliteDatabase, sqliteEngine } from '@keeco/storage';
import { parseResourceMemoryMaterials } from '@keeco/plugins/memory';
import { PgCoreMemoryProvider } from '../packages/execution-plane/src/core-memory-provider.js';
import { personalRecall } from '../packages/plugins/src/modules/memory/personal-recall.js';
import { teamMethodBlock } from '../packages/plugins/src/modules/memory/work-methods.js';
import { ensureTestLocalOwner } from './helpers/local-owner.js';

vi.mock('@keeco/storage', async (original) => ({
  ...(await original<typeof import('@keeco/storage')>()),
  postgresEngine: vi.fn()
}));

// Run the Web policy and account resolver against disposable storage. The identity queries
// use numbered placeholders and row locks. SQLite holds the whole transaction instead.
function webProvider(db: SqliteDatabase) {
  const engine = sqliteEngine(db);
  vi.mocked(postgresEngine).mockReturnValue({
    ...engine,
    transact: (work) =>
      engine.transact((tx) =>
        work({
          ...tx,
          query: (sql, values) =>
            tx.query(
              sql.replace(/\$\d+(?:::boolean)?/g, '?').replace(/ FOR SHARE OF [a-z,]+/g, ''),
              values?.map((value) => (typeof value === 'boolean' ? Number(value) : value))
            )
        })
      )
  });
  return new PgCoreMemoryProvider({} as ConstructorParameters<typeof PgCoreMemoryProvider>[0]);
}

it.each(['organization', 'team'])(
  'admits %s methods only for a live member audience and administrator edits',
  async (kind) => {
    const root = await mkdtemp(join(tmpdir(), 'keeco-organization-memory-'));
    const db = await SqliteDatabase.open(join(root, 'isolated.sqlite'));
    const provider = webProvider(db);
    try {
      await ensureTestLocalOwner(db);
      await applyCoreMemorySchema(db);
      await db.transaction([
        {
          script: true,
          sql: `ALTER TABLE identity_tenants ADD COLUMN sso_required INTEGER NOT NULL DEFAULT 0;
      CREATE TABLE projects(id TEXT,tenant_id TEXT,owner_user_id TEXT,owner_account_id TEXT,lifecycle TEXT,name TEXT);
      CREATE TABLE agents(id TEXT,tenant_id TEXT,created_by TEXT,name TEXT);
      CREATE TABLE sessions(id TEXT,tenant_id TEXT,owner_type TEXT,owner_id TEXT,lifecycle TEXT);
      CREATE TABLE session_memberships(session_id TEXT, principal_type TEXT,principal_id TEXT,status TEXT);`
        }
      ]);
      const tenantId = newEntityId(),
        other = newEntityId(),
        sessionId = newEntityId();
      const now = new Date().toISOString();
      for (const id of [tenantId, other])
        await db.query(
          "INSERT INTO identity_tenants(id,name,kind,created_at) VALUES(?,'Workspace',?,?)",
          [id, kind, now]
        );
      const member = async (admin = false) => {
        const id = newEntityId(),
          accountId = newEntityId();
        await db.query(
          "INSERT INTO identity_users(id,tenant_id,email,display_name,created_at,updated_at) VALUES(?,?,?,'Test',?,?)",
          [id, tenantId, id + '@example.test', now, now]
        );
        await db.query('INSERT INTO identity_accounts(id,created_at) VALUES(?,?)', [
          accountId,
          now
        ]);
        await db.query(
          'INSERT INTO identity_account_memberships(id,account_id,user_id,tenant_id,created_at) VALUES(?,?,?,?,?)',
          [newEntityId(), accountId, id, tenantId, now]
        );
        if (admin)
          await db.query(
            "INSERT INTO identity_user_roles(user_id,role_id) SELECT ?,id FROM identity_roles WHERE code='tenant_admin'",
            [id]
          );
        await db.query("INSERT INTO session_memberships VALUES(?,'human',?,'active')", [
          sessionId,
          id
        ]);
        return { actor: { user: { id, tenantId } }, accountId };
      };
      const owner = await member(true),
        reader = await member();
      await db.query("INSERT INTO sessions VALUES(?,?,'human',?,'open')", [
        sessionId,
        tenantId,
        owner.actor.user.id
      ]);
      const method = teamMethodBlock({
        name: '四眼核对',
        scenes: ['结算审核'],
        steps: '逐笔比对凭据和结算金额。'
      });
      const write = (user: typeof owner) =>
        provider.core.saveDocument(user.actor, {
          scope: { kind: 'team', id: tenantId },
          commandId: newEntityId(),
          memory: { text: '本周结算。\n' + method + '\n原始凭据存档。' },
          enabled: true,
          private: false
        });
      await expect(write(reader)).rejects.toMatchObject({ code: 'memory_denied' });
      const saved = await write(owner);
      const request = { tenantId, sessionId, userId: reader.actor.user.id };
      const read = async () => parseResourceMemoryMaterials(await provider.readMaterials(request));
      const received = await read();
      expect(received.materials.map((m) => m.text)).toEqual([
        '本周结算。\n',
        method,
        '\n原始凭据存档。'
      ]);
      expect(
        received.materials.every(
          (m) => m.source.id === saved.id && m.source.revision === String(saved.revision)
        )
      ).toBe(true);
      expect(
        personalRecall(received.materials, { prompt: '做结算审核', previous: [] }).priority.map(
          (m) => m.text
        )
      ).toEqual([method]);
      expect(
        personalRecall(received.materials, { prompt: '日常记录', previous: [] }).items.map(
          (m) => m.text
        )
      ).not.toContain(method);
      expect(await provider.authorizeHistory(request, received)).toBe(true);
      expect(await provider.authorizeInspection(request, received)).toBe(true);
      const currentMany = provider.core.currentMany.bind(provider.core);
      vi.spyOn(provider.core, 'currentMany').mockImplementationOnce(async (...args) => {
        const records = await currentMany(...args);
        await db.query("UPDATE session_memberships SET status='removed' WHERE principal_id=?", [
          request.userId
        ]);
        return records;
      });
      const observe = vi.fn();
      await expect(provider.readMaterials(request, observe)).rejects.toThrow(
        'memory_destination_denied'
      );
      expect(observe).not.toHaveBeenCalled();
      await expect(read()).rejects.toThrow('memory_destination_denied');
      await expect(provider.authorizeInspection(request, received)).rejects.toThrow(
        'memory_destination_denied'
      );
      await db.query("UPDATE session_memberships SET status='active' WHERE principal_id=?", [
        request.userId
      ]);
      await db.query('DELETE FROM identity_user_roles WHERE user_id=?', [owner.actor.user.id]);
      await expect(write(owner)).rejects.toMatchObject({ code: 'memory_denied' });
      await db.query("UPDATE identity_accounts SET status='disabled' WHERE id=?", [
        owner.accountId
      ]);
      expect((await read()).materials).toEqual([]);
      expect(await provider.authorizeHistory(request, received)).toBe(false);
      expect(await provider.authorizeInspection(request, received)).toBe(false);
      await db.query("UPDATE identity_accounts SET status='active' WHERE id=?", [owner.accountId]);
      await db.query('UPDATE identity_account_memberships SET tenant_id=? WHERE account_id=?', [
        other,
        owner.accountId
      ]);
      expect((await read()).materials).toEqual([]);
      await db.query('UPDATE identity_account_memberships SET tenant_id=? WHERE account_id=?', [
        tenantId,
        owner.accountId
      ]);
      expect((await read()).materials).toEqual(received.materials);
      await db.query("UPDATE identity_account_memberships SET status='left' WHERE account_id=?", [
        reader.accountId
      ]);
      await expect(read()).rejects.toMatchObject({ code: 'memory_denied' });
      await expect(provider.authorizeHistory(request, received)).rejects.toMatchObject({
        code: 'memory_denied'
      });
    } finally {
      provider.close();
      await provider.drain();
      await db.close();
      await rm(root, { recursive: true, force: true });
    }
  }
);
