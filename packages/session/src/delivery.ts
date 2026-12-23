import {
  deliveryReceiptEventId,
  isTerminalReceipt,
  type DeliveryRecoveryCursor
} from './delivery-recovery.js';
import { newEntityId } from '@keeco/ids';
import {
  deliveryManifestSchema,
  type DeliveryManifest,
  type DeliveryTarget
} from '@keeco/contracts';
import type { SessionActorRef } from './admission.js';
import { effectiveRole, roleAllows } from './domain.js';
import { readingPositionOf, contentVisible } from './policy.js';
import type { SessionStore, SessionTenantScope } from './ports.js';

/**
 * US09 delivery (contract §8.4): manifests pin IMMUTABLE versions — any
 * change after approval is a new manifest needing new approval. Digests are
 * verified against the REAL resource authority before drafting (staging →
 * available follows actual object receipts, never a string version++).
 * Execution writes per-target receipts; 'unknown' stays unknown — never a
 * bulk failure — and each (manifest, target) executes at most once.
 * Downloads return real content from the authority, never a mock.
 */

export interface ResourceDescription {
  digest: string;
  contentLength: number;
  name?: string;
  mediaType?: string;
  /** Authority identity and immutable revision; neither implies the current head. */
  documentId?: string;
  documentVersion?: number;
}

export interface ResourceExportAccess {
  tenantId: string;
  actor?: SessionActorRef;
  items: DeliveryManifest['items'];
  validate?: () => Promise<void>;
}
export interface ResourceAuthority {
  /** Hold original resource authorization through the complete publication action. */
  withExport?<T>(input: ResourceExportAccess, action: () => Promise<T>): Promise<T>;
  /** Fixed-version metadata incl. content digest; null = unknown version. */
  describe(input: {
    tenantId: string;
    actor?: SessionActorRef;
    /** Original domain proof, supplied only by the resource owner. */
    validate?: () => Promise<void>;
    purpose?: 'export';
    resourceId: string;
    versionRef: string;
  }): Promise<ResourceDescription | null>;
  /** Real bytes for download; throws on unknown version. */
  read(input: {
    tenantId: string;
    actor?: SessionActorRef;
    /** Original domain proof, supplied only by the resource owner. */
    validate?: () => Promise<void>;
    purpose?: 'export';
    resourceId: string;
    versionRef: string;
  }): Promise<Uint8Array>;
}

export interface DeliveryChannel {
  /** The owner binds the supplied key to one immutable effect. */
  readonly replaySafe?: boolean;
  deliver(input: {
    idempotencyKey: string;
    /** Only the authenticated human execute entry may request a terminal retry. */
    retryRetired?: boolean;
    actor?: SessionActorRef;
    target: DeliveryTarget;
    items: DeliveryManifest['items'];
    validate?: () => Promise<void>;
    /** Tenant owning the manifest — an external effect may never cross it. */
    tenantId: string;
  }): Promise<
    | { outcome: 'succeeded'; externalKey?: string; evidenceRef?: string }
    | { outcome: 'failed'; evidenceRef?: string }
    | { outcome: 'unknown'; evidenceRef?: string }
  >;
}

export interface SessionDeliveryStore {
  insertManifest(row: {
    manifestId: string;
    tenantId: string;
    sessionId: string;
    items: DeliveryManifest['items'];
    targets: DeliveryManifest['targets'];
    sourceInputSeq?: number | null;
    answeringInputSeq?: number | null;
    now: Date;
  }): Promise<DeliveryManifest>;
  getManifest(scope: SessionTenantScope, manifestId: string): Promise<DeliveryManifest | null>;
  canExecuteManifest?(scope: SessionTenantScope, manifestId: string): Promise<boolean>;
  pendingTargets(
    limit: number,
    after?: DeliveryRecoveryCursor
  ): Promise<Array<{ tenantId: string; manifestId: string; targetId: string }>>;
  setApproval(input: {
    scope: SessionTenantScope;
    manifestId: string;
    approvedBy: string;
    now: Date;
  }): Promise<DeliveryManifest | null>;
  /** Claim one (manifest, target) for execution; false = already claimed. */
  claimTarget(input: {
    scope: SessionTenantScope;
    manifestId: string;
    targetId: string;
  }): Promise<boolean>;
  appendReceipt(input: {
    scope: SessionTenantScope;
    manifestId: string;
    receipt: DeliveryManifest['receipts'][number];
    now: Date;
  }): Promise<DeliveryManifest>;
}

