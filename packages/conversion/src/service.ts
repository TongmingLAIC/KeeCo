import { newEntityId } from '@keeco/ids';
import { authoringPluginKey } from './authoring.js';
import { CONSTRUCTION_PROMPT_MAX_RUNES, constructionPrompt } from './brief.js';
import { experienceConstructionPrompt, experiencePrompt, isValidExperience } from './experience.js';
import {
  conversionCollaborationCommandId,
  conversionCollaborationRequestKey,
  conversionWriteIdempotencyKey,
  conversionWriteOperationId,
  parseCreateIdempotencyKey
} from './identity.js';
import type {
  CollaborationStarter,
  ConstructionAgentResolver,
  ConversionActor,
  ConversionAuditWriter,
  ConversionExperienceResolver,
  ConversionProductWriter,
  ConversionSourceResolver,
  ConversionStore,
  ConversionTransactor,
  CreateJobCommand,
  ExternalExecutionObserver,
  CollaborationCanceller,
  NativeProductBuilder,
  SourceDocument
} from './ports.js';
import { bindingRef, compileRoute } from './route.js';
import {
  CONSTRUCTION_CANCELLED,
  CONSTRUCTION_WAITING_APPROVAL,
  ConversionError,
  ConstructionSignal,
  EXTERNAL_CONSTRUCTION_FAILED,
  emptyExternalExecution,
  emptyWriteReceipt,
  hasExternalIdentity,
  jobNotFoundError,
  mergeExternalExecutionOnce,
  parseTargetKind,
  sameCreateInput,
  unauthenticatedError,
  type ConversionJob,
  type ExperienceSnapshot,
  type ProductRef
} from './types.js';

/**
 * Conversion use cases, ported from the legacy Go
 * `capabilityconversion/service/service.go`. The persistent job is the single
 * authority: construction runs, receipts and product lookups only ever
 * advance the stored row. Recovery is lease-based (a background sweep claims
 * active jobs whose lease expired — a dead process can never strand a job),
 * idempotent (deterministic request keys make a re-driven start a dedup hit,
 * not a second run), and never replays unknown external outcomes.
 *
 * The legacy module audited nothing; this port records lifecycle transitions
 * in the same transaction as the mutation (P21a pattern), so an audit
 * failure rolls the mutation back instead of leaving an unaudited write.
 */

const MAX_SOURCES = 12;
/** prompt+sources must fit the collaboration message limit with headroom. */
const MAX_SOURCED_PROMPT_RUNES = CONSTRUCTION_PROMPT_MAX_RUNES - 1024;
const MAX_EXPERIENCE_PROMPT_RUNES = 60_000;
const EXPERIENCE_DIGEST_LENGTH = 71; // 'sha256:' + 64 hex
const MAX_MATTER_ID_LENGTH = 256;
export const LIST_JOBS_LIMIT = 50;

const runeLength = (value: string): number => Array.from(value).length;

export interface ConversionServiceDeps {
  store: ConversionStore | null;
  transactor: ConversionTransactor | null;
  audit: ConversionAuditWriter | null;
  sources: ConversionSourceResolver | null;
  experience: ConversionExperienceResolver | null;
  native: NativeProductBuilder | null;
  constructionAgents: ConstructionAgentResolver | null;
  /**
   * The collaboration construction lane retired with the aggregate (US11
   * slice (c)): these three are optional so a production composition that
   * binds no transitional authority compiles — the service keeps the honest
   * `conversion_collaboration_unbound` refusal while they stay unset. Only
   * the transitional test fixture (tests/helpers/conversion-collaboration-
   * fixture.ts) binds them.
   */
  collaboration?: CollaborationStarter | null;
  canceller?: CollaborationCanceller | null;
  receipts?: ExternalExecutionObserver | null;
  products: ConversionProductWriter | null;
  now?: () => Date;
  newId?: () => string;
  /** Lease identity of this process; defaults to a random instance id. */
  instanceId?: string;
  /** Recovery sweep cadence (legacy observe interval: 2s). */
  sweepIntervalMs?: number;
  /** Recovery lease TTL; a crashed owner's jobs become claimable after it. */
  leaseTtlMs?: number;
  /** Max jobs one sweep tick drives concurrently. */
  sweepBatch?: number;
  /** Background observation horizon per job (legacy: 30 minutes). Pull
   * refresh on GetJob continues to work past it. */
  observationTimeoutMs?: number;
}

