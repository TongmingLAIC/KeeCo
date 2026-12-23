import { readingPositionOf, contentVisible } from './policy.js';
import { newEntityId } from '@keeco/ids';
import { sha256BytesHex } from '@keeco/contracts/sha256';
import type { ResourceAuthority, ResourceDescription } from './delivery.js';
import type { SessionActorRef } from './admission.js';
import { effectiveRole, roleAllows } from './domain.js';
import type { SessionRecord, SessionMembershipRecord } from './domain.js';
import type { SessionStore, SessionTenantScope } from './ports.js';
import type {
  ArtifactValidationState,
  SessionContentRelationFact,
  SessionResourceLink,
  SessionResourceRelation
} from '@keeco/contracts';

/**
 * US09 resource relations (contract §12.3): the session owns the RELATIONS —
 * bytes and document bodies stay in the artifacts/document authorities,
 * referenced only by (resourceId, versionRef). Four distinct lifecycles share
 * one link table; unbinding sets unlinkedAt and NEVER rewrites history.
 * Content relations are durable facts on the session event log;
 * validation states are per fixed version, and a superseded dependency flips
 * dependents to 'stale' — a re-check need, never a deletion.
 */

type ResourceReader = SessionActorRef & { resourceAudience?: 'members' | 'editors' };

export interface ResourceLinkInput {
  linkId?: string;
  relation: SessionResourceRelation;
  resourceId: string;
  versionRef: string;
  sourceRef: string;
  audience: SessionResourceLink['audience'];
  /** Server-resolved provenance; the public resource-link route never accepts it. */
  sourceInputSeq?: number;
  answeringInputSeq?: number;
}

export interface ValidationSnapshotEntry {
  toContentRef: string;
  digest: string;
}

export type LinkResult =
  | { outcome: 'linked'; link: SessionResourceLink }
  | { outcome: 'duplicate'; link: SessionResourceLink }
  | {
      outcome: 'refused';
      code: 'session_not_found' | 'permission_denied' | 'invalid_request';
      message: string;
    };

export type RecordValidationResult =
  | {
      outcome: 'recorded';
      validation: {
        resourceId: string;
        versionRef: string;
        state: ArtifactValidationState;
        validatedAgainst: readonly ValidationSnapshotEntry[];
      };
    }
  | { outcome: 'staled'; count: number }
  | {
      outcome: 'refused';
      code: 'session_not_found' | 'permission_denied' | 'invalid_request';
      message: string;
    };

export interface SessionResourceStore {
  insertLink(
    scope: SessionTenantScope,
    input: ResourceLinkInput & { sessionId: string; linkId: string; now: Date }
  ): Promise<{ outcome: 'linked' | 'duplicate'; link: SessionResourceLink }>;
  unlinkLink(
    scope: SessionTenantScope,
    sessionId: string,
    linkId: string,
    now: Date
  ): Promise<SessionResourceLink | null>;
  listLinks(
    scope: SessionTenantScope,
    sessionId: string,
    filter?: { relation?: SessionResourceRelation; activeOnly?: boolean }
  ): Promise<SessionResourceLink[]>;
  /**
   * Tenant-wide active-link probe used by artifact-byte retention. It answers
   * only "does any session still reference one of these resource ids" — it
   * never enumerates cross-session links and authorizes no read.
   */
  isResourceLinked(tenantId: string, resourceIds: readonly string[]): Promise<boolean>;
  upsertValidation(input: {
    tenantId: string;
    sessionId: string;
    resourceId: string;
    versionRef: string;
    state: ArtifactValidationState;
    validatedAgainst: readonly ValidationSnapshotEntry[];
    failure?: string;
    validatedBy: string;
    now: Date;
  }): Promise<void>;
  getValidation(
    scope: SessionTenantScope,
    sessionId: string,
    resourceId: string,
    versionRef: string
  ): Promise<{
    state: ArtifactValidationState;
    validatedAgainst: readonly ValidationSnapshotEntry[];
  } | null>;
  /** Flip every verification whose dependency snapshot names toContentRef. */
  staleDependents(
    scope: SessionTenantScope,
    sessionId: string,
    toContentRef: string,
    now: Date
  ): Promise<number>;
}

export class SessionResources {
  private readonly store: SessionStore;
  private readonly resources: SessionResourceStore;
  private readonly now: () => Date;
  private readonly authority: Pick<ResourceAuthority, 'describe'> &
    Partial<Pick<ResourceAuthority, 'read'>>;

