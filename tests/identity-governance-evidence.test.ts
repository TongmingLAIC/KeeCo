import { afterEach, describe, expect, it } from 'vitest';
import { newEntityId } from '@keeco/ids';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import type { StorageEngine } from '@keeco/storage/driver';
import {
  identityGovernanceReceipt,
  identityGovernanceSnapshot,
  verifyIdentityGovernanceEvidence,
  type IdentityAuditEntry
} from '@keeco/identity';
import { openIdentityDirectory, type IdentityDirectory } from './helpers/identity-directory.js';

const opened: IdentityDirectory[] = [];
afterEach(async () => {
  for (const directory of opened.splice(0)) await directory.close();
});

/** A directory holding a member of the entry's tenant whose bindings are exactly the entry's resolved roles. */
async function recordedDirectory(original: IdentityAuditEntry): Promise<IdentityDirectory> {
  const directory = await openIdentityDirectory();
  opened.push(directory);
  await directory.seedUser({
    id: original.resourceId,
    tenantId: original.tenantId,
    roles: ['model_admin']
  });
  const { rows } = await directory.engine.query(
    "SELECT id FROM identity_roles WHERE code = 'model_admin'"
  );
  (original.payload.resolvedRoles as { id: string }[])[0]!.id = String(rows[0]!['id']);
  return directory;
}

function entry(): IdentityAuditEntry {
  return {
    tenantId: newEntityId(),
    actorUserId: newEntityId(),
    action: 'identity.roles.replace',
    resourceType: 'user',
    resourceId: newEntityId(),
    at: '2026-10-31T00:00:00.000Z',
    ipAddress: '127.0.0.1',
    userAgent: 'transport-sentinel',
    payload: {
      roles: ['model_admin'],
      resolvedRoles: [{ id: newEntityId(), code: 'model_admin', scope: 'tenant' }],
      governance: {
        schemaVersion: 1,
        policyVersion: 'identity-role-governance-v1',
        actorRoles: ['tenant_admin'],
        requiredPermission: null
      }
    }
  };
}

describe('original identity governance history evidence', () => {
  it('exports only the safe snapshot and verifies the exact revision and owner scope', () => {
    const original = entry();
    const receipt = identityGovernanceReceipt(newEntityId(), original);
    if (receipt.status !== 'recorded') throw new Error('Missing receipt');
    expect(verifyIdentityGovernanceEvidence(receipt.basis, original)).toEqual(
      identityGovernanceSnapshot(original)
    );
    expect(JSON.stringify(identityGovernanceSnapshot(original))).not.toContain(
      'transport-sentinel'
    );
    expect(
      verifyIdentityGovernanceEvidence({ ...receipt.basis, revision: '2' }, original)
    ).toBeNull();
    expect(
      verifyIdentityGovernanceEvidence({ ...receipt.basis, authority: 'device' }, original)
    ).toBeNull();
    expect(
      verifyIdentityGovernanceEvidence(receipt.basis, { ...original, actorUserId: newEntityId() })
    ).toBeNull();
  });
  it('leaves old, incomplete and inconsistent audit records unproven', () => {
    const original = entry();
    expect(identityGovernanceReceipt('42', original)).toEqual({ status: 'legacy-incomplete' });
    expect(
      identityGovernanceReceipt(newEntityId(), { ...original, payload: { roles: ['model_admin'] } })
    ).toEqual({ status: 'legacy-incomplete' });
    expect(
      identityGovernanceReceipt(newEntityId(), {
        ...original,
        payload: { ...original.payload, roles: ['tenant_admin'] }
      })
    ).toEqual({ status: 'legacy-incomplete' });
    expect(identityGovernanceSnapshot({ ...original, payload: null as never })).toBeNull();
  });
  it('keeps staged receipts unreadable until commit and detaches caller objects', async () => {
    const original = entry();
    const { audit, transactor, engine, db } = await recordedDirectory(original);
    // A second connection sees only committed rows.
    const outside = new DatabaseSync(db.path, { readOnly: true });
    const committed = {
      query: async (sql: string, params: readonly SQLInputValue[] = []) => ({
        rows: outside.prepare(sql).all(...params),
        changes: 0
      })
    } as unknown as StorageEngine;
    try {
      const receipt = await transactor.within(async (handle) => {
        const pending = audit.record(original, handle);
        (original.payload.roles as string[])[0] = 'tenant_admin';
        const value = await pending;
        if (value.status !== 'recorded') throw new Error('Missing receipt');
        expect(await audit.readGovernanceEvidence(committed, value.basis)).toBeNull();
        return value;
      });
      expect(await audit.readGovernanceEvidence(committed, receipt.basis)).toMatchObject({
        command: { roles: ['model_admin'] }
      });
      const snapshot = (await audit.readGovernanceEvidence(engine, receipt.basis))!;
      snapshot.actorUserId = newEntityId();
      expect((await audit.readGovernanceEvidence(engine, receipt.basis))?.actorUserId).not.toBe(
        snapshot.actorUserId
      );
    } finally {
      outside.close();
    }
  });
  it('never exposes a receipt for a rolled-back audit transaction', async () => {
    const original = entry();
    const directory = await recordedDirectory(original);
    let ref: ReturnType<typeof identityGovernanceReceipt> | undefined;
    await expect(
      directory.transactor.within(async (handle) => {
        ref = await directory.audit.record(original, handle);
        throw new Error('commit failed');
      })
    ).rejects.toThrow('commit failed');
    expect(ref?.status).toBe('recorded');
    if (ref?.status === 'recorded')
      expect(await directory.audit.readGovernanceEvidence(directory.engine, ref.basis)).toBeNull();
    expect(await directory.auditEntries()).toHaveLength(0);
  });
});