export type DeliveryAccessGuard = <T>(
  input: {
    scope: SessionTenantScope;
    actor: SessionActorRef;
    manifest: DeliveryManifest;
    validate: () => Promise<void>;
  },
  action: () => Promise<T>
) => Promise<T>;

export class SessionDelivery {
  private readonly store: SessionStore;
  private recoveryCursor?: DeliveryRecoveryCursor;
  private readonly deliveries: SessionDeliveryStore;
  private readonly authority: ResourceAuthority;
  private readonly channels: ReadonlyMap<string, DeliveryChannel>;
  private readonly now: () => Date;
  private readonly withAccess: DeliveryAccessGuard | undefined;

  constructor(options: {
    store: SessionStore;
    deliveries: SessionDeliveryStore;
    authority: ResourceAuthority;
    channels?: ReadonlyMap<string, DeliveryChannel>;
    now?: () => Date;
    withAccess?: DeliveryAccessGuard;
  }) {
    this.withAccess = options.withAccess;
    this.store = options.store;
    this.deliveries = options.deliveries;
    this.authority = options.authority;
    this.channels = options.channels ?? new Map();
    this.now = options.now ?? (() => new Date());
  }

  /**
   * Draft a manifest. Every item's digest is checked against the real
   * resource authority NOW — a version that cannot be described is refused,
   * so a manifest can never pin a version that does not exist.
   */
  private async assertAccess(
    scope: SessionTenantScope,
    actor: SessionActorRef,
    sessionId: string,
    action: 'resource.bind' | 'delivery.approve' | 'session.read'
  ) {
    const session = await this.store.getSession(scope, sessionId),
      members = await this.store.listMemberships(scope, sessionId);
    const role = effectiveRole(members, actor.type, actor.id);
    if (
      !session ||
      (action === 'delivery.approve' && (session.lifecycle !== 'open' || session.dispatchPaused)) ||
      !role ||
      !roleAllows(role, action) ||
      !readingPositionOf(session, members, actor.type, actor.id)
    )
      throw new Error('session_delivery_access_revoked');
  }

  async draft(
    scope: SessionTenantScope,
    actor: SessionActorRef,
    sessionId: string,
    input: {
      manifestId?: string;
      sourceInputSeq?: number;
      answeringInputSeq?: number;
      items: { resourceId: string; versionRef: string; digest: string }[];
      targets: DeliveryTarget[];
    }
  ): Promise<
    | { outcome: 'drafted'; manifest: DeliveryManifest }
    | {
        outcome: 'refused';
        code: 'session_not_found' | 'permission_denied' | 'invalid_request' | 'digest_mismatch';
        message: string;
      }
  > {
    const session = await this.store.getSession(scope, sessionId);
    if (!session) {
      return { outcome: 'refused', code: 'session_not_found', message: '会话不存在。' };
    }
    const memberships = await this.store.listMemberships(scope, sessionId);
    const role = effectiveRole(memberships, actor.type, actor.id);
    if (!role || !roleAllows(role, 'resource.bind')) {
      return { outcome: 'refused', code: 'permission_denied', message: '无交付起草权限。' };
    }
    for (const item of input.items) {
      const described = await this.authority.describe({
        ...item,
        tenantId: scope.tenantId,
        actor,
        validate: () => this.assertAccess(scope, actor, sessionId, 'resource.bind')
      });
      if (!described) {
        return {
          outcome: 'refused',
          code: 'invalid_request',
          message: `资源版本不存在：${item.resourceId}@${item.versionRef}`
        };
      }
      if (described.digest !== item.digest) {
        return {
          outcome: 'refused',
          code: 'digest_mismatch',
          message: `摘要与资源权威不符：${item.resourceId}@${item.versionRef}`
        };
      }
    }
    const manifestId = input.manifestId ?? newEntityId();
    const candidate: DeliveryManifest = {
      manifestId,
      sessionId,
      items: input.items,
      targets: input.targets,
      sourceInputSeq: input.sourceInputSeq ?? Math.max(1, session.nextInputSeq - 1),
      answeringInputSeq:
        input.answeringInputSeq ??
        (actor.type === 'human' ? Math.max(1, session.nextInputSeq - 1) : null),
      status: 'draft',
      receipts: []
    };
    const position = readingPositionOf(session, memberships, actor.type, actor.id);
    if (
      !position ||
      !contentVisible(position, 'members', candidate.sourceInputSeq ?? null) ||
      (candidate.sourceInputSeq ?? 0) > Math.max(1, session.nextInputSeq - 1) ||
      (candidate.answeringInputSeq != null &&
        candidate.answeringInputSeq > Math.max(1, session.nextInputSeq - 1))
    )
      return {
        outcome: 'refused',
        code: 'permission_denied',
        message: '交付来源超出当前历史授权。'
      };
    if (!deliveryManifestSchema.safeParse(candidate).success) {
      return { outcome: 'refused', code: 'invalid_request', message: '交付清单不符合契约。' };
    }
    const manifest = await this.deliveries.insertManifest({
      manifestId,
      tenantId: scope.tenantId,
      sessionId,
      items: input.items,
      targets: input.targets,
      sourceInputSeq: candidate.sourceInputSeq ?? null,
      answeringInputSeq: candidate.answeringInputSeq ?? null,
      now: this.now()
    });
    await this.store.appendEvents(scope, sessionId, [
      {
        eventId: `delivery:${manifestId}:drafted`,
        type: 'delivery.drafted',
        source: { kind: 'session', id: sessionId, eventId: `delivery:${manifestId}:drafted` },
        actor: { type: actor.type, id: actor.id },
        itemId: `delivery:${manifestId}`,
        payload: {
          manifestId,
          sourceInputSeq: manifest.sourceInputSeq,
          answeringInputSeq: manifest.answeringInputSeq,
          status: manifest.status,
          items: manifest.items,
          targets: manifest.targets,
          summary: '交付清单待确认'
        },
        occurredAt: this.now()
      }
    ]);
    return { outcome: 'drafted', manifest };
  }