  constructor(options: {
    store: SessionStore;
    resources: SessionResourceStore;
    authority: Pick<ResourceAuthority, 'describe'> & Partial<Pick<ResourceAuthority, 'read'>>;
    now?: () => Date;
  }) {
    this.store = options.store;
    this.resources = options.resources;
    this.now = options.now ?? (() => new Date());
    this.authority = options.authority;
  }

  async read(
    scope: SessionTenantScope,
    actor: ResourceReader,
    sessionId: string,
    resourceId: string,
    versionRef: string
  ): Promise<(ResourceDescription & { bytes: Uint8Array }) | null> {
    const links = await this.list(scope, actor, sessionId, { activeOnly: true });
    if (
      !Array.isArray(links) ||
      !links.some((link) => link.resourceId === resourceId && link.versionRef === versionRef) ||
      !this.authority.read
    )
      return null;
    const request = {
      tenantId: scope.tenantId,
      actor,
      resourceId,
      versionRef,
      validate: () => this.assertLinked(scope, actor, sessionId, resourceId, versionRef)
    };
    const described = await this.authority.describe(request);
    if (!described) return null;
    const bytes = await this.authority.read(request);
    if (`sha256:${sha256BytesHex(bytes)}` !== described.digest)
      throw new Error('resource_digest_mismatch');
    return { ...described, bytes };
  }

  async describe(
    scope: SessionTenantScope,
    actor: ResourceReader,
    sessionId: string,
    resourceId: string,
    versionRef: string
  ): Promise<ResourceDescription | null> {
    const links = await this.list(scope, actor, sessionId, { activeOnly: true });
    if (
      !Array.isArray(links) ||
      !links.some((link) => link.resourceId === resourceId && link.versionRef === versionRef)
    )
      return null;
    return this.authority.describe({
      tenantId: scope.tenantId,
      actor,
      resourceId,
      versionRef,
      validate: () => this.assertLinked(scope, actor, sessionId, resourceId, versionRef)
    });
  }

  /** Revalidates original Session membership/role for a composed content consumer. */
  async assertAccess(
    scope: SessionTenantScope,
    actor: SessionActorRef,
    sessionId: string,
    action: 'resource.bind' | 'session.read'
  ) {
    const access = await this.gate(scope, sessionId, actor, action);
    if (
      'outcome' in access ||
      !readingPositionOf(access.session, access.memberships, actor.type, actor.id)
    )
      throw new Error('session_resource_access_revoked');
  }
  private async assertLinked(
    scope: SessionTenantScope,
    actor: SessionActorRef,
    sessionId: string,
    resourceId: string,
    versionRef: string
  ) {
    const links = await this.list(scope, actor, sessionId, { activeOnly: true });
    if (
      !Array.isArray(links) ||
      !links.some((link) => link.resourceId === resourceId && link.versionRef === versionRef)
    )
      throw new Error('session_resource_link_revoked');
  }

  private async gate(
    scope: SessionTenantScope,
    sessionId: string,
    actor: SessionActorRef,
    action: 'resource.bind' | 'session.read'
  ): Promise<
    | { session: SessionRecord; memberships: SessionMembershipRecord[] }
    | Extract<LinkResult, { outcome: 'refused' }>
  > {
    const session = await this.store.getSession(scope, sessionId);
    if (!session) {
      return { outcome: 'refused', code: 'session_not_found', message: '会话不存在。' };
    }
    const memberships = await this.store.listMemberships(scope, sessionId);
    const role = effectiveRole(memberships, actor.type, actor.id);
    if (!role) {
      return { outcome: 'refused', code: 'permission_denied', message: '无权访问该会话。' };
    }
    if (role && !roleAllows(role, action)) {
      return { outcome: 'refused', code: 'permission_denied', message: '无资源绑定权限。' };
    }
    return { session, memberships };
  }

