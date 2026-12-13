import { expect, it } from 'vitest';
import { newEntityId } from '@keeco/ids';
import { openSqliteAppStoreInstallations } from '@keeco/plugin-platform/resources';
import type { ExecutionPrincipal, BoundTool } from '@keeco/agent-runtime';
import { localResourceSourceBindings } from '../apps/api/src/plugin-resource-source-bindings.js';
import { credentialConsumptionFixture } from './helpers/app-store-credential-consumption.js';
import { testReceipt } from './helpers/app-store-preparation.js';

// Real isolated installation/credential stores. The preparation receipt is a
// protocol fixture; no provider transport or model is invoked by these tests.
async function fixture() {
  const f = await credentialConsumptionFixture();
  const installations = await openSqliteAppStoreInstallations(f.db);
  const target = {
    kind: 'local-device' as const,
    host: 'desktop' as const,
    hostId: f.local.deviceId
  };
  let active = true;
  let supportedCapabilities: string[] | undefined;
  const principal: ExecutionPrincipal = {
    tenantId: f.local.tenantId,
    workspaceId: f.local.tenantId,
    subject: { kind: 'user', id: f.local.userId },
    source: 'trusted-local',
    delegatedBy: null
  };
  const tool: BoundTool = {
    capability: 'agenda.events.read',
    capabilityVersion: '1',
    plugin: null,
    operations: []
  };
  const prepare = async (installationId: string | null = null) => {
    const plan = await installations.createPlan(
      f.owner,
      {
        installationId,
        itemId: f.item.id,
        versionId: f.item.head.versionId!,
        host: 'desktop',
        versionPolicy: 'fixed',
        configuration: [
          {
            itemId: f.item.id,
            values: { credential: { secretRef: f.use.secretRef }, calendarIds: ['calendar-one'] }
          }
        ]
      },
      target
    );
    const committed = await installations.commit(f.owner, plan.id, plan.id);
    const scope = {
      owner: f.owner,
      target,
      supported: plan.graph.map(({ itemId, versionId }) => ({ itemId, versionId }))
    };
    const operation = (await installations.claimPreparation(
      10000,
      scope,
      committed.installation.id
    ))!;
    await installations.completePreparation(
      operation.id,
      operation.attempt,
      testReceipt(operation, { kind: 'cordis', reference: 'source-bindings-protocol' }),
      scope
    );
    return committed.installation.id;
  };
  const bindings = localResourceSourceBindings({
    installations,
    withOwnerCommitGuard: (_principal, task) =>
      f.authority.consumeOwner(f.owner, f.local.deviceId, task),
    owner: async (candidate) => {
      if (
        !active ||
        candidate.tenantId !== principal.tenantId ||
        candidate.subject.id !== principal.subject.id
      )
        throw new Error('owner_unavailable');
      return f.owner;
    },
    adapters: () => [
      {
        itemId: f.item.id,
        capabilities: [tool.capability],
        selected: async () => true,
        resolve: async (owner, installationId, revisionId) => {
          const installation = (await installations.get(owner, installationId))!;
          const revision = (await installations.getRevision(
            owner,
            revisionId ?? installation.effectiveRevisionId!
          ))!;
          const plan = (await installations.getPlan(owner, revision.planId))!;
          const scope = {
            owner,
            target,
            supported: plan.graph.map(({ itemId, versionId }) => ({ itemId, versionId }))
          };
          if (!(await installations.getAdmittedRevision(owner, installationId, scope, revisionId)))
            throw new Error('not_admitted');
          return {
            ...(supportedCapabilities === undefined ? {} : { capabilities: supportedCapabilities }),
            scope,
            pin: {
              installationId,
              itemId: plan.itemId,
              revisionId: revision.id,
              versionId: plan.versionId,
              artifactDigest: plan.graph[0]!.artifactDigest
            },
            consume: (task) => f.authority.consume(owner, f.use, task)
          };
        }
      }
    ]
  });
  return {
    ...f,
    installations,
    bindings,
    principal,
    tool,
    prepare,
    support(capabilities: string[]) {
      supportedCapabilities = capabilities;
    },
    stop: () => {
      active = false;
    }
  };
}