export class ConversionService {
  private readonly store: ConversionStore | null;
  private readonly transactor: ConversionTransactor | null;
  private readonly audit: ConversionAuditWriter | null;
  private readonly sources: ConversionSourceResolver | null;
  private readonly experience: ConversionExperienceResolver | null;
  private readonly native: NativeProductBuilder | null;
  private readonly constructionAgents: ConstructionAgentResolver | null;
  private readonly collaboration: CollaborationStarter | null;
  private readonly canceller: CollaborationCanceller | null;
  private readonly receipts: ExternalExecutionObserver | null;
  private readonly products: ConversionProductWriter | null;
  private readonly now: () => Date;
  private readonly newId: () => string;
  readonly instanceId: string;
  private readonly sweepIntervalMs: number;
  private readonly leaseTtlMs: number;
  private readonly sweepBatch: number;
  private readonly observationTimeoutMs: number;

  private closedFlag = false;
  private sweeping = false;
  private sweepTimer: ReturnType<typeof setInterval> | null = null;
  /** In-flight admitted calls; drains to 0 before dispose completes. */
  private active = 0;
  private readonly idle: Array<() => void> = [];

  constructor(deps: ConversionServiceDeps) {
    this.store = deps.store;
    this.transactor = deps.transactor;
    this.audit = deps.audit;
    this.sources = deps.sources;
    this.experience = deps.experience;
    this.native = deps.native;
    this.constructionAgents = deps.constructionAgents;
    this.collaboration = deps.collaboration ?? null;
    this.canceller = deps.canceller ?? null;
    this.receipts = deps.receipts ?? null;
    this.products = deps.products;
    this.now = deps.now ?? (() => new Date());
    this.newId = deps.newId ?? (() => newEntityId());
    this.instanceId = deps.instanceId ?? newEntityId();
    this.sweepIntervalMs = deps.sweepIntervalMs ?? 2000;
    this.leaseTtlMs = deps.leaseTtlMs ?? 30_000;
    this.sweepBatch = deps.sweepBatch ?? 8;
    this.observationTimeoutMs = deps.observationTimeoutMs ?? 30 * 60_000;
  }