  async link(
    scope: SessionTenantScope,
    actor: SessionActorRef,
    sessionId: string,
    input: ResourceLinkInput
  ): Promise<LinkResult> {
    const access = await this.gate(scope, sessionId, actor, 'resource.bind');
    if ('outcome' in access) return access;
    const version = await this.authority.describe({
      tenantId: scope.tenantId,
      actor,
      validate: () => this.assertAccess(scope, actor, sessionId, 'resource.bind'),
      resourceId: input.resourceId,
      versionRef: input.versionRef
    });
    if (!version)
      return { outcome: 'refused', code: 'permission_denied', message: '无权使用该资源版本。' };
    const position = readingPositionOf(access.session, access.memberships, actor.type, actor.id);
    if (!position)
      return { outcome: 'refused', code: 'permission_denied', message: '资源来源无可用授权。' };
    const prior = (
      await this.resources.listLinks(scope, sessionId, { relation: input.relation })
    ).find(
      (link) =>
        link.resourceId === input.resourceId &&
        link.versionRef === input.versionRef &&
        link.sourceRef === input.sourceRef
    );
    const sourceInputSeq =
      input.sourceInputSeq ??
      prior?.sourceInputSeq ??
      Math.max(1, access.session.nextInputSeq - 1, position.historyFromInputSeq);
    if (
      !Number.isSafeInteger(sourceInputSeq) ||
      sourceInputSeq < Math.max(1, position.historyFromInputSeq) ||
      sourceInputSeq > Math.max(1, access.session.nextInputSeq - 1)
    )
      return {
        outcome: 'refused',
        code: 'permission_denied',
        message: '资源来源超过当前历史授权。'
      };
    const answeringInputSeq = input.answeringInputSeq ?? prior?.answeringInputSeq;
    if (
      answeringInputSeq !== undefined &&
      (!Number.isSafeInteger(answeringInputSeq) ||
        answeringInputSeq < 1 ||
        answeringInputSeq >= access.session.nextInputSeq)
    )
      return { outcome: 'refused', code: 'invalid_request', message: '资源的回答轮次无效。' };
    const linkId = input.linkId ?? newEntityId();
    const inserted = await this.resources.insertLink(scope, {
      ...input,
      sourceInputSeq,
      ...(answeringInputSeq !== undefined ? { answeringInputSeq } : {}),
      sessionId,
      linkId,
      now: this.now()
    });
    if (
      inserted.link.audience !== input.audience ||
      inserted.link.sourceInputSeq !== sourceInputSeq ||
      inserted.link.answeringInputSeq !== answeringInputSeq
    )
      return {
        outcome: 'refused',
        code: 'invalid_request',
        message: '资源关系的来源或受众不能在重放时变更。'
      };
    await this.publishLink(scope, actor, sessionId, inserted.link, version, 'session');
    return inserted;
  }

  private async publishLink(
    scope: SessionTenantScope,
    actor: SessionActorRef,
    sessionId: string,
    link: SessionResourceLink,
    version: ResourceDescription,
    sourceKind: 'session' | 'document'
  ): Promise<void> {
    {
      await this.store.appendEvents(scope, sessionId, [
        {
          eventId: `resource:${link.linkId}:linked`,
          type: 'resource.linked',
          source: {
            kind: sourceKind,
            id: sourceKind === 'document' ? link.resourceId : sessionId,
            eventId: `resource:${link.linkId}:linked`
          },
          actor: { type: actor.type, id: actor.id },
          itemId: `resource:${link.linkId}`,
          audience: link.audience,
          payload: {
            linkId: link.linkId,
            sourceInputSeq: link.sourceInputSeq,
            ...(link.answeringInputSeq !== undefined
              ? { answeringInputSeq: link.answeringInputSeq }
              : {}),
            relation: link.relation,
            resourceId: link.resourceId,
            versionRef: link.versionRef,
            digest: version.digest,
            sourceRef: link.sourceRef,
            audience: link.audience
          },
          occurredAt: new Date(link.linkedAt)
        }
      ]);
    }
    if (link.relation === 'artifact_delivery') {
      const eventId = `resource:${link.linkId}:artifact`;
      await this.store.appendEvents(scope, sessionId, [
        {
          eventId,
          type: 'artifact.available',
          source: {
            kind: sourceKind,
            id: sourceKind === 'document' ? link.resourceId : sessionId,
            eventId
          },
          actor: { type: actor.type, id: actor.id },
          itemId: `artifact:${link.resourceId}:${link.versionRef}:${link.audience}:${link.sourceInputSeq}:${link.answeringInputSeq ?? 'unknown'}`,
          audience: link.audience,
          payload: {
            resourceId: link.resourceId,
            versionRef: link.versionRef,
            digest: version.digest,
            sourceRef: link.sourceRef,
            sourceInputSeq: link.sourceInputSeq,
            ...(link.answeringInputSeq !== undefined
              ? { answeringInputSeq: link.answeringInputSeq }
              : {}),
            linkId: link.linkId,
            contentLength: version.contentLength
          },
          occurredAt: new Date(link.linkedAt)
        }
      ]);
    }
  }

