import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { Context } from '@keeco/cordis';
import { SqliteDatabase } from '@keeco/storage';
import { AuthorizationPortService, openSqliteAuthorizationAuditStore } from '@keeco/identity';
import {
  AgentAuthoringService,
  NativeAgentBuildService,
  AgentAdmissionService,
  CandidateConfigurationService,
  AgentPublicationPermissionEvaluator,
  AGENT_SERVICE_LICENSE_RESOURCE,
  AgentServiceLicenseService,
  openSqliteAgentPlatformStore
} from '@keeco/agent-platform';
import { openTestLocalOwner } from './helpers/local-owner.js';

it('allows a real local owner to license and revoke without an account or administrator', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-local-license-'));
  const db = await SqliteDatabase.open(join(root, 'data.sqlite'));
  try {
    const owners = await openTestLocalOwner(db),
      owner = await owners.ensure();
    const scope = { tenantId: owner.tenantId, userId: owner.userId };
    const principal = {
      kind: 'local-owner' as const,
      ownerId: owner.ownerId,
      deviceId: owner.deviceId,
      scope,
      proof: {
        kind: 'loopback' as const,
        channel: 'trusted-host' as const,
        verifiedAt: new Date().toISOString()
      }
    };
    const store = await openSqliteAgentPlatformStore(db),
      audit = await openSqliteAuthorizationAuditStore(db);
    const { agent } = await new AgentAuthoringService(store).createAgent(
      {
        tenantId: scope.tenantId,
        actor: scope.userId,
        name: 'Local licensed agent',
        spec: {
          apiVersion: 'agent.tlaic.io/v1alpha1',
          kind: 'Agent',
          metadata: { key: 'local-license', name: 'Local licensed agent' },
          instructions: { system: 'Help the user.' },
          executionRequirements: {
            deploymentTarget: 'platform',
            networkPolicy: 'isolated',
            sandboxProvider: ''
          },
          graph: { nodes: [], controlEdges: [] },
          triggerContract: { triggers: [{ id: 'chat', kind: 'conversation' }] }
        }
      },
      principal
    );
    const { candidate } = await new NativeAgentBuildService(store, async () => true).build(scope, {
      agentId: agent.id,
      expectedDraftVersion: 1
    });
    await new AgentAdmissionService(
      store,
      new CandidateConfigurationService(store),
      async () => true
    ).requestAdmission(scope, { agentId: agent.id, candidateId: candidate.id });
    const port = new AuthorizationPortService(new Context(), {
      hostAuthority: 'device',
      auditRequired: true,
      auditSink: (entry) => audit.append(entry)
    });
    port.evaluator(
      AGENT_SERVICE_LICENSE_RESOURCE,
      new AgentPublicationPermissionEvaluator(store, 'device', {
        async active(p) {
          const current = await owners.current();
          return (
            p.kind === 'local-owner' &&
            current?.ownerId === p.ownerId &&
            current.deviceId === p.deviceId
          );
        },
        async activeIssuer(license) {
          const current = await owners.current();
          return (
            license.issuer.kind === 'local-owner' &&
            current?.ownerId === license.issuer.id &&
            current.deviceId === license.issuerDeviceId
          );
        },
        async authorize(p, target) {
          const current = await owners.current();
          return (
            p.kind === 'local-owner' &&
            current?.ownerId === p.ownerId &&
            target.createdBy === current.userId
          );
        },
        async owner(creation) {
          const current = await owners.current();
          return creation.creator.id === current?.ownerId ? creation.creator : null;
        }
      })
    );
    const service = new AgentServiceLicenseService(store, port, audit);
    const license = await service.issue(principal, {
      tenantId: scope.tenantId,
      candidateId: candidate.id,
      candidateDigest: candidate.candidateDigest,
      idempotencyKey: 'local-owner-license',
      terms: {
        versions: 'pinned',
        beneficiaries: { kind: 'authenticated' },
        forms: ['a2a'],
        hosts: { kind: 'specified', ids: [owner.deviceId] },
        validFrom: new Date(Date.now() - 1000).toISOString(),
        expiresAt: null,
        delegation: { allowed: true, maxDepth: 1 }
      }
    });
    expect(license.authority).toBe('device');
    expect(license.issuerDeviceId).toBe(owner.deviceId);
    const use = {
      candidateId: candidate.id,
      candidateDigest: candidate.candidateDigest,
      form: 'a2a' as const,
      hostId: owner.deviceId
    };
    expect((await service.authorizeUse(principal, scope.tenantId, license.id, use)).effect).toBe(
      'allow'
    );
    const child = await service.issue(principal, {
      tenantId: scope.tenantId,
      candidateId: candidate.id,
      candidateDigest: candidate.candidateDigest,
      idempotencyKey: 'local-owner-sublicense',
      parent: { id: license.id, contentDigest: license.contentDigest },
      terms: { ...license.terms, delegation: { allowed: false, maxDepth: 0 } }
    });
    expect(child.issuerDeviceId).toBe(owner.deviceId);
    expect(child.issuerScope).toEqual(scope);
    expect((await service.authorizeUse(principal, scope.tenantId, child.id, use)).effect).toBe(
      'allow'
    );
    const replacement = await service.issue(principal, {
      tenantId: scope.tenantId,
      candidateId: candidate.id,
      candidateDigest: candidate.candidateDigest,
      idempotencyKey: 'local-owner-replacement',
      terms: license.terms,
      supersedes: { id: license.id, contentDigest: license.contentDigest }
    });
    expect(replacement.issuerDeviceId).toBe(owner.deviceId);
    expect(
      (await store.getServiceLicenseRevocation(scope.tenantId, license.id))?.actorDeviceId
    ).toBe(owner.deviceId);
    expect(
      (await service.authorizeUse(principal, scope.tenantId, replacement.id, use)).effect
    ).toBe('allow');
    expect((await service.authorizeUse(principal, scope.tenantId, child.id, use)).effect).toBe(
      'deny'
    );
    expect((await service.revoke(principal, scope.tenantId, child.id)).actorDeviceId).toBe(
      owner.deviceId
    );
    const revocation = await service.revoke(principal, scope.tenantId, replacement.id);
    expect(revocation.actorDeviceId).toBe(owner.deviceId);
    expect((await service.authorizeUse(principal, scope.tenantId, license.id, use)).effect).toBe(
      'deny'
    );
    expect(
      (await service.authorizeUse(principal, scope.tenantId, replacement.id, use)).effect
    ).toBe('deny');
    const accounts = await db.query('SELECT count(*) AS n FROM identity_accounts');
    expect(Number(accounts.rows[0]?.n)).toBe(0);
  } finally {
    await db.close();
    await rm(root, { recursive: true, force: true });
  }
});
