import { describe, expect, it, vi } from 'vitest';
import type { FastifyRequest } from 'fastify';
import type { Principal } from '@keeco/contracts';
import { newEntityId } from '@keeco/ids';
import { AppStoreError } from '@keeco/plugin-platform/resources';
import { agentStorePublisher } from '../apps/api/src/agent-store-publication.js';

/**
 * A store publication runs after the release row is inserted. When the source
 * publication fails, the freshly inserted release must be invalidated and the
 * publication error must still surface — never a live orphan release.
 */

const tenantId = newEntityId();
const agentId = newEntityId();
const actorId = newEntityId();
const ownerId = newEntityId();
const revisionId = newEntityId();
const releaseId = newEntityId();

const principal: Principal = {
  kind: 'local-owner',
  ownerId,
  deviceId: newEntityId(),
  scope: { tenantId, userId: actorId },
  proof: { kind: 'loopback', channel: 'trusted-host', verifiedAt: new Date().toISOString() }
};

const release = {
  id: releaseId,
  tenantId,
  agentId,
  revisionId,
  revisionDigest: `sha256:${'1'.repeat(64)}`,
  channel: 'stable',
  audience: 'store',
  releaseNotes: '',
  i18n: { defaultLocale: 'zh-CN', translations: {} },
  rolloutConstraints: [],
  releaseDigest: `sha256:${'2'.repeat(64)}`,
  createdBy: actorId,
  createdAt: new Date()
};

const command = { tenantId, agentId, revisionId, channel: 'stable' as const, actor: actorId };

function harness(options: { existing?: typeof release | null; publishError?: unknown } = {}) {
  const services = {
    management: { resolveOwner: vi.fn(async () => ({ kind: 'local-owner', id: ownerId })) }
  };
  const publish = vi.fn(async () => {
    throw options.publishError ?? new AppStoreError('app_store_invalid');
  });
  const source = { authorizeResource: vi.fn(async () => {}), publish };
  const publishRelease = vi.fn(async () => ({ release, replayed: false }));
  const revokeRelease = vi.fn(async () => ({ revocation: {}, replayed: false }));
  const store = {
    listReleases: vi.fn(async () =>
      options.existing === undefined || options.existing === null ? [] : [options.existing]
    ),
    getRevocationForRelease: vi.fn(async () => null)
  };
  const publisher = agentStorePublisher(
    source as never,
    store as never,
    { publishRelease, revokeRelease } as never,
    services as never,
    () => services as never
  );
  const request = {
    localActor: { tenantId, userId: actorId, ownerId },
    keecoPrincipal: principal,
    body: {},
    query: {}
  } as unknown as FastifyRequest;
  return { services, source, store, publishRelease, revokeRelease, publisher, request };
}

describe('agent store publication compensation', () => {
  it('revokes the freshly inserted release when the source publication fails, and rethrows', async () => {
    const error = new AppStoreError('app_store_invalid');
    const { publishRelease, revokeRelease, publisher, request } = harness({ publishError: error });

    await expect(publisher(request, command)).rejects.toBe(error);

    expect(publishRelease).toHaveBeenCalledTimes(1);
    expect(revokeRelease).toHaveBeenCalledTimes(1);
    expect(revokeRelease).toHaveBeenCalledWith({
      tenantId,
      agentId,
      releaseId: release.id,
      reasonCode: 'publish-failed',
      actor: actorId
    });
  });

  it('leaves a replayed release untouched when the source publication fails', async () => {
    const { publishRelease, revokeRelease, publisher, request } = harness({ existing: release });

    await expect(publisher(request, command)).rejects.toBeInstanceOf(AppStoreError);

    expect(publishRelease).not.toHaveBeenCalled();
    expect(revokeRelease).not.toHaveBeenCalled();
  });

  it('still throws the publication error when the compensating revocation fails', async () => {
    const error = new AppStoreError('app_store_unavailable');
    const { revokeRelease, publisher, request } = harness({ publishError: error });
    const compensationError = new Error('revocation store unavailable');
    revokeRelease.mockRejectedValueOnce(compensationError);

    await expect(publisher(request, command)).rejects.toBe(error);
    expect((error as { cause?: unknown }).cause).toBe(compensationError);
  });
});