  /** Trusted document commit projection, not a public resource-binding grant.
   * Only a prior linked version can receive the committed successor fact. */
  async projectCommittedVersion(
    scope: SessionTenantScope,
    sessionId: string,
    commit: {
      resourceId: string;
      previousVersionRef: string;
      versionRef: string;
      digest: string;
      actor: SessionActorRef;
      receiptRef: string;
    }
  ): Promise<void> {
    const described = await this.authority.describe({
      tenantId: scope.tenantId,
      actor: commit.actor,
      validate: () => this.assertAccess(scope, commit.actor, sessionId, 'resource.bind'),
      resourceId: commit.resourceId,
      versionRef: commit.versionRef
    });
    if (!described || described.digest !== commit.digest)
      throw new Error('committed_version_not_authorized');
    const predecessors = (
      await this.resources.listLinks(scope, sessionId, { activeOnly: true })
    ).filter(
      (link) =>
        link.resourceId === commit.resourceId &&
        link.versionRef === commit.previousVersionRef &&
        link.sourceInputSeq !== undefined
    );
    for (const prior of predecessors) {
      if (prior.sourceInputSeq === undefined) continue;
      const eventId = `resource:${prior.linkId}:supersedes:${commit.versionRef}`;
      const toContentRef = `${commit.resourceId}@${commit.previousVersionRef}`;
      const staled = await this.resources.staleDependents(
        scope,
        sessionId,
        toContentRef,
        this.now()
      );
      await this.store.appendEvents(scope, sessionId, [
        {
          eventId,
          type: 'content.relation',
          source: { kind: 'document', id: commit.resourceId, eventId },
          actor: { type: 'service', id: 'document' },
          // A later commit is a new fact. Folding it over resource.linked
          // would attach today's version to the original link's timestamp.
          itemId: eventId,
          audience: prior.audience,
          payload: {
            relation: 'supersedes',
            fromContentRef: `${commit.resourceId}@${commit.versionRef}`,
            toContentRef,
            receiptRef: commit.receiptRef,
            sourceInputSeq: prior.sourceInputSeq,
            ...(prior.answeringInputSeq !== undefined
              ? { answeringInputSeq: prior.answeringInputSeq }
              : {}),
            resourceId: commit.resourceId,
            versionRef: commit.versionRef,
            digest: described.digest,
            summary: `文件已更新至 ${commit.versionRef}。${staled > 0 ? '依赖旧版本的验证需要重新检查。' : ''}`,
            staled
          },
          occurredAt: this.now()
        }
      ]);
      if (prior.relation === 'artifact_delivery') {
        // One successor per visibility/provenance scope, regardless of how
        // many old revisions or callback/reconciliation attempts discovered it.
        const sourceRef = `document-version:${sha256BytesHex(
          new TextEncoder().encode(
            JSON.stringify([
              commit.resourceId,
              prior.audience,
              prior.sourceInputSeq,
              prior.answeringInputSeq
            ])
          )
        )}`;
        const successor = await this.resources.insertLink(scope, {
          linkId: newEntityId(),
          sessionId,
          relation: 'artifact_delivery',
          resourceId: commit.resourceId,
          versionRef: commit.versionRef,
          sourceRef,
          audience: prior.audience,
          sourceInputSeq: prior.sourceInputSeq,
          ...(prior.answeringInputSeq !== undefined
            ? { answeringInputSeq: prior.answeringInputSeq }
            : {}),
          now: this.now()
        });
        // An explicitly unlinked successor stays unlinked during replay.
        if (successor.link.unlinkedAt === null)
          await this.publishLink(
            scope,
            { type: 'service', id: 'document' },
            sessionId,
            successor.link,
            described,
            'document'
          );
      }
    }
  }