it('excludes unsupported immutable source capabilities and rejects a forged retained pin', async () => {
  const f = await fixture();
  try {
    await f.prepare();
    const original = {
      ...f.tool,
      applicationSources: (await f.bindings.resolve(f.principal, f.tool))!
    };
    expect(original.applicationSources).toHaveLength(1);
    f.support([]);
    expect(await f.bindings.resolve(f.principal, f.tool)).toEqual([]);
    await expect(f.bindings.revalidate(f.principal, original)).rejects.toThrow();
    f.support([f.tool.capability]);
    await f.bindings.revalidate(f.principal, original);
  } finally {
    await f.close();
  }
});

it('pins actual installation revisions, retains old sources after updates and refuses stale new admission', async () => {
  const f = await fixture();
  try {
    const id = await f.prepare();
    const original = {
      ...f.tool,
      applicationSources: (await f.bindings.resolve(f.principal, f.tool))!
    };
    expect(original.applicationSources).toHaveLength(1);
    await f.prepare(id);
    const current = await f.bindings.resolve(f.principal, f.tool);
    expect(current![0]!.revisionId).not.toBe(original.applicationSources[0]!.revisionId);
    await f.bindings.revalidate(f.principal, original);
    await expect(
      f.bindings.withCommitGuard(f.principal, [original], async () => 'retained')
    ).resolves.toBe('retained');
    await expect(
      f.bindings.withCommitGuard(f.principal, [original], async () => 'new', { newAdmission: true })
    ).rejects.toThrow();
    const row = (await f.installations.get(f.owner, id))!;
    await f.installations.control(f.owner, id, {
      action: 'disable',
      expectedRevision: row.controlRevision,
      idempotencyKey: newEntityId()
    });
    await expect(f.bindings.revalidate(f.principal, original)).rejects.toThrow();
    expect(await f.bindings.resolve(f.principal, f.tool)).toEqual([]);
  } finally {
    await f.close();
  }
});

it('preserves an explicit empty source set and rejects owner changes or mutated pins', async () => {
  const f = await fixture();
  try {
    const empty = {
      ...f.tool,
      applicationSources: (await f.bindings.resolve(f.principal, f.tool))!
    };
    expect(empty.applicationSources).toEqual([]);
    await f.prepare();
    await f.bindings.revalidate(f.principal, empty);
    expect(empty.applicationSources).toEqual([]);
    const bound = {
      ...f.tool,
      applicationSources: (await f.bindings.resolve(f.principal, f.tool))!
    };
    await f.db.query('CREATE TABLE source_consumer_effects(value TEXT NOT NULL)');
    await f.db
      .query(`CREATE TRIGGER revoke_source_during_write AFTER INSERT ON source_consumer_effects
      BEGIN UPDATE plugin_resource_installations SET record_json=json_set(record_json,'$.admissionOpen',json('false'));
      END`);
    await expect(
      f.bindings.withCommitGuard(f.principal, [bound], async () => {
        await f.db.query('INSERT INTO source_consumer_effects(value) VALUES(?)', [
          'must-roll-back'
        ]);
      })
    ).rejects.toThrow();
    expect((await f.db.query('SELECT * FROM source_consumer_effects')).rows).toEqual([]);
    await f.bindings.revalidate(f.principal, bound);
    await expect(
      f.bindings.withCommitGuard(f.principal, [bound], async () => {
        (bound.applicationSources[0] as { itemId: string }).itemId = newEntityId();
      })
    ).rejects.toThrow();
    f.stop();
    await expect(f.bindings.withCommitGuard(f.principal, [empty], async () => {})).rejects.toThrow(
      'owner_unavailable'
    );
  } finally {
    await f.close();
  }
});