  /** Stop accepting work; the sweep stops claiming. Admitted calls converge. */
  close(): void {
    this.closedFlag = true;
    if (this.sweepTimer !== null) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = null;
    }
  }

  /** Wait until every admitted call and sweep step has settled. */
  async drain(): Promise<void> {
    while (this.active > 0 || this.sweeping) {
      await new Promise<void>((resolve) => {
        this.idle.push(resolve);
      });
    }
  }

  get closed(): boolean {
    return this.closedFlag;
  }

  /** Start the lease-based recovery sweep (plugin lifecycle calls this). */
  startSweep(): void {
    if (this.sweepTimer !== null || this.store === null) return;
    this.sweepTimer = setInterval(() => {
      void this.sweepOnce().catch(() => undefined);
    }, this.sweepIntervalMs);
    this.sweepTimer.unref?.();
  }

  private assertOpen(): void {
    if (this.closedFlag) {
      throw new ConversionError('unavailable', 'conversion_unavailable', '转换服务已关闭。');
    }
  }

  private async track<T>(work: () => Promise<T>): Promise<T> {
    this.active += 1;
    try {
      return await work();
    } finally {
      this.active -= 1;
      if (this.active === 0 && !this.sweeping) {
        const waiters = this.idle.splice(0);
        for (const resolve of waiters) resolve();
      }
    }
  }

  /** Read paths need the store; mutations additionally need the transactor
   * and the audit writer — a mutation without transactional audit is refused
   * before any side effect. */
  private requireStore(): ConversionStore {
    this.assertOpen();
    if (!this.store) {
      throw new ConversionError('unavailable', 'conversion_unavailable', '转换服务不可用。');
    }
    return this.store;
  }

  private requireMutationWired(): ConversionStore {
    const store = this.requireStore();
    if (!this.transactor || !this.audit) {
      throw new ConversionError('unavailable', 'conversion_unavailable', '转换服务不可用。');
    }
    return store;
  }

  private static requireActor(actor: ConversionActor): void {
    if (actor.tenantId.trim() === '' || actor.userId.trim() === '') throw unauthenticatedError();
  }

  // ------------------------------------------------------------------ create

  async create(actor: ConversionActor, command: CreateJobCommand): Promise<ConversionJob> {
    const store = this.requireMutationWired();
    return this.track(async () => {
      ConversionService.requireActor(actor);
      const { tenantId, userId } = actor;

      const kind = parseTargetKind(command.targetKind);
      if (kind === null) {
        throw new ConversionError(
          'invalid',
          'conversion_target_kind_invalid',
          '转化目标必须是智能体、技能、插件或工作流。'
        );
      }
      let prompt = command.prompt.trim();
      if (prompt === '' || runeLength(prompt) > CONSTRUCTION_PROMPT_MAX_RUNES) {
        throw new ConversionError('invalid', 'conversion_prompt_invalid', '转化提示词不能为空。');
      }
      if (command.attachmentIds.length > 0) {
        if (!this.sources) {
          throw new ConversionError(
            'unavailable',
            'conversion_source_unavailable',
            '来源资料暂不可读取。'
          );
        }
        const documents = await this.sources.resolve(tenantId, userId, command.attachmentIds);
        prompt = sourcePrompt(prompt, documents);
      }
      const idempotencyKey = parseCreateIdempotencyKey(command.idempotencyKey);
      if (idempotencyKey === null) {
        throw new ConversionError(
          'invalid',
          'conversion_idempotency_key_invalid',
          '转化幂等键无效。'
        );
      }
      const sandboxId = command.sandboxId.trim();
      const serviceName = command.serviceName.trim();
      const experienceDigest = command.experience?.expectedDigest ?? '';

      if (idempotencyKey !== '') {
        const existing = await store
          .getJobByIdempotencyKey(tenantId, userId, idempotencyKey)
          .catch((error: unknown) => {
            if (error instanceof ConversionError && error.kind === 'not_found') return null;
            throw error;
          });
        if (existing !== null) {
          if (!sameCreateInput(existing, kind, prompt, sandboxId, serviceName, experienceDigest)) {
            throw idempotencyConflict();
          }
          if (existing.experience !== null) {
            if (command.experience?.matterId !== existing.experience.matterId) {
              throw idempotencyConflict();
            }
            await this.previewExperience(actor, existing.experience.matterId);
          }
          return existing;
        }
      }

      const experience = await this.resolveExperience(actor, kind, command.experience);
      if (experience !== null) {
        if (idempotencyKey === '') {
          throw new ConversionError(
            'invalid',
            'conversion_idempotency_key_invalid',
            '事项转技能需要可重试的提交标识。'
          );
        }
        if (runeLength(experiencePrompt(prompt, experience)) > MAX_EXPERIENCE_PROMPT_RUNES) {
          throw new ConversionError(
            'invalid',
            'conversion_experience_too_large',
            '经验材料过长，请缩小来源范围。'
          );
        }
      }

      const now = this.now();
      const decision = compileRoute(command.sandboxId, command.serviceName);
      const job: ConversionJob = {
        tenantId,
        id: this.newId(),
        ownerUserId: userId,
        targetKind: kind,
        prompt,
        experience,
        status: 'queued',
        sandboxId,
        serviceName,
        taskId: '',
        runId: '',
        agentId: '',
        collaborationId: '',
        grantId: '',
        route: decision.route,
        reasonCode: decision.reasonCode,
        policyRevisionId: decision.policyRevisionId,
        policyDigest: decision.policyDigest,
        agentSlotBindingRef: '',
        authoringPluginKey: '',
        externalExecution: emptyExternalExecution(),
        resultText: '',
        productId: '',
        productName: '',
        productRevision: '',
        writeReceipt: emptyWriteReceipt(tenantId),
        lastError: '',
        idempotencyKey,
        createdAt: now,
        updatedAt: now,
        events: [],
        leaseOwner: '',
        leaseUntil: null
      };

      const native = this.native !== null && this.native.supports(kind);
      if (!native && (!this.constructionAgents || !this.collaboration)) {
        throw new ConversionError(
          'unavailable',
          'conversion_collaboration_unbound',
          '尚未关联用于提炼技能的会话。'
        );
      }
      if (!native) {
        const agent = await this.constructionAgents!.resolve(tenantId, userId, kind, decision);
        agent.agentId = agent.agentId.trim();
        agent.grantId = agent.grantId.trim();
        if (agent.agentId === '') agent.agentId = agent.grantId;
        if (agent.agentId === '') {
          throw new ConversionError(
            'unavailable',
            'workspace_session_unbound',
            '没有可启动的建设智能体。'
          );
        }
        if (agent.route.trim() !== '' && agent.route !== decision.route) {
          throw new ConversionError(
            'unavailable',
            'conversion_route_drift',
            '建设路由与精确 Binding 不一致。'
          );
        }
        job.agentId = agent.agentId;
        job.grantId = agent.grantId;
        job.authoringPluginKey = authoringPluginKey(kind);
        job.agentSlotBindingRef = agent.bindingRef.trim();
        if (job.agentSlotBindingRef === '') {
          job.agentSlotBindingRef = bindingRef(job.grantId, job.agentId, '', decision.route);
        }
      }

      try {
        await this.transactor!.within(async (tx) => {
          await store.insertJob(job, tx);
          await this.audit!.record(this.auditEntry(actor, 'conversion.job.create', job), tx);
        });
      } catch (error) {
        if (
          idempotencyKey !== '' &&
          error instanceof ConversionError &&
          error.kind === 'conflict'
        ) {
          return this.replayIdempotentCreate(
            actor,
            idempotencyKey,
            kind,
            prompt,
            sandboxId,
            serviceName,
            experienceDigest
          );
        }
        if (error instanceof ConversionError) throw error;
        throw new ConversionError('internal', 'conversion_job_write', '无法保存转化任务。');
      }

      if (native) {
        job.status = 'waiting_product';
        job.updatedAt = this.now();
        await this.persistTransition(actor, job, 'conversion.job.start', { route: 'native' });
        return job;
      }
      return this.startConstruction(actor, job, experience);
    });
  }

  /** Drive the collaboration start for a queued non-native job. Idempotent:
   * the request key is deterministic, so recovery re-driving a job whose
   * start already landed converges instead of duplicating the run. */
  private async startConstruction(
    actor: ConversionActor,
    job: ConversionJob,
    experience: ExperienceSnapshot | null
  ): Promise<ConversionJob> {
    const message =
      experience !== null
        ? experienceConstructionPrompt(job.prompt, job.id, experience)
        : constructionPrompt(job.targetKind, job.prompt, job.id);
    let admission;
    try {
      admission = await this.collaboration!.start({
        tenantId: actor.tenantId,
        userId: actor.userId,
        commandId: conversionCollaborationCommandId(job.id),
        requestKey: conversionCollaborationRequestKey(job.id),
        message,
        agentId: job.agentId,
        targetKind: job.targetKind
      });
    } catch (error) {
      throw await this.fail(
        actor,
        job,
        error,
        'conversion_start_failed',
        '暂时无法开始生成，需求和来源已保存，尚未生成可用产物。'
      );
    }
    job.collaborationId = admission.collaborationId.trim();
    const runId = admission.runId.trim();
    if (runId !== '') job.runId = runId;
    if (job.collaborationId === '') {
      throw await this.fail(
        actor,
        job,
        null,
        'conversion_start_failed',
        '暂时无法开始生成，需求和来源已保存，尚未生成可用产物。'
      );
    }
    job.status = 'waiting_product';
    job.updatedAt = this.now();
    await this.persistTransition(actor, job, 'conversion.job.start', {
      collaborationId: job.collaborationId,
      runId: job.runId
    });
    return job;
  }

  // -------------------------------------------------------------------- read

  async getJob(actor: ConversionActor, id: string): Promise<ConversionJob> {
    const store = this.requireStore();
    return this.track(async () => {
      ConversionService.requireActor(actor);
      const job = await store.getJob(actor.tenantId, id.trim());
      if (job.ownerUserId !== actor.userId) throw jobNotFoundError();
      if (job.experience !== null) {
        await this.previewExperience(actor, job.experience.matterId);
      }
      return this.refreshBoundProduct(actor, job);
    });
  }

  async listJobs(actor: ConversionActor, limit: number): Promise<ConversionJob[]> {
    const store = this.requireStore();
    return this.track(async () => {
      ConversionService.requireActor(actor);
      const capped = limit <= 0 || limit > LIST_JOBS_LIMIT ? LIST_JOBS_LIMIT : limit;
      const jobs = await store.listJobs(actor.tenantId, actor.userId, capped);
      const visible: ConversionJob[] = [];
      for (const job of jobs) {
        if (job.experience !== null) {
          try {
            await this.previewExperience(actor, job.experience.matterId);
          } catch (error) {
            if (
              error instanceof ConversionError &&
              (error.kind === 'not_found' || error.kind === 'forbidden')
            ) {
              continue;
            }
            throw error;
          }
        }
        visible.push(job);
      }
      return visible;
    });
  }

  async previewExperience(actor: ConversionActor, matterId: string): Promise<ExperienceSnapshot> {
    this.assertOpen();
    return this.track(async () => {
      ConversionService.requireActor(actor);
      if (!this.experience) {
        throw new ConversionError(
          'unavailable',
          'conversion_experience_unavailable',
          '事项经验暂不可读取。'
        );
      }
      const trimmed = matterId.trim();
      if (trimmed === '' || trimmed.length > MAX_MATTER_ID_LENGTH) {
        throw new ConversionError('invalid', 'conversion_experience_invalid', '请选择来源事项。');
      }
      const snapshot = await this.experience.resolve(actor.tenantId, actor.userId, trimmed);
      if (
        !isValidExperience(snapshot) ||
        snapshot.tenantId !== actor.tenantId ||
        snapshot.ownerUserId !== actor.userId ||
        snapshot.matterId !== trimmed
      ) {
        throw new ConversionError(
          'unavailable',
          'conversion_experience_invalid',
          '事项经验证据不完整。'
        );
      }
      return snapshot;
    });
  }

  // ------------------------------------------------------------------ cancel

  async cancel(actor: ConversionActor, id: string): Promise<ConversionJob> {
    this.requireMutationWired();
    return this.track(async () => {
      ConversionService.requireActor(actor);
      const job = await this.store!.getJob(actor.tenantId, id.trim());
      if (job.ownerUserId !== actor.userId) throw jobNotFoundError();
      if (job.status === 'cancelled' || job.status === 'completed' || job.status === 'failed') {
        return job;
      }
      const runId = job.runId.trim();
      if (runId === '' || !this.canceller) {
        return this.markCancelled(actor, job, '');
      }
      let message = '';
      try {
        await this.canceller.cancel(actor.tenantId, actor.userId, runId);
      } catch (error) {
        message = cancelUnknownMessage(error);
      }
      job.status = 'cancelling';
      job.lastError = message;
      job.updatedAt = this.now();
      await this.persistTransition(actor, job, 'conversion.job.cancel', { runId });
      return job;
    });
  }

  // ---------------------------------------------------------------- recovery

  /**
   * One recovery sweep tick: claim a bounded batch of active jobs whose lease
   * is absent or expired and drive each one step. Queued jobs are re-driven
   * through the idempotent start; the rest are refreshed against the receipt
   * observer and product authority. Sweep errors never crash the loop; a job
   * whose step throws is retried after its lease expires.
   */
  async sweepOnce(): Promise<number> {
    if (this.closedFlag || this.store === null || this.sweeping) return 0;
    this.sweeping = true;
    try {
      const now = this.now();
      const claimed = await this.store.claimActiveJobs(
        this.instanceId,
        now,
        new Date(now.getTime() + this.leaseTtlMs),
        this.sweepBatch
      );
      await Promise.all(
        claimed.map(async (job) => {
          try {
            const horizon = job.createdAt.getTime() + this.observationTimeoutMs;
            if (this.now().getTime() <= horizon) {
              await this.recoverStep(job);
            }
          } catch {
            // A failed step leaves the row for the next lease expiry.
          } finally {
            await this.store!.releaseLease(job.tenantId, job.id, this.instanceId).catch(
              () => undefined
            );
          }
        })
      );
      return claimed.length;
    } finally {
      this.sweeping = false;
      if (this.active === 0) {
        const waiters = this.idle.splice(0);
        for (const resolve of waiters) resolve();
      }
    }
  }

  private async recoverStep(job: ConversionJob): Promise<void> {
    const actor: ConversionActor = { tenantId: job.tenantId, userId: job.ownerUserId };
    if (job.status === 'queued') {
      const native = this.native !== null && this.native.supports(job.targetKind);
      if (native || job.agentId.trim() !== '') {
        if (native && job.agentId.trim() === '') {
          await this.buildNative(actor, job);
          return;
        }
        await this.startConstruction(actor, job, job.experience);
        return;
      }
      // No construction agent was ever bound (crash before resolution is
      // impossible — resolution precedes insert — so this row is only
      // reachable when the collaboration binding was never configured).
      return;
    }
    if (
      this.native !== null &&
      this.native.supports(job.targetKind) &&
      job.agentId.trim() === '' &&
      job.status === 'waiting_product'
    ) {
      await this.buildNative(actor, job);
      return;
    }
    await this.refreshBoundProduct(actor, job);
  }

  private async buildNative(actor: ConversionActor, job: ConversionJob): Promise<ConversionJob> {
    let product: ProductRef;
    try {
      product = await this.native!.build(actor.tenantId, actor.userId, job);
    } catch (error) {
      throw await this.fail(
        actor,
        job,
        error,
        'conversion_product_unavailable',
        backfillFailure(error)
      );
    }
    if (
      product.kind === 'skill' &&
      (!product.revision.startsWith('draft:') ||
        product.definitionDigest.length !== EXPERIENCE_DIGEST_LENGTH)
    ) {
      throw await this.fail(
        actor,
        job,
        null,
        'conversion_product_unavailable',
        '生成结果未形成可核对的草稿。'
      );
    }
    return this.completeWithProduct(actor, job, product);
  }

  // ----------------------------------------------------------------- refresh

  /**
   * Merge the external receipt once, map collaboration/execution signals,
   * then complete from the bound product lookup. Mirrors legacy
   * refreshBoundProduct exactly: a generic observer error is ignored (the job
   * is returned unchanged), never treated as a construction failure.
   */
  private async refreshBoundProduct(
    actor: ConversionActor,
    job: ConversionJob
  ): Promise<ConversionJob> {
    let current = job;
    if (
      this.receipts !== null &&
      (current.status === 'waiting_product' ||
        current.status === 'waiting_approval' ||
        current.status === 'completed' ||
        current.status === 'running' ||
        current.status === 'admitted' ||
        current.status === 'cancelling')
    ) {
      try {
        const receipt = await this.receipts.observe(actor.tenantId, actor.userId, current);
        const merged = mergeExternalExecutionOnce(current.externalExecution, receipt);
        let changed =
          merged.taskId !== current.externalExecution.taskId ||
          merged.queueId !== current.externalExecution.queueId ||
          merged.runId !== current.externalExecution.runId ||
          merged.traceId !== current.externalExecution.traceId;
        current = { ...current, externalExecution: merged };
        if (current.status === 'waiting_approval') {
          current = { ...current, status: 'waiting_product', lastError: '' };
          changed = true;
        }
        if (changed) {
          current = { ...current, updatedAt: this.now() };
          await this.updateJob(current);
        }
      } catch (error) {
        if (error instanceof ConstructionSignal) {
          if (error.signal === CONSTRUCTION_CANCELLED) {
            return this.markCancelled(actor, current, '');
          }
          if (error.signal === EXTERNAL_CONSTRUCTION_FAILED) {
            if (current.status === 'cancelling') {
              return this.markCancelled(actor, current, error.message);
            }
            throw await this.fail(
              actor,
              current,
              error,
              'conversion_execution_failed',
              '生成未完成，已保留本次需求和执行记录。'
            );
          }
          if (error.signal === CONSTRUCTION_WAITING_APPROVAL) {
            if (current.status === 'cancelling') return current;
            return this.markWaitingApproval(current);
          }
        }
        // Generic observer failure: leave the job untouched (legacy parity).
      }
    }
    if (current.status === 'cancelling') return current;
    if (this.products === null || current.status !== 'waiting_product') return current;
    let product: ProductRef | null;
    try {
      product = await this.products.lookupBound(actor.tenantId, actor.userId, current);
    } catch (error) {
      throw await this.fail(
        actor,
        current,
        error,
        'conversion_product_unavailable',
        backfillFailure(error)
      );
    }
    if (product === null || product.id.trim() === '') return current;
    if (
      current.experience !== null &&
      (product.kind !== 'skill' ||
        !product.revision.startsWith('draft:') ||
        product.definitionDigest.length !== EXPERIENCE_DIGEST_LENGTH)
    ) {
      return current;
    }
    if (current.route === 'external_workspace' && !hasExternalIdentity(current.externalExecution)) {
      return current;
    }
    return this.completeWithProduct(actor, current, product);
  }

  private async completeWithProduct(
    actor: ConversionActor,
    job: ConversionJob,
    product: ProductRef
  ): Promise<ConversionJob> {
    if (product.id.trim() === '' || product.kind !== job.targetKind) {
      throw await this.fail(
        actor,
        job,
        null,
        'conversion_product_unavailable',
        '生成结果未形成可核对的草稿。'
      );
    }
    const completed: ConversionJob = {
      ...job,
      productId: product.id,
      productName: product.name,
      productRevision: product.revision,
      writeReceipt: {
        tenantId: actor.tenantId,
        operationId: conversionWriteOperationId(job.id),
        idempotencyKey: conversionWriteIdempotencyKey(job.targetKind, job.id),
        definitionDigest: product.definitionDigest,
        occurredAt: this.now()
      },
      status: 'completed',
      lastError: '',
      updatedAt: this.now()
    };
    await this.persistTransition(actor, completed, 'conversion.job.complete', {
      productId: product.id,
      productRevision: product.revision
    });
    return completed;
  }

  private async markCancelled(
    actor: ConversionActor,
    job: ConversionJob,
    message: string
  ): Promise<ConversionJob> {
    const cancelled: ConversionJob = {
      ...job,
      status: 'cancelled',
      lastError: message.trim(),
      updatedAt: this.now()
    };
    await this.persistTransition(actor, cancelled, 'conversion.job.cancel', {
      runId: cancelled.runId
    });
    return cancelled;
  }

  private async markWaitingApproval(job: ConversionJob): Promise<ConversionJob> {
    if (job.status === 'waiting_approval') return job;
    const waiting: ConversionJob = {
      ...job,
      status: 'waiting_approval',
      lastError: '',
      updatedAt: this.now()
    };
    await this.updateJob(waiting);
    return waiting;
  }

  /**
   * Persist a terminal failure. A ConversionError cause keeps its own
   * kind/code/message; anything else uses the supplied ones. The job row is
   * the record of the failure; the thrown error is the caller's answer.
   */
  private async fail(
    actor: ConversionActor,
    job: ConversionJob,
    cause: unknown,
    code:
      'conversion_start_failed' | 'conversion_execution_failed' | 'conversion_product_unavailable',
    message: string
  ): Promise<ConversionError> {
    let kind: ConversionError['kind'] = 'unavailable';
    let finalCode: ConversionError['code'] = code;
    let finalMessage = message;
    if (cause instanceof ConversionError && cause.message.trim() !== '') {
      kind = cause.kind;
      finalCode = cause.code;
      finalMessage = cause.message;
    }
    const failed: ConversionJob = {
      ...job,
      status: 'failed',
      lastError: finalMessage.trim(),
      updatedAt: this.now()
    };
    await this.persistTransition(actor, failed, 'conversion.job.fail', { code: finalCode });
    return new ConversionError(kind, finalCode, finalMessage);
  }

  // ------------------------------------------------------------- persistence

  /** Mutation + audit in one transaction; both are required (checked at
   * entry), so a transition can never land unaudited. Persist failures map to
   * the legacy conversion_job_write internal error — the row did not change. */
  private async persistTransition(
    actor: ConversionActor,
    job: ConversionJob,
    action:
      | 'conversion.job.start'
      | 'conversion.job.cancel'
      | 'conversion.job.complete'
      | 'conversion.job.fail',
    payload: Record<string, unknown>
  ): Promise<void> {
    await this.transactor!.within(async (tx) => {
      await this.store!.updateJob(job, tx);
      await this.audit!.record(this.auditEntry(actor, action, job, payload), tx);
    }).catch(() => {
      throw new ConversionError('internal', 'conversion_job_write', '无法保存转化任务。');
    });
  }

  /** Receipt-merge updates carry no audit transition (legacy parity: the
   * merge is a projection, not a lifecycle event). */
  private async updateJob(job: ConversionJob): Promise<void> {
    await this.store!.updateJob(job).catch((error: unknown) => {
      if (error instanceof ConversionError) throw error;
      throw new ConversionError('internal', 'conversion_job_write', '无法保存转化任务。');
    });
  }

  private auditEntry(
    actor: ConversionActor,
    action:
      | 'conversion.job.create'
      | 'conversion.job.start'
      | 'conversion.job.cancel'
      | 'conversion.job.complete'
      | 'conversion.job.fail',
    job: ConversionJob,
    extra: Record<string, unknown> = {}
  ) {
    return {
      tenantId: actor.tenantId,
      actorUserId: actor.userId,
      action,
      resourceId: job.id,
      payload: {
        targetKind: job.targetKind,
        status: job.status,
        route: job.route,
        ...extra
      },
      at: this.now()
    };
  }

  private async replayIdempotentCreate(
    actor: ConversionActor,
    key: string,
    kind: ConversionJob['targetKind'],
    prompt: string,
    sandboxId: string,
    serviceName: string,
    experienceDigest: string
  ): Promise<ConversionJob> {
    const existing = await this.store!.getJobByIdempotencyKey(
      actor.tenantId,
      actor.userId,
      key
    ).catch(() => null);
    if (existing === null) {
      throw new ConversionError('internal', 'conversion_job_write', '无法保存转化任务。');
    }
    if (!sameCreateInput(existing, kind, prompt, sandboxId, serviceName, experienceDigest)) {
      throw idempotencyConflict();
    }
    return existing;
  }

  private async resolveExperience(
    actor: ConversionActor,
    kind: ConversionJob['targetKind'],
    selection: { matterId: string; expectedDigest: string } | null
  ): Promise<ExperienceSnapshot | null> {
    if (selection === null) return null;
    if (
      kind !== 'skill' ||
      !selection.expectedDigest.startsWith('sha256:') ||
      selection.expectedDigest.length !== EXPERIENCE_DIGEST_LENGTH
    ) {
      throw new ConversionError(
        'invalid',
        'conversion_experience_invalid',
        '请先核对事项经验，再生成技能草稿。'
      );
    }
    const snapshot = await this.previewExperience(actor, selection.matterId);
    if (snapshot.digest !== selection.expectedDigest) {
      throw new ConversionError(
        'conflict',
        'conversion_experience_changed',
        '来源事项或记忆已变化，请重新核对经验快照。'
      );
    }
    return snapshot;
  }
}