  async unlink(
    scope: SessionTenantScope,
    actor: SessionActorRef,
    sessionId: string,
    linkId: string
  ): Promise<{ outcome: 'unlinked' } | LinkResult> {
    const gate = await this.gate(scope, sessionId, actor, 'resource.bind');
    if ('outcome' in gate) return gate;
    const visible = await this.list(scope, actor, sessionId);
    if (!Array.isArray(visible)) return visible;
    const linked = visible.find((link) => link.linkId === linkId);
    if (!linked)
      return { outcome: 'refused', code: 'permission_denied', message: '无权移除该资源关系。' };
    const removed = await this.resources.unlinkLink(scope, sessionId, linkId, this.now());
    if (!removed) return { outcome: 'unlinked' };
    await this.store.appendEvents(scope, sessionId, [
      {
        eventId: `resource:${linkId}:unlinked`,
        type: 'resource.unlinked',
        source: { kind: 'session', id: sessionId, eventId: `resource:${linkId}:unlinked` },
        actor: { type: actor.type, id: actor.id },
        itemId: `resource:${linkId}`,
        audience: removed.audience,
        payload: {
          linkId,
          relation: removed.relation,
          resourceId: removed.resourceId,
          sourceInputSeq: removed.sourceInputSeq,
          ...(removed.answeringInputSeq !== undefined
            ? { answeringInputSeq: removed.answeringInputSeq }
            : {}),
          unlinked: true,
          summary: '资源已移出当前上下文，历史引用仍保留。'
        },
        occurredAt: this.now()
      }
    ]);
    return { outcome: 'unlinked' };
  }

  async list(
    scope: SessionTenantScope,
    actor: ResourceReader,
    sessionId: string,
    filter?: { relation?: SessionResourceRelation; activeOnly?: boolean }
  ): Promise<SessionResourceLink[] | Extract<LinkResult, { outcome: 'refused' }>> {
    const gate = await this.gate(scope, sessionId, actor, 'session.read');
    if ('outcome' in gate) return gate;
    const position = readingPositionOf(gate.session, gate.memberships, actor.type, actor.id);
    if (!position) return [];
    const links = await this.resources.listLinks(scope, sessionId, filter);
    const ceiling = actor.resourceAudience && { ...position, audience: actor.resourceAudience };
    return links.filter(
      (link) =>
        contentVisible(position, link.audience, link.sourceInputSeq ?? null) &&
        (!ceiling || contentVisible(ceiling, link.audience, link.sourceInputSeq ?? null))
    );
  }

  /** Content relation fact: durable event + dependency staleness. */
  async relate(
    scope: SessionTenantScope,
    actor: SessionActorRef,
    sessionId: string,
    fact: Omit<SessionContentRelationFact, 'createdAt'> & { relationId?: string }
  ): Promise<
    | { outcome: 'recorded'; staled: number }
    | {
        outcome: 'refused';
        code: 'session_not_found' | 'permission_denied' | 'invalid_request';
        message: string;
      }
  > {
    const gate = await this.gate(scope, sessionId, actor, 'resource.bind');
    if ('outcome' in gate) return gate;
    const visible = await this.list(scope, actor, sessionId, { activeOnly: true });
    if (!Array.isArray(visible)) return visible;
    const linked = visible.find(
      (link) => `${link.resourceId}@${link.versionRef}` === fact.toContentRef
    );
    if (!linked)
      return {
        outcome: 'refused',
        code: 'permission_denied',
        message: '内容关系必须引用已授权的资源版本。'
      };
    const split = fact.fromContentRef.lastIndexOf('@');
    if (
      split < 1 ||
      !(await this.authority.describe({
        tenantId: scope.tenantId,
        actor,
        validate: () => this.assertAccess(scope, actor, sessionId, 'resource.bind'),
        resourceId: fact.fromContentRef.slice(0, split),
        versionRef: fact.fromContentRef.slice(split + 1)
      }))
    )
      return {
        outcome: 'refused',
        code: 'permission_denied',
        message: '新版本必须来自可读取的资源所有者记录。'
      };
    const relationId =
      fact.relationId ?? `rel:${fact.relation}:${fact.fromContentRef}:${fact.toContentRef}`;
    await this.store.appendEvents(scope, sessionId, [
      {
        eventId: `${relationId}`,
        type: 'content.relation',
        source: { kind: 'session', id: sessionId, eventId: relationId },
        actor: { type: actor.type, id: actor.id },
        itemId: `resource:${linked.linkId}`,
        audience: linked.audience,
        payload: {
          ...fact,
          sourceInputSeq: linked.sourceInputSeq,
          ...(linked.answeringInputSeq !== undefined
            ? { answeringInputSeq: linked.answeringInputSeq }
            : {}),
          createdAt: this.now().toISOString()
        },
        occurredAt: this.now()
      }
    ]);
    // A superseded/corrected/retracted dependency invalidates dependent
    // verifications — stale, not deleted.
    let staled = 0;
    if (
      fact.relation === 'supersedes' ||
      fact.relation === 'corrects' ||
      fact.relation === 'retracts'
    ) {
      staled = await this.resources.staleDependents(
        scope,
        sessionId,
        fact.toContentRef,
        this.now()
      );
    }
    return { outcome: 'recorded', staled };
  }