  /** Reviewer approval; only a pending or draft manifest can be approved. */
  async approve(
    scope: SessionTenantScope,
    actor: SessionActorRef,
    manifestId: string
  ): Promise<
    | { outcome: 'approved'; manifest: DeliveryManifest }
    | { outcome: 'not_pending' }
    | { outcome: 'not_found' }
    | { outcome: 'refused'; code: 'permission_denied'; message: string }
  > {
    const manifest = await this.deliveries.getManifest(scope, manifestId);
    if (!manifest) return { outcome: 'not_found' };
    const memberships = await this.store.listMemberships(scope, manifest.sessionId);
    const role = effectiveRole(memberships, actor.type, actor.id);
    if (!role || !roleAllows(role, 'delivery.approve')) {
      return { outcome: 'refused', code: 'permission_denied', message: '无交付审批权限。' };
    }
    if (!(await this.get(scope, actor, manifestId))) return { outcome: 'not_found' };
    if (manifest.status !== 'draft' && manifest.status !== 'pending_approval') {
      return { outcome: 'not_pending' };
    }
    const approved = await this.deliveries.setApproval({
      scope,
      manifestId,
      approvedBy: `${actor.type}:${actor.id}`,
      now: this.now()
    });
    if (!approved) return { outcome: 'not_pending' };
    await this.store.appendEvents(scope, manifest.sessionId, [
      {
        eventId: `delivery:${manifestId}:approved`,
        type: 'delivery.approved',
        source: {
          kind: 'session',
          id: manifest.sessionId,
          eventId: `delivery:${manifestId}:approved`
        },
        actor: { type: actor.type, id: actor.id },
        itemId: `delivery:${manifestId}`,
        payload: {
          manifestId,
          sourceInputSeq: manifest.sourceInputSeq,
          answeringInputSeq: manifest.answeringInputSeq,
          status: approved.status,
          items: manifest.items,
          summary: '交付已确认'
        },
        occurredAt: this.now()
      }
    ]);
    return { outcome: 'approved', manifest: approved };
  }

