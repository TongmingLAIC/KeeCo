import { expect, it, vi } from 'vitest';
import { newEntityId } from '@keeco/ids';
import { openSqliteAuthorityCeilingSource } from '@keeco/identity';
import { nativeSessionHistoryContext } from '@keeco/execution-plane';
import { SessionEvidenceReader } from '@keeco/execution-plane';
import { createLocalSessionMaintenanceSourceValidator } from '../apps/api/src/local-session-compaction.js';
import {
  historicalFixture,
  maintenanceFixture
} from './helpers/application-permission-dependencies.js';

it.each([
  [false, undefined],
  [true, undefined],
  ['twice', undefined],
  [false, 'result'],
  [false, 'arguments'],
  [true, 'result'],
  ['twice', 'arguments']
] as const)(
  'the production maintenance root consumes original Data bytes (%s, %s) and rechecks attachment ownership without borrowing a Run',
  async (summary, copyPart) => {
    const f = await historicalFixture(undefined, true, 'root-content', copyPart, summary);
    let reader: SessionEvidenceReader | undefined;
    const observedReaders = new Set<SessionEvidenceReader>();
    const original = SessionEvidenceReader.prototype.readMany;
    const observed = vi
      .spyOn(SessionEvidenceReader.prototype, 'readMany')
      .mockImplementation(function (this: SessionEvidenceReader, ...args) {
        observedReaders.add(this);
        return original.apply(this, args);
      });
    try {
      await nativeSessionHistoryContext(f.store, f.host.runtime.agentContext).assemble({
        runId: f.accessRun.id,
        snapshot: f.accessRun.input.sessionContext!,
        tools: []
      });
      observed.mockRestore();
      expect(observedReaders.size).toBe(1);
      reader = [...observedReaders][0];
      expect(reader).toBeDefined();
      const request = {
        purpose: 'session-compaction' as const,
        principal: f.run.input.principal!,
        sessionId: f.run.sessionId!,
        audience: 'members' as const,
        snapshotDigest: 'original',
        sections: f.accessRun.input.sessionContext!.sections
      };
      const runCount = (await f.db.query('SELECT COUNT(*) AS n FROM agent_runs')).rows[0]!.n;
      const validate = createLocalSessionMaintenanceSourceValidator({
        workspaceId: 'personal',
        owner: () => f.host.owners.current(),
        reader: () => reader,
        principal: async (owner) => {
          const result = await (
            await openSqliteAuthorityCeilingSource(f.db)
          ).ceiling({
            subject: { kind: 'local-owner', ownerId: owner.ownerId },
            workspaceId: 'personal'
          });
          if (!result.ok || !result.facts.localOwnerAuthentication)
            throw new Error('owner proof missing');
          return {
            ...f.run.input.principal!,
            localOwnerAuthentication: result.facts.localOwnerAuthentication
          };
        }
      });
      const { localOwnerAuthentication: originalProof, ...manualPrincipal } = request.principal;
      const manual = {
        ...request,
        principal: { ...manualPrincipal, source: 'http-session' as const },
        audience: 'owner' as const
      };
      await reader!.validateMaintenance(request);
      await validate(manual);
      expect(manual.principal).not.toHaveProperty('localOwnerAuthentication');
      await expect(
        validate({
          ...manual,
          principal: {
            ...manual.principal,
            localOwnerAuthentication: { ...originalProof!, ownerId: newEntityId() }
          }
        })
      ).rejects.toThrow('session_maintenance_access_denied');
      await f.setOriginalAttachmentOwned(false);
      await expect(reader!.validateMaintenance(request)).rejects.toThrow();
      await expect(validate(manual)).rejects.toThrow();
      await f.setOriginalAttachmentOwned(true);
      await reader!.validateMaintenance(request);
      await validate(manual);
      expect((await f.db.query('SELECT COUNT(*) AS n FROM agent_runs')).rows[0]!.n).toBe(runCount);
      expect((await f.store.getRun(f.run.id))!.binding).toEqual(f.run.binding);
      expect((await f.store.getRun(f.run.id))!.status).toBe('succeeded');
    } finally {
      observed.mockRestore();
      await f.close();
    }
  },
  60000
);

it('maintenance source enumeration requires the original reader lifetime and an enabled provider', async () => {
  const f = await maintenanceFixture();
  let saved: import('@keeco/execution-plane').ApplicationMaintenanceDependencyParent | undefined;
  try {
    await f.validate(async (request, parent) => {
      saved = parent;
      await f.permissions.assertApplicationMaintenanceSourcePermission(
        request,
        parent.sourceScope,
        'workspace.files.read',
        { path: 'reports/input.csv' }
      );
      await expect(
        f.permissions.assertApplicationMaintenanceSourcePermission(
          request,
          { ...parent.sourceScope },
          'workspace.files.read',
          { path: 'reports/input.csv' }
        )
      ).rejects.toThrow('session_maintenance_source_scope_required');
      await f.grant('deny');
      await expect(
        f.permissions.assertApplicationMaintenanceSourcePermission(
          request,
          parent.sourceScope,
          'workspace.files.read',
          { path: 'reports/input.csv' }
        )
      ).rejects.toThrow('application_maintenance_permission_required');
      await f.grant('allow');
    });
    await expect(
      f.permissions.assertApplicationMaintenanceSourcePermission(
        f.request,
        saved!.sourceScope,
        'workspace.files.read',
        { path: 'reports/input.csv' }
      )
    ).rejects.toThrow('session_maintenance_source_scope_required');
  } finally {
    await f.close();
  }
}, 60000);