  /** Record a validation result against the pinned dependency snapshot. */
  async recordValidation(
    scope: SessionTenantScope,
    actor: SessionActorRef,
    sessionId: string,
    input: {
      resourceId: string;
      versionRef: string;
      state: Extract<ArtifactValidationState, 'verified' | 'failed'>;
      validatedAgainst: readonly ValidationSnapshotEntry[];
      failure?: string;
    }
  ): Promise<RecordValidationResult> {
    const gate = await this.gate(scope, sessionId, actor, 'resource.bind');
    if ('outcome' in gate) return gate;
    const links = await this.list(scope, actor, sessionId, { activeOnly: true });
    if (!Array.isArray(links)) return links;
    const linked = links.find(
      (link) => link.resourceId === input.resourceId && link.versionRef === input.versionRef
    );
    if (!linked)
      return {
        outcome: 'refused',
        code: 'permission_denied',
        message: '只能验证已授权的固定资源版本。'
      };
    if (input.validatedAgainst.length === 0) {
      return {
        outcome: 'refused',
        code: 'invalid_request',
        message: '验证必须钉住至少一个依赖快照。'
      };
    }
    for (const dependency of input.validatedAgainst) {
      const link = links.find(
        (candidate) => `${candidate.resourceId}@${candidate.versionRef}` === dependency.toContentRef
      );
      const pinned = link
        ? await this.authority.describe({
            tenantId: scope.tenantId,
            actor,
            validate: () => this.assertAccess(scope, actor, sessionId, 'resource.bind'),
            resourceId: link.resourceId,
            versionRef: link.versionRef
          })
        : null;
      if (!pinned || pinned.digest !== dependency.digest)
        return {
          outcome: 'refused',
          code: 'permission_denied',
          message: '验证依赖不在当前授权范围或固定版本已变更。'
        };
    }
    await this.resources.upsertValidation({
      tenantId: scope.tenantId,
      sessionId,
      resourceId: input.resourceId,
      versionRef: input.versionRef,
      state: input.state,
      validatedAgainst: input.validatedAgainst,
      ...(input.failure !== undefined ? { failure: input.failure } : {}),
      validatedBy: `${actor.type}:${actor.id}`,
      now: this.now()
    });
    const digest = sha256BytesHex(new TextEncoder().encode(JSON.stringify(input)));
    const eventId = `validation:${input.resourceId}:${input.versionRef}:${digest}`;
    await this.store.appendEvents(scope, sessionId, [
      {
        eventId,
        type: 'artifact.validation',
        source: {
          kind: 'session',
          id: sessionId,
          eventId
        },
        actor: { type: actor.type, id: actor.id },
        itemId: `artifact:${input.resourceId}:${input.versionRef}`,
        audience: linked.audience,
        payload: {
          resourceId: input.resourceId,
          versionRef: input.versionRef,
          state: input.state,
          validatedAgainst: input.validatedAgainst,
          sourceInputSeq: linked.sourceInputSeq,
          ...(linked.answeringInputSeq !== undefined
            ? { answeringInputSeq: linked.answeringInputSeq }
            : {})
        },
        occurredAt: this.now()
      }
    ]);
    return {
      outcome: 'recorded',
      validation: {
        resourceId: input.resourceId,
        versionRef: input.versionRef,
        state: input.state,
        validatedAgainst: input.validatedAgainst
      }
    };
  }

  async validation(
    scope: SessionTenantScope,
    sessionId: string,
    resourceId: string,
    versionRef: string
  ): Promise<{
    state: ArtifactValidationState;
    validatedAgainst: readonly ValidationSnapshotEntry[];
  } | null> {
    return this.resources.getValidation(scope, sessionId, resourceId, versionRef);
  }
}