  /**
   * Execute an approved manifest toward ONE target. Each (manifest, target)
   * pair executes at most once; the outcome lands as a per-target receipt
   * and 'unknown' stays unknown — the manifest goes 'partial' until every
   * target has a terminal receipt, 'completed' when all succeeded.
   */
  async execute(
    scope: SessionTenantScope,
    manifestId: string,
    targetId: string,
    caller?: SessionActorRef
  ): Promise<
    | { outcome: 'delivered'; manifest: DeliveryManifest }
    | { outcome: 'not_approved' }
    | { outcome: 'not_found' }
    | { outcome: 'already_executed'; manifest: DeliveryManifest }
    | { outcome: 'no_channel' }
  > {
    if (
      this.deliveries.canExecuteManifest &&
      !(await this.deliveries.canExecuteManifest(scope, manifestId))
    )
      return { outcome: 'not_found' };
    const manifest = await this.deliveries.getManifest(scope, manifestId);
    if (!manifest) return { outcome: 'not_found' };
    if (caller) {
      const role = effectiveRole(
        await this.store.listMemberships(scope, manifest.sessionId),
        caller.type,
        caller.id
      );
      if (
        !role ||
        !roleAllows(role, 'delivery.approve') ||
        !(await this.get(scope, caller, manifestId))
      )
        return { outcome: 'not_found' };
    }
    if (manifest.status === 'draft' || manifest.status === 'pending_approval') {
      return { outcome: 'not_approved' };
    }
    const hasTerminalReceipt = (current: DeliveryManifest) =>
      current.receipts.some((r) => r.targetId === targetId && isTerminalReceipt(r.outcome));
    if (hasTerminalReceipt(manifest)) {
      await this.projectReceipt(scope, manifest, targetId);
      return { outcome: 'already_executed', manifest };
    }
    const target = manifest.targets.find((t) => t.targetId === targetId);
    if (!target) return { outcome: 'not_found' };
    const channel =
      this.channels.get(`${target.kind}:${target.targetId}`) ?? this.channels.get(target.kind);
    if (!channel) return { outcome: 'no_channel' };
    const approved = manifest.approvedBy;
    if (!approved?.startsWith('human:')) return { outcome: 'not_approved' };
    const actor: SessionActorRef = { type: 'human', id: approved.slice('human:'.length) };
    const role = effectiveRole(
      await this.store.listMemberships(scope, manifest.sessionId),
      actor.type,
      actor.id
    );
    if (!role || !roleAllows(role, 'delivery.approve')) return { outcome: 'not_approved' };
    for (const item of manifest.items) {
      const authorized = await this.authority.describe({
        ...item,
        tenantId: scope.tenantId,
        actor,
        validate: () => this.assertAccess(scope, actor, manifest.sessionId, 'delivery.approve')
      });
      if (!authorized || authorized.digest !== item.digest) return { outcome: 'not_approved' };
    }
    const claimed = await this.deliveries.claimTarget({ scope, manifestId, targetId });
    if (!claimed) {
      const latest = await this.deliveries.getManifest(scope, manifestId);
      if (!latest) return { outcome: 'not_found' };
      if (hasTerminalReceipt(latest)) {
        await this.projectReceipt(scope, latest, targetId);
        return { outcome: 'already_executed', manifest: latest };
      }
      if (!channel.replaySafe) return { outcome: 'already_executed', manifest: latest };
    }
    // Only an explicitly idempotent owner may retry a lost acknowledgement.
    // Other channels retain their claim and unknown effect for reconciliation.
    const validate = () => this.assertAccess(scope, actor, manifest.sessionId, 'delivery.approve');
    const publish = async () => {
      await validate();
      const result = await channel
        .deliver({
          retryRetired: caller?.type === 'human',
          idempotencyKey: `delivery:${manifestId}:${targetId}`,
          target,
          actor,
          items: manifest.items,
          validate,
          tenantId: scope.tenantId
        })
        .catch(() => ({
          outcome: 'unknown' as const,
          evidenceRef: 'delivery acknowledgement unavailable'
        }));
      await validate();
      const updated = await this.deliveries.appendReceipt({
        scope,
        manifestId,
        receipt: {
          targetId,
          outcome: result.outcome,
          ...('externalKey' in result && result.externalKey !== undefined
            ? { externalKey: result.externalKey }
            : {}),
          ...('evidenceRef' in result && result.evidenceRef !== undefined
            ? { evidenceRef: result.evidenceRef }
            : {})
        },
        now: this.now()
      });
      await this.projectReceipt(scope, updated, targetId);
      return { outcome: 'delivered' as const, manifest: updated };
    };
    const resources = () =>
      this.authority.withExport
        ? this.authority.withExport(
            { tenantId: scope.tenantId, actor, items: manifest.items, validate },
            publish
          )
        : publish();
    return this.withAccess
      ? this.withAccess({ scope, actor, manifest, validate }, resources)
      : resources();
  }

