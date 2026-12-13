import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { newEntityId } from '@keeco/ids';
import { SqliteDatabase } from '@keeco/storage';
import { openSqliteAccountIdentityStore } from '@keeco/identity';
import { openSqliteSkillStore, SkillService, PersonalSkillOwner } from '@keeco/skills';
import { ensureTestLocalOwner } from './helpers/local-owner.js';

it('migrates personal skill ownership with an exact backup while preserving revision evidence and access boundaries', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-owner-skills-'));
  let db = await SqliteDatabase.open(join(root, 'state.sqlite'));
  try {
    const legacy = await openSqliteAccountIdentityStore(db, {
      sessionTtlMs: 60000,
      rememberMeTtlMs: 60000
    });
    const login = await legacy.localDefault({ ip: null, userAgent: null });
    const accountId = login.login.principal.authentication.accountId;
    const service = new SkillService(await openSqliteSkillStore(db));
    const original = await service.createFromInstruction({
      tenantId: login.tenantId,
      actor: accountId,
      name: '个人方法',
      instruction: '先核对原始记录，再汇总金额。'
    });
    const revision = await service.getRevision(login.tenantId, original.latestRevisionId!);
    const { revision: before } = (await db.query('SELECT revision FROM skill_owner_state'))
      .rows[0]!;
    const owner = await ensureTestLocalOwner(db);
    expect(owner.ownerId).not.toBe(accountId);
    const backup = [
      {
        tenant_id: owner.tenantId,
        revision: before,
        state: JSON.stringify({ skills: [[original.id, { createdBy: accountId }]] })
      }
    ];
    const migratedService = new SkillService(await openSqliteSkillStore(db));
    const personal = new PersonalSkillOwner(migratedService, async (subjectId: string) => ({
      subjectId,
      tenantId: owner.tenantId
    }));
    const read = await personal.read(owner.ownerId, original.id);
    expect(read.skill).toMatchObject({
      id: original.id,
      key: original.key,
      createdBy: owner.ownerId,
      latestRevisionId: original.latestRevisionId
    });
    expect(await migratedService.getRevision(owner.tenantId, original.latestRevisionId!)).toEqual(
      revision
    );
    expect((await db.query('SELECT * FROM skill_local_owner_backup')).rows).toEqual(backup);
    await expect(personal.read(accountId, original.id)).rejects.toMatchObject({
      code: 'skill_not_found'
    });
    await expect(personal.read(newEntityId(), original.id)).rejects.toMatchObject({
      code: 'skill_not_found'
    });
    await personal.update(owner.ownerId, {
      id: original.id,
      expectedRevisionId: original.latestRevisionId!,
      instruction: '先按币种分组，再核对汇总。'
    });
    await db.close();
    db = await SqliteDatabase.open(join(root, 'state.sqlite'));
    const reopened = new SkillService(await openSqliteSkillStore(db));
    expect((await reopened.getSkill(owner.tenantId, { id: original.id })).createdBy).toBe(
      owner.ownerId
    );
    expect(await reopened.getRevision(owner.tenantId, original.latestRevisionId!)).toEqual(
      revision
    );
    expect((await db.query('SELECT * FROM skill_local_owner_backup')).rows).toEqual(backup);
  } finally {
    await db.close();
    await rm(root, { recursive: true, force: true });
  }
});