/**
 * Assemble the sourced prompt (legacy service/source.go): the requirement
 * plus at most 12 owner-checked source documents, each with its content
 * digest and media type, bounded so the collaboration message limit holds.
 */
export function sourcePrompt(requirement: string, documents: SourceDocument[]): string {
  if (documents.length === 0 || documents.length > MAX_SOURCES) {
    throw new ConversionError('invalid', 'conversion_source_invalid', '请选择可读取的来源资料。');
  }
  let builder = requirement.trim();
  builder += '\n\n来源资料（已由平台校验归属与内容摘要）：';
  for (const document of documents) {
    const name = document.name.trim();
    const content = document.content.trim();
    const digest = document.contentDigest.trim();
    if (name === '' || content === '' || digest === '') {
      throw new ConversionError(
        'invalid',
        'conversion_source_invalid',
        '来源资料无法用于能力转化。'
      );
    }
    builder += `\n\n--- 来源：${name}\n内容摘要：${digest}\n媒体类型：${document.mediaType.trim()}\n`;
    if (document.contextTruncated) {
      builder += '说明：来源内容较长，本次使用平台提取的有效范围。\n';
    }
    builder += '正文：\n';
    builder += content;
  }
  if (runeLength(builder) > MAX_SOURCED_PROMPT_RUNES) {
    throw new ConversionError(
      'invalid',
      'conversion_source_too_large',
      '来源资料过长，请缩小范围后重试。'
    );
  }
  return builder;
}

function idempotencyConflict(): ConversionError {
  return new ConversionError(
    'conflict',
    'conversion_idempotency_conflict',
    '转化幂等键已绑定其他请求。'
  );
}

function cancelUnknownMessage(error: unknown): string {
  if (error instanceof ConversionError && error.message.trim() !== '') return error.message;
  if (error instanceof Error && error.message.trim() !== '') return error.message.trim();
  return '取消结果尚未确认。';
}

function backfillFailure(error: unknown): string {
  if (error instanceof ConversionError && error.message.trim() !== '') return error.message;
  return '产物回填失败。';
}