  private async projectReceipt(
    scope: SessionTenantScope,
    manifest: DeliveryManifest,
    targetId: string
  ): Promise<void> {
    const receipt = manifest.receipts.find((candidate) => candidate.targetId === targetId);
    if (!receipt) return;
    const eventId = deliveryReceiptEventId(manifest.manifestId, targetId, receipt.outcome);
    await this.store.appendEvents(scope, manifest.sessionId, [
      {
        eventId,
        type: 'delivery.receipt',
        source: {
          kind: 'session',
          id: manifest.sessionId,
          eventId
        },
        actor: { type: 'service', id: 'delivery' },
        itemId: `delivery:${manifest.manifestId}`,
        payload: {
          manifestId: manifest.manifestId,
          sourceInputSeq: manifest.sourceInputSeq,
          answeringInputSeq: manifest.answeringInputSeq,
          status: manifest.status,
          receipts: manifest.receipts,
          items: manifest.items,
          targets: manifest.targets,
          targetId,
          outcome: receipt.outcome,
          summary:
            receipt.outcome === 'succeeded'
              ? '交付完成'
              : receipt.outcome === 'unknown'
                ? '交付结果待核对'
                : '交付失败'
        },
        occurredAt: this.now()
      }
    ]);
  }

  /** Pump resumes only claimed effects, never executes an unrequested target. */
  async recoverPending(limit = 100): Promise<void> {
    for (const row of await this.deliveries.pendingTargets(limit, this.recoveryCursor)) {
      this.recoveryCursor = { manifestId: row.manifestId, targetId: row.targetId };
      await this.execute({ tenantId: row.tenantId }, row.manifestId, row.targetId);
    }
  }

  /** Member-facing read of one manifest (session.read gate). */
  async get(
    scope: SessionTenantScope,
    actor: SessionActorRef,
    manifestId: string
  ): Promise<DeliveryManifest | null> {
    const manifest = await this.deliveries.getManifest(scope, manifestId);
    if (!manifest) return null;
    const memberships = await this.store.listMemberships(scope, manifest.sessionId);
    const role = effectiveRole(memberships, actor.type, actor.id);
    if (!role || !roleAllows(role, 'session.read')) return null;
    const session = await this.store.getSession(scope, manifest.sessionId);
    const position = session ? readingPositionOf(session, memberships, actor.type, actor.id) : null;
    if (!position || !contentVisible(position, 'members', manifest.sourceInputSeq ?? null))
      return null;
    for (const item of manifest.items) {
      if (
        !(await this.authority.describe({
          ...item,
          tenantId: scope.tenantId,
          actor,
          validate: () => this.assertAccess(scope, actor, manifest.sessionId, 'session.read')
        }))
      )
        return null;
    }
    return manifest;
  }

  /** Download real content for one manifest item. */
  async download(
    scope: SessionTenantScope,
    actor: SessionActorRef,
    manifestId: string,
    resourceId: string
  ): Promise<
    | { outcome: 'content'; bytes: Uint8Array; digest: string }
    | { outcome: 'not_found' }
    | { outcome: 'refused'; code: 'permission_denied'; message: string }
  > {
    const manifest = await this.deliveries.getManifest(scope, manifestId);
    if (!manifest) return { outcome: 'not_found' };
    if (!(await this.get(scope, actor, manifestId))) return { outcome: 'not_found' };
    const item = manifest.items.find((i) => i.resourceId === resourceId);
    if (!item) return { outcome: 'not_found' };
    const memberships = await this.store.listMemberships(scope, manifest.sessionId);
    const role = effectiveRole(memberships, actor.type, actor.id);
    if (!role || !roleAllows(role, 'session.read')) {
      return { outcome: 'refused', code: 'permission_denied', message: '无权下载该交付内容。' };
    }
    if (
      !(await this.authority.describe({
        ...item,
        tenantId: scope.tenantId,
        actor,
        validate: () => this.assertAccess(scope, actor, manifest.sessionId, 'session.read')
      }))
    )
      return { outcome: 'refused', code: 'permission_denied', message: '无权读取该资源版本。' };
    const bytes = await this.authority.read({
      ...item,
      purpose: 'export',
      tenantId: scope.tenantId,
      actor,
      validate: () => this.assertAccess(scope, actor, manifest.sessionId, 'session.read')
    });
    return { outcome: 'content', bytes, digest: item.digest };
  }
}
