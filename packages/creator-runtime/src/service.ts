import { localizedAssetField } from '@keeco/contracts';

import type { EvaluationPort, EvaluationModelCall, EvaluationCandidate } from '@keeco/evaluation';
import { authoringRequirementsSchema, type AuthoringRequirements } from '@keeco/authoring-guidance';
import { newEntityId } from '@keeco/ids';
import { CreatorRegistry, creatorDigest } from './registry.js';
import {
  assertCreatorCreationActor,
  captureCreatorCreation,
  type CreatorCreationContext
} from './creation-evidence.js';
import {
  CreatorError,
  creatorRepairBudget,
  creatorActorIdentity,
  type CreatorOptimizationPort,
  type CreatorActor,
  type CreatorArtifact,
  type CreatorCapabilityContext,
  type CreatorCommandBinding,
  type CreatorCheckpoint,
  type CreatorStep,
  type CreatorDomain,
  type CreatorJob,
  type CreatorKind,
  type CreatorPin,
  type CreatorStore
} from './types.js';

export interface CreatorServiceOptions {
  store: CreatorStore;
  registry: CreatorRegistry;
  domains: Partial<Record<CreatorKind, CreatorDomain>>;
  resolveDomain?(kind: CreatorKind, pin: CreatorPin): Promise<CreatorDomain>;
  /** Checks actual Session ownership and personal resource scope on every call. */
  authorize(actor: CreatorActor, operation: 'read' | 'create' | 'test' | 'publish'): Promise<void>;
  now?: () => Date;
  confirmationTtlMs?: number;
  optimization?: CreatorOptimizationPort;
  evaluation?: {
    service: EvaluationPort;
    call(
      actor: CreatorActor,
      candidate: NonNullable<CreatorArtifact['candidate']>,
      signal: AbortSignal,
      operationId: string
    ): EvaluationModelCall;
  };
}

const actorOf = (job: CreatorJob): CreatorActor => ({
  tenantId: job.tenantId,
  userId: job.userId,
  sessionId: job.sessionId,
  ...(job.modelOrigin ? { modelOrigin: structuredClone(job.modelOrigin) } : {})
});

// Persist only the pre-existing actor fields; never spread a host's extra proof or callback.
const actorRecord = (actor: CreatorActor): CreatorActor => ({
  ...creatorActorIdentity(actor),
  ...(actor.modelOrigin ? { modelOrigin: structuredClone(actor.modelOrigin) } : {})
});

function dependencies(job: CreatorJob, artifact: CreatorArtifact): CreatorArtifact[] {
  return artifact.dependencies.map((key) => {
    const index = job.artifacts.findIndex((entry) => entry.key === key);
    if (index < 0 || index >= job.artifacts.indexOf(artifact))
      throw new CreatorError('creator_dependency_order');
    return job.artifacts[index]!;
  });
}

/** Confirm exactly the reviewed content, dependencies and observed test evidence. */
export function creatorConfirmationDigest(
  job: CreatorJob,
  artifactKeys = job.confirmation?.artifactKeys
): string {
  return creatorDigest({
    schema: artifactKeys ? 'keeco.creator-confirmation/v2' : 'keeco.creator-confirmation/v1',
    ...(artifactKeys ? { artifactKeys } : {}),
    id: job.id,
    generation: job.generation,
    actor: actorOf(job),
    scope: 'personal',
    ...(job.requirements ? { requirements: job.requirements } : {}),
    pins: job.usedCapabilities.map((id) => ({ id, pin: job.pins[id] })),
    ...(job.repairs?.length ? { repairs: job.repairs } : {}),
    artifacts: job.artifacts.map((entry) => ({
      key: entry.key,
      dependencies: entry.dependencies,
      draft: entry.draft,
      candidate: entry.candidate,
      evidence: entry.evidence,
      benchmark: entry.benchmark,
      examples: entry.examples
    }))
  });
}

/** Workflow coordination only: generation lives in plugins, testing and
 * publication live in domain owners, and decisions enter only via the host. */
export class CreatorService {
  constructor(private readonly options: CreatorServiceOptions) {}

  private now(): Date {
    return (this.options.now ?? (() => new Date()))();
  }

  private async checkpoint(
    job: CreatorJob,
    save: CreatorCheckpoint,
    step?: CreatorStep | null
  ): Promise<void> {
    job.version += 1;
    job.updatedAt = this.now().toISOString();
    await save(step);
  }

  private locked<T>(
    actor: CreatorActor,
    id: string,
    work: (job: CreatorJob, save: CreatorCheckpoint) => Promise<T>
  ): Promise<T> {
    return this.options.store.locked(actor, id, async (job, save) => {
      // A new trusted tool operation supplies its own origin. UI recovery
      // without a current invocation retains the previously persisted one.
      if (actor.modelOrigin) job.modelOrigin = structuredClone(actor.modelOrigin);
      return work(job, save);
    });
  }

  private async cancellableTest<T>(
    actor: CreatorActor,
    id: string,
    signal: AbortSignal | undefined,
    work: (signal: AbortSignal) => Promise<T>
  ): Promise<T> {
    const controller = new AbortController();
    let pending: Promise<void> | undefined;
    const refresh = async () => {
      try {
        const current = await this.options.store.get(actor, id);
        if (!current || current.cancellation)
          controller.abort(new CreatorError('creator_cancelled'));
      } catch (error) {
        controller.abort(error);
      }
    };
    await refresh();
    const combined = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
    combined.throwIfAborted();
    const timer = setInterval(() => {
      if (!pending)
        pending = refresh().finally(() => {
          pending = undefined;
        });
    }, 250);
    timer.unref();
    try {
      return await work(combined);
    } finally {
      clearInterval(timer);
      await pending;
    }
  }

  private async domain(job: CreatorJob, kind: CreatorKind): Promise<CreatorDomain> {
    const pin = job.pins[`${kind}.create`];
    if (!pin) throw new CreatorError('creator_domain_binding_missing');
    await this.options.registry.ensure(pin);
    if (this.options.resolveDomain) return this.options.resolveDomain(kind, pin);
    const domain = this.options.domains[kind];
    if (!domain) throw new CreatorError('creator_domain_binding_missing');
    return domain;
  }

  private async available(job: CreatorJob): Promise<void> {
    for (const capability of job.usedCapabilities) {
      const pin = job.pins[capability];
      if (!pin) throw new CreatorError('creator_capability_not_bound');
      await this.options.registry.ensure(pin);
      this.options.registry.resolve(capability, pin);
    }
  }

  async list(actor: CreatorActor): Promise<CreatorJob[]> {
    await this.options.authorize(actor, 'read');
    const jobs = await this.options.store.list(actor);
    const result: CreatorJob[] = [];
    for (const job of jobs)
      result.push(job.state === 'cancelling' ? await this.recoverCancellation(actor, job.id) : job);
    return result;
  }

  async get(actor: CreatorActor, id: string): Promise<CreatorJob> {
    await this.options.authorize(actor, 'read');
    const job = await this.options.store.get(actor, id);
    if (!job) throw new CreatorError('creator_not_found');
    return job.state === 'cancelling' ? this.recoverCancellation(actor, id) : job;
  }

  /** Reading a cancelled task may settle an old receipt, never execute its next step. */
  async recoverCancellation(actor: CreatorActor, id: string): Promise<CreatorJob> {
    await this.options.authorize(actor, 'read');
    const recovered = await this.options.store.tryLocked(actor, id, async (job, save) => {
      if (!job.cancellation || !job.activeStep) return structuredClone(job);
      const step = job.activeStep;
      if (step.kind === 'test' || step.kind === 'optimize') {
        // The previous worker no longer owns the task. Do not manufacture passed evidence.
        for (const repair of job.repairs ?? []) {
          if (repair.status === 'proposing' || repair.status === 'testing') {
            repair.status = 'stopped';
            repair.detail = 'creator_cancelled';
          }
        }
        delete job.failure;
        await this.checkpoint(job, save, null);
        return structuredClone(job);
      }
      if (step.kind === 'draft') {
        const intent = step.draft;
        if (!intent) return structuredClone(job);
        try {
          const domain = await this.domain(job, intent.kind);
          if (!domain.recoverDraft) return structuredClone(job);
          const closure = intent.dependencies.map((key) => {
            const dependency = job.artifacts.find((entry) => entry.key === key);
            if (!dependency) throw new CreatorError('creator_dependency_changed');
            return dependency;
          });
          const draft = await domain.recoverDraft({
            actor,
            ...(job.creation ? { creation: structuredClone(job.creation) } : {}),
            operationKey: step.operationKey,
            content: intent.content,
            dependencies: closure,
            ...(intent.previous ? { previous: intent.previous } : {}),
            ...(intent.prepared ? { prepared: intent.prepared } : {})
          });
          if (!draft) return structuredClone(job);
          if (
            draft.kind !== intent.kind ||
            (intent.previous && draft.entityId !== intent.previous.entityId)
          )
            throw new CreatorError('creator_domain_kind_mismatch');
          const artifact: CreatorArtifact = {
            key: step.artifactKey,
            dependencies: intent.dependencies,
            examples: intent.examples,
            content: intent.content,
            inputDigest: creatorDigest({
              kind: intent.kind,
              content: intent.content,
              dependencies: intent.dependencies,
              examples: intent.examples
            }),
            draft
          };
          const index = job.artifacts.findIndex((entry) => entry.key === step.artifactKey);
          if (index < 0) job.artifacts.push(artifact);
          else job.artifacts[index] = artifact;
          const capability = this.options.registry.resolve(
            job.capability,
            job.pins[job.capability]!
          );
          if (
            capability.withArtifactInstruction &&
            typeof intent.content['instruction'] === 'string'
          )
            job.input = capability.withArtifactInstruction(
              job.input,
              step.artifactKey,
              intent.content['instruction']
            );
          artifact.dependencyDigest = creatorDigest(closure.map((entry) => entry.draft));
          delete job.failure;
          await this.checkpoint(job, save, null);
        } catch (error) {
          const message = error instanceof Error ? error.message : '无法核对草稿';
          if (job.failure !== message) {
            job.failure = message;
            await this.checkpoint(job, save);
          }
        }
        return structuredClone(job);
      }
      const artifact = job.artifacts.find((entry) => entry.key === step.artifactKey);
      if (!artifact?.candidate) return structuredClone(job);
      try {
        const domain = await this.domain(job, artifact.draft.kind);
        if (!domain.recoverPublication) return structuredClone(job);
        const publication = await domain.recoverPublication({
          actor,
          candidate: artifact.candidate,
          dependencies: dependencies(job, artifact),
          operationKey: step.operationKey
        });
        if (!publication) return structuredClone(job);
        if (
          publication.entityId !== artifact.draft.entityId ||
          publication.candidateDigest !== artifact.candidate.digest ||
          publication.scope !== 'personal' ||
          !publication.revisionId
        )
          throw new CreatorError('creator_publication_receipt_invalid');
        artifact.publication = publication;
        delete job.failure;
        await this.checkpoint(job, save, null);
      } catch (error) {
        const message = error instanceof Error ? error.message : '无法核对已提交结果';
        if (job.failure !== message) {
          job.failure = message;
          await this.checkpoint(job, save);
        }
      }
      return structuredClone(job);
    });
    if (recovered) return recovered;
    const current = await this.options.store.get(actor, id);
    if (!current) throw new CreatorError('creator_not_found');
    return current;
  }

  async create(
    actor: CreatorActor,
    commandName: string,
    input: Record<string, unknown>,
    requestKey: string,
    signal?: AbortSignal,
    sourceInputSeq?: number,
    creation?: CreatorCreationContext
  ): Promise<CreatorJob> {
    actor = actorRecord(actor);
    input = structuredClone(input);
    await creation?.assertCurrent();
    await this.options.authorize(actor, 'create');
    if (sourceInputSeq !== undefined) {
      const jobs = await this.options.store.list(actor);
      const exact = jobs.find((job) => job.origin?.inputSeq === sourceInputSeq);
      if (exact && exact.command !== commandName)
        throw new CreatorError('creator_command_mismatch');
      const pending = jobs.filter(
        (job) =>
          job.command === commandName &&
          job.state === 'collecting' &&
          job.origin &&
          job.origin.inputSeq < sourceInputSeq
      );
      if (!exact && pending.length > 1) throw new CreatorError('creator_command_ambiguous');
      const intake = exact ?? pending[0];
      if (intake)
        return this.locked(actor, intake.id, async (job, save) => {
          if (creation) await assertCreatorCreationActor(job, creation);
          await this.available(job);
          const parsed = this.options.registry
            .resolve(job.capability, job.pins[job.capability]!)
            .schema.parse(input);
          if (job.state === 'collecting') {
            job.input = parsed;
            job.state = 'drafting';
            await this.checkpoint(job, save);
          } else if (creatorDigest(job.input) !== creatorDigest(parsed)) {
            throw new CreatorError(
              'creator_request_conflict',
              '已有创建草稿；请读取并修订该草稿，不要重新创建。'
            );
          }
          if (job.state === 'drafting' || job.state === 'failed')
            await this.draft(job, save, signal);
          return structuredClone(job);
        });
    }
    if (!requestKey.trim() || requestKey.length > 240)
      throw new CreatorError('creator_request_key_invalid');
    const command = this.options.registry.commands().find((entry) => entry.name === commandName);
    if (!command) throw new CreatorError('creator_command_unavailable');
    // Validate before creating a durable job. Parsing never accepts model identities.
    const parsed = this.options.registry
      .resolve(command.capability, command.pin)
      .schema.parse(input);
    const time = this.now().toISOString();
    const proposed: CreatorJob = {
      ...actorRecord(actor),
      id: newEntityId(),
      command: commandName,
      capability: command.capability,
      requestKey,
      requestDigest: creatorDigest({ commandName, input: parsed }),
      input: parsed,
      generation: 1,
      version: 0,
      state: 'drafting',
      pins: this.options.registry.pins(),
      optimizationPins: this.options.optimization?.pins() ?? {},
      usedCapabilities: [command.capability],
      artifacts: [],
      createdAt: time,
      updatedAt: time
    };
    if (creation) proposed.creation = await captureCreatorCreation(proposed, creation);
    const job = await this.options.store.create(proposed);
    return this.locked(actor, job.id, async (current, save) => {
      if (current.state !== 'drafting' && current.state !== 'failed')
        return structuredClone(current);
      await this.draft(current, save, signal);
      return structuredClone(current);
    });
  }

  /** Accept only this actual human input; no model output, attachment or quote is scanned. */
  bindCommand(text: string): CreatorCommandBinding | null {
    const command = this.options.registry.match(text);
    return command
      ? {
          name: command.name,
          capability: command.capability,
          requirement: command.requirement,
          textDigest: creatorDigest(text),
          instruction: command.instruction,
          pins: this.options.registry.pins(),
          optimizationPins: this.options.optimization?.pins() ?? {}
        }
      : null;
  }

  async acceptCommand(
    actor: CreatorActor,
    source: { inputId: string; inputSeq: number; text: string },
    bound?: CreatorCommandBinding,
    creation?: CreatorCreationContext
  ): Promise<CreatorJob | null> {
    actor = actorRecord(actor);
    source = structuredClone(source);
    bound = bound ? structuredClone(bound) : undefined;
    const command = bound ?? this.bindCommand(source.text);
    if (!command) return null;
    if (command.textDigest !== creatorDigest(source.text))
      throw new CreatorError('creator_command_input_changed');
    await this.options.registry.ensure(command.pins[command.capability]!);
    this.options.registry.resolve(command.capability, command.pins[command.capability]!);
    await this.options.authorize(actor, 'create');
    const time = this.now().toISOString();
    const proposed: CreatorJob = {
      ...actorRecord(actor),
      id: newEntityId(),
      command: command.name,
      capability: command.capability,
      requestKey: `session-input:${source.inputId}`,
      requestDigest: creatorDigest({
        command: command.name,
        inputId: source.inputId,
        inputSeq: source.inputSeq,
        requirement: command.requirement
      }),
      origin: {
        inputId: source.inputId,
        inputSeq: source.inputSeq,
        requirement: command.requirement
      },
      input: {},
      generation: 1,
      version: 0,
      state: 'collecting',
      pins: structuredClone(command.pins),
      optimizationPins: structuredClone(command.optimizationPins ?? {}),
      usedCapabilities: [command.capability],
      artifacts: [],
      createdAt: time,
      updatedAt: time
    };
    if (creation) proposed.creation = await captureCreatorCreation(proposed, creation);
    return this.options.store.create(proposed);
  }

  /** Human-only continuation: settled cancellation, same drafts, fresh confirmation. */
  async resume(
    actor: CreatorActor,
    id: string,
    expectedVersion: number,
    source: NonNullable<CreatorJob['cancellation']>['source']
  ): Promise<CreatorJob> {
    await this.options.authorize(actor, 'create');
    return this.locked(actor, id, async (job, save) => {
      if (job.version !== expectedVersion) throw new CreatorError('creator_version_conflict');
      if (
        job.state !== 'cancelled' ||
        !job.cancellation ||
        job.activeStep ||
        (job.artifacts.length > 0 && job.artifacts.every((entry) => entry.publication))
      )
        throw new CreatorError('creator_not_resumable');
      await this.available(job);
      const collecting = Object.keys(job.input).length === 0;
      if (!collecting)
        this.options.registry
          .resolve(job.capability, job.pins[job.capability]!)
          .schema.parse(job.input);
      job.generation++;
      job.state = collecting ? 'collecting' : 'drafting';
      job.updatedAt = this.now().toISOString();
      delete job.failure;
      for (const artifact of job.artifacts) {
        if (artifact.publication) continue;
        delete artifact.candidate;
        delete artifact.evidence;
        delete artifact.benchmark;
        delete artifact.testProgress;
      }
      await save(null, { expectedVersion, source });
      if (!collecting) await this.draft(job, save);
      return structuredClone(job);
    });
  }

  async recordRequirements(
    actor: CreatorActor,
    id: string,
    expectedVersion: number,
    input: AuthoringRequirements
  ): Promise<CreatorJob> {
    await this.options.authorize(actor, 'create');
    const requirements = authoringRequirementsSchema.parse(input);
    return this.locked(actor, id, async (job, save) => {
      if (job.version !== expectedVersion) throw new CreatorError('creator_version_conflict');
      if (
        job.cancellation ||
        job.activeStep ||
        job.confirmation?.decision ||
        job.artifacts.some((a) => a.publication)
      )
        throw new CreatorError('creator_already_committed');
      if (creatorDigest(job.requirements ?? null) === creatorDigest(requirements))
        return structuredClone(job);
      job.requirements = requirements;
      delete job.confirmation;
      // Changed requirements must be rechecked against the same drafts.
      if (job.artifacts.length) {
        job.state = 'draft';
        for (const artifact of job.artifacts) {
          delete artifact.evidence;
          delete artifact.benchmark;
          delete artifact.testProgress;
        }
      }
      await this.checkpoint(job, save);
      return structuredClone(job);
    });
  }

  async revise(
    actor: CreatorActor,
    id: string,
    expectedVersion: number,
    input: Record<string, unknown>,
    signal?: AbortSignal
  ): Promise<CreatorJob> {
    await this.options.authorize(actor, 'create');
    return this.locked(actor, id, async (job, save) => {
      if (job.version !== expectedVersion) throw new CreatorError('creator_version_conflict');
      if (
        job.state === 'published' ||
        job.cancellation ||
        job.activeStep ||
        job.state === 'publishing'
      )
        throw new CreatorError('creator_already_committed');
      await this.available(job);
      const capability = this.options.registry.resolve(job.capability, job.pins[job.capability]!);
      job.input = capability.schema.parse(input);
      job.generation += 1;
      job.state = 'drafting';
      delete job.confirmation;
      for (const artifact of job.artifacts) {
        if (artifact.publication) continue;
        delete artifact.candidate;
        delete artifact.evidence;
        delete artifact.benchmark;
        delete artifact.testProgress;
      }
      await this.checkpoint(job, save);
      await this.draft(job, save, signal);
      return structuredClone(job);
    });
  }

  private async draft(
    job: CreatorJob,
    save: CreatorCheckpoint,
    signal?: AbortSignal
  ): Promise<void> {
    const order: string[] = [];
    const stack: string[] = [];
    const actor = actorOf(job);
    const context: CreatorCapabilityContext = {
      actor,
      ...(signal ? { signal } : {}),
      invoke: async (id, input) => {
        signal?.throwIfAborted();
        if (stack.includes(id) || stack.length >= 4)
          throw new CreatorError('creator_recursion_limit');
        const pin = job.pins[id];
        if (!pin) throw new CreatorError('creator_capability_unavailable');
        await this.options.registry.ensure(pin);
        const capability = this.options.registry.resolve(id, pin);
        if (!job.usedCapabilities.includes(id)) {
          job.usedCapabilities.push(id);
          await this.checkpoint(job, save);
        }
        stack.push(id);
        try {
          return await capability.create(context, capability.schema.parse(input));
        } finally {
          stack.pop();
        }
      },
      save: async (input) => {
        signal?.throwIfAborted();
        await this.options.authorize(actor, 'create');
        await this.available(job);
        if (order.length >= 16 || order.includes(input.key))
          throw new CreatorError('creator_artifact_limit');
        if (input.dependencies.some((key) => !order.includes(key)))
          throw new CreatorError('creator_dependency_order');
        const previous = job.artifacts.find((entry) => entry.key === input.key);
        if (previous && previous.draft.kind !== input.kind)
          throw new CreatorError('creator_artifact_kind_conflict');
        const domain = await this.domain(job, input.kind);
        const inputDigest = creatorDigest({
          kind: input.kind,
          content: input.content,
          dependencies: input.dependencies,
          examples: input.examples
        });
        if (previous?.publication) {
          if (
            !previous.candidate ||
            creatorDigest(previous.examples) !== creatorDigest(input.examples) ||
            creatorDigest(previous.dependencies) !== creatorDigest(input.dependencies)
          )
            throw new CreatorError(
              'creator_published_artifact_changed',
              '已发布内容已保留；修改技能请使用新的草稿标识。'
            );
          const closure = dependencies(job, previous);
          if (previous.inputDigest) {
            if (previous.inputDigest !== inputDigest)
              throw new CreatorError(
                'creator_published_artifact_changed',
                '已发布内容已保留；修改技能请使用新的草稿标识。'
              );
          } else {
            if (!domain.validateRetainedDraft)
              throw new CreatorError('creator_published_artifact_changed');
            await domain.validateRetainedDraft({
              actor,
              candidate: previous.candidate,
              content: input.content,
              dependencies: closure
            });
          }
          await domain.validate({ actor, candidate: previous.candidate, dependencies: closure });
          previous.inputDigest = inputDigest;
          order.push(input.key);
          return previous.draft;
        }
        const operationKey = `${job.id}:${job.generation}:draft:${input.key}`;
        const draftInput = {
          actor,
          ...(job.creation ? { creation: structuredClone(job.creation) } : {}),
          operationKey,
          content: input.content,
          dependencies: input.dependencies.map((key) =>
            job.artifacts.find((entry) => entry.key === key)!
          ),
          ...(previous ? { previous: previous.draft } : {})
        };
        const prepared = await domain.prepareDraft?.(draftInput);
        await this.checkpoint(job, save, {
          kind: 'draft',
          artifactKey: input.key,
          operationKey,
          draft: {
            kind: input.kind,
            content: structuredClone(input.content),
            dependencies: [...input.dependencies],
            examples: structuredClone(input.examples),
            ...(previous ? { previous: previous.draft } : {}),
            ...(prepared ? { prepared } : {})
          }
        });
        const draft = await domain.save({ ...draftInput, ...(prepared ? { prepared } : {}) });
        if (draft.kind !== input.kind) throw new CreatorError('creator_domain_kind_mismatch');
        const artifact: CreatorArtifact = {
          key: input.key,
          draft,
          dependencies: [...input.dependencies],
          examples: structuredClone(input.examples),
          content: structuredClone(input.content),
          dependencyDigest: creatorDigest(draftInput.dependencies.map((entry) => entry.draft)),
          inputDigest
        };
        if (previous) job.artifacts[job.artifacts.indexOf(previous)] = artifact;
        else job.artifacts.push(artifact);
        order.push(input.key);
        await this.checkpoint(job, save, null);
        return draft;
      }
    };
    try {
      await context.invoke(job.capability, job.input);
      // A removed dependency may already be independently used. Keep its receipt visible.
      job.artifacts = [
        ...job.artifacts.filter((entry) => entry.publication && !order.includes(entry.key)),
        ...order.map((key) => job.artifacts.find((entry) => entry.key === key)!)
      ];
      if (!job.artifacts.length) throw new CreatorError('creator_empty_result');
      job.state = 'draft';
      delete job.failure;
      await this.checkpoint(job, save);
    } catch (error) {
      job.state = 'failed';
      job.failure = error instanceof Error ? error.message : '创建失败';
      if (error instanceof CreatorError && error.code === 'creator_cancelled') delete job.failure;
      await this.checkpoint(job, save);
      if (job.cancellation) return;
      throw error;
    }
  }

  private async automaticDraft(
    job: CreatorJob,
    artifact: CreatorArtifact,
    domain: CreatorDomain,
    deps: CreatorArtifact[],
    content: Record<string, unknown>,
    operationId: string,
    save: CreatorCheckpoint
  ) {
    if (!domain.prepareAutomaticDraft || artifact.publication)
      throw new CreatorError('creator_automatic_revision_unavailable');
    const input = {
      actor: actorOf(job),
      ...(job.creation ? { creation: structuredClone(job.creation) } : {}),
      operationKey: `${operationId}:draft`,
      content,
      dependencies: deps,
      previous: artifact.draft
    };
    const prepared = await domain.prepareAutomaticDraft(input);
    const capability = this.options.registry.resolve(job.capability, job.pins[job.capability]!);
    const updatedInput = capability.withArtifactInstruction?.(
      job.input,
      artifact.key,
      String(content['instruction'])
    );
    if (!updatedInput) throw new CreatorError('creator_automatic_revision_unavailable');
    await this.checkpoint(job, save, {
      kind: 'draft',
      artifactKey: artifact.key,
      operationKey: input.operationKey,
      draft: {
        kind: artifact.draft.kind,
        content,
        dependencies: artifact.dependencies,
        examples: artifact.examples,
        previous: artifact.draft,
        ...(prepared ? { prepared } : {})
      }
    });
    const draft = await domain.save({ ...input, ...(prepared ? { prepared } : {}) });
    if (draft.entityId !== artifact.draft.entityId || draft.kind !== artifact.draft.kind)
      throw new CreatorError('creator_domain_kind_mismatch');
    artifact.draft = draft;
    artifact.content = structuredClone(content);
    artifact.inputDigest = creatorDigest({
      kind: draft.kind,
      content,
      dependencies: artifact.dependencies,
      examples: artifact.examples
    });
    artifact.dependencyDigest = creatorDigest(deps.map((entry) => entry.draft));
    job.input = updatedInput;
    job.generation++;
    delete job.confirmation;
    const invalidated = new Set([artifact.key]);
    for (const entry of job.artifacts) {
      if (entry.publication) continue;
      if (invalidated.has(entry.key) || entry.dependencies.some((key) => invalidated.has(key))) {
        invalidated.add(entry.key);
        delete entry.candidate;
        delete entry.evidence;
        delete entry.benchmark;
        delete entry.testProgress;
      }
    }
    await this.checkpoint(job, save, null);
  }

  private async testArtifact(
    job: CreatorJob,
    artifact: CreatorArtifact,
    domain: CreatorDomain,
    deps: CreatorArtifact[],
    save: CreatorCheckpoint,
    signal?: AbortSignal,
    automaticRepair = false
  ) {
    const actor = actorOf(job);
    const candidate = await domain.freeze({ actor, draft: artifact.draft, dependencies: deps });
    if (creatorDigest(candidate.draft) !== creatorDigest(artifact.draft))
      throw new CreatorError('creator_draft_changed');
    artifact.candidate = candidate;
    if (!artifact.content?.['benchmarkPlanId']) delete artifact.benchmark;
    delete artifact.evidence;
    delete artifact.testProgress;
    const startedAt = this.now().toISOString();
    const operationKey = `${job.id}:${job.generation}:test:${artifact.key}:${candidate.digest}`;
    await this.checkpoint(job, save, { kind: 'test', artifactKey: artifact.key, operationKey });
    const evidence = await this.cancellableTest(actor, job.id, signal, (testSignal) =>
      domain.test({
        actor,
        candidate,
        dependencies: deps,
        examples: artifact.examples,
        operationKey,
        signal: testSignal,
        onProgress: async (progress) => {
          testSignal.throwIfAborted();
          artifact.testProgress = { ...progress, startedAt, updatedAt: this.now().toISOString() };
          await this.checkpoint(job, save);
        },
        ...(automaticRepair
          ? {
              automaticRepair: true,
              authorizeRepair: async () => {
                await this.available(job);
                await this.options.optimization!.ensure(
                  artifact.draft.kind,
                  job.optimizationPins![artifact.draft.kind]!
                );
              }
            }
          : {})
      })
    );
    if (
      evidence.candidateDigest !== candidate.digest ||
      evidence.examplesDigest !== creatorDigest(artifact.examples) ||
      !evidence.executionId ||
      !evidence.results.length ||
      evidence.results.length !== artifact.examples.length
    )
      throw new CreatorError('creator_test_evidence_invalid');
    artifact.evidence = evidence;
    if (
      artifact.draft.kind === 'skill' &&
      typeof artifact.content?.['benchmarkPlanId'] === 'string'
    ) {
      const port = this.options.evaluation;
      if (!port) throw new CreatorError('creator_benchmark_unavailable');
      const plan = await port.service.plan(artifact.content['benchmarkPlanId']);
      if (artifact.benchmark?.plan.id !== plan.id) artifact.benchmark = { plan };
      if (artifact.benchmark?.development?.candidateDigest !== candidate.digest) {
        artifact.benchmark = { plan };
      }
      await this.checkpoint(job, save);
      if (!automaticRepair) {
        artifact.benchmark!.noSkill = await this.evaluateBenchmark(
          job,
          artifact,
          'development',
          save,
          signal,
          true
        );
        await this.checkpoint(job, save);
        artifact.benchmark!.development = await this.evaluateBenchmark(
          job,
          artifact,
          'development',
          save,
          signal
        );
      }
    }
    await this.checkpoint(job, save, null);
  }

  private benchmarkCandidate(artifact: CreatorArtifact, noSkill = false): EvaluationCandidate {
    const candidate = artifact.candidate!;
    if (noSkill) {
      const model = creatorDigest(candidate.snapshot['model'] ?? {});
      return {
        mode: 'no-skill',
        digest: creatorDigest({ model, mode: 'no-skill' }),
        snapshotDigest: model,
        instruction: ''
      };
    }
    return {
      digest: candidate.digest,
      snapshotDigest: creatorDigest(candidate.snapshot),
      instruction: String(candidate.snapshot['instruction'])
    };
  }
  private async evaluateBenchmark(
    job: CreatorJob,
    artifact: CreatorArtifact,
    purpose: 'development' | 'final',
    save: CreatorCheckpoint,
    signal?: AbortSignal,
    noSkill = false
  ) {
    const port = this.options.evaluation!;
    return this.cancellableTest(actorOf(job), job.id, signal, (bounded) =>
      port.service.evaluate({
        actor: actorOf(job),
        onProgress: async (progress) => {
          artifact.benchmark!.progress = progress;
          await this.checkpoint(job, save);
        },
        parentId: job.id,
        lineageId: artifact.draft.entityId,
        plan: artifact.benchmark!.plan,
        candidate: this.benchmarkCandidate(artifact, noSkill),
        purpose,
        signal: bounded,
        ...(purpose === 'final'
          ? {
              finalCandidates: [
                this.benchmarkCandidate(artifact, true).digest,
                artifact.candidate!.digest
              ]
            }
          : {}),
        authorize: async () => {
          await this.available(job);
          await this.options.authorize(actorOf(job), 'test');
        },
        call: port.call(actorOf(job), artifact.candidate!, bounded, newEntityId())
      })
    );
  }
  private verifyBenchmark(artifact: CreatorArtifact) {
    if (!artifact.content?.['benchmarkPlanId']) return;
    const port = this.options.evaluation;
    if (
      !port ||
      !artifact.benchmark?.development?.passed ||
      !artifact.benchmark.final?.passed ||
      !artifact.benchmark.noSkill ||
      !artifact.benchmark.noSkillFinal
    )
      throw new CreatorError('creator_benchmark_not_passed');
    for (const evidence of [artifact.benchmark.noSkill, artifact.benchmark.noSkillFinal])
      port.service.verifyEvidence(
        artifact.benchmark.plan,
        this.benchmarkCandidate(artifact, true),
        evidence
      );
    for (const evidence of [artifact.benchmark.development, artifact.benchmark.final])
      port.service.verifyEvidence(
        artifact.benchmark.plan,
        this.benchmarkCandidate(artifact),
        evidence
      );
  }
  private async repair(
    job: CreatorJob,
    artifact: CreatorArtifact,
    domain: CreatorDomain,
    deps: CreatorArtifact[],
    save: CreatorCheckpoint,
    signal?: AbortSignal
  ) {
    const port = this.options.optimization;
    const pin = job.optimizationPins?.[artifact.draft.kind];
    const repairs = (job.repairs ??= []);
    const capability = this.options.registry.resolve(job.capability, job.pins[job.capability]!);
    if (
      !port ||
      !pin ||
      !domain.prepareAutomaticDraft ||
      !capability.withArtifactInstruction ||
      artifact.publication ||
      !artifact.content ||
      typeof artifact.content['instruction'] !== 'string' ||
      !artifact.evidence ||
      repairs.length >= creatorRepairBudget.maxAttempts ||
      repairs.filter((entry) => entry.artifactKey === artifact.key).length >=
        creatorRepairBudget.maxAttemptsPerArtifact ||
      artifact.examples.length > (creatorRepairBudget.maxModelCalls - 1) / 2
    )
      return;
    const repair: NonNullable<CreatorJob['repairs']>[number] = {
      id: newEntityId(),
      artifactKey: artifact.key,
      pin,
      baseline: structuredClone(artifact.evidence),
      instructionBefore: artifact.content['instruction'],
      status: 'proposing'
    };
    repairs.push(repair);
    if (artifact.benchmark) {
      const now = this.now().toISOString();
      artifact.benchmark.progress = {
        phase: 'proposing',
        purpose: 'development',
        role: 'candidate',
        total: 0,
        completed: 0,
        startedAt: now,
        updatedAt: now
      };
    }
    // Reserve the entire bounded attempt durably before any optimizer/model IO.
    await this.checkpoint(job, save, {
      kind: 'optimize',
      artifactKey: artifact.key,
      operationKey: repair.id
    });
    let repairDeadline: AbortSignal | undefined;
    try {
      await this.cancellableTest(actorOf(job), job.id, signal, async (cancelSignal) => {
        repairDeadline = AbortSignal.timeout(creatorRepairBudget.maxWallTimeMs);
        const bounded = AbortSignal.any([cancelSignal, repairDeadline]);
        await port.ensure(artifact.draft.kind, pin);
        const proposal = await port.propose({
          actor: actorOf(job),
          artifact: structuredClone({
            ...artifact,
            ...(artifact.benchmark
              ? {
                  benchmark: {
                    plan: {
                      ...artifact.benchmark.plan,
                      tasks: artifact.benchmark.plan.tasks.filter(
                        (t) => t.purpose === 'development'
                      )
                    },
                    ...(artifact.benchmark.development
                      ? { development: artifact.benchmark.development }
                      : {})
                  }
                }
              : {})
          }),
          pin,
          operationId: repair.id,
          signal: bounded
        });
        bounded.throwIfAborted();
        await this.options.authorize(actorOf(job), 'test');
        await this.available(job);
        await port.ensure(artifact.draft.kind, pin);
        if (!proposal.instruction.trim() || proposal.instruction === repair.instructionBefore)
          throw new CreatorError('creator_optimization_no_change');
        repair.instructionAfter = proposal.instruction;
        repair.hypothesis = proposal.hypothesis;
        await this.automaticDraft(
          job,
          artifact,
          domain,
          deps,
          { ...artifact.content, instruction: proposal.instruction },
          repair.id,
          save
        );
        repair.status = 'testing';
        await this.checkpoint(job, save);
        await this.testArtifact(job, artifact, domain, deps, save, bounded, true);
        repair.evidence = structuredClone(artifact.evidence!);
        repair.status =
          artifact.evidence!.passed &&
          artifact.evidence!.results.every((entry) => entry.passed) &&
          (!artifact.benchmark || !!artifact.benchmark.development?.passed)
            ? 'passed'
            : 'failed';
      });
      // Sandbox preparation and benchmark execution use the separately frozen
      // benchmark budget, after the short proposal + requirements-test lane.
      if (artifact.benchmark && artifact.candidate && repair.instructionAfter) {
        artifact.benchmark.noSkill = await this.evaluateBenchmark(
          job,
          artifact,
          'development',
          save,
          signal,
          true
        );
        await this.checkpoint(job, save);
        artifact.benchmark.development = await this.evaluateBenchmark(
          job,
          artifact,
          'development',
          save,
          signal
        );
        repair.status =
          artifact.evidence?.passed &&
          artifact.evidence.results.every((r) => r.passed) &&
          artifact.benchmark.development.passed
            ? 'passed'
            : 'failed';
        await this.checkpoint(job, save);
      }
    } catch (error) {
      const phase = repair.status === 'testing' ? '验证修改效果' : '生成修改方案';
      repair.status = 'stopped';
      // This budget covers proposal AND retesting. A provider may surface the
      // caller's abort as its own timeout even when that call ran only briefly.
      repair.detail =
        repairDeadline?.aborted && !signal?.aborted && !job.cancellation
          ? `自动优化达到 ${creatorRepairBudget.maxWallTimeMs / 1000} 秒总时限，停止于${phase}阶段。此预算包含生成方案和全部复测，并非单次模型请求超时。已保留草稿和已有证据，尚未完成验证的修改不能视为通过。`
          : error instanceof Error
            ? error.message
            : 'creator_optimization_failed';
      // An uncertain domain write remains fenced for read-only receipt recovery.
      if (job.activeStep?.kind === 'draft') throw error;
    }
    await this.checkpoint(job, save, null);
  }

  async test(
    actor: CreatorActor,
    id: string,
    expectedVersion: number,
    signal?: AbortSignal,
    options?: { automaticRepair?: boolean }
  ): Promise<CreatorJob> {
    await this.options.authorize(actor, 'test');
    return this.locked(actor, id, async (job, save) => {
      if (job.version !== expectedVersion) throw new CreatorError('creator_version_conflict');
      if (job.activeStep?.kind === 'draft') throw new CreatorError('creator_pending_draft_receipt');
      const interrupted = job.repairs?.find(
        (entry) => entry.status === 'proposing' || entry.status === 'testing'
      );
      if (interrupted) {
        interrupted.status = 'stopped';
        interrupted.detail = 'creator_optimization_interrupted_no_replay';
        job.state = 'test_failed';
        job.failure = '自动优化曾中断，已停止；请检查保留的草稿后继续。';
        await this.checkpoint(job, save, null);
        return structuredClone(job);
      }
      if (!['draft', 'test_failed', 'test_interrupted', 'testing', 'tested'].includes(job.state))
        throw new CreatorError('creator_not_testable');
      await this.available(job);
      job.state = 'testing';
      delete job.confirmation;
      await this.checkpoint(job, save);
      try {
        for (const artifact of job.artifacts) {
          if (job.cancellation) throw new CreatorError('creator_cancelled');
          signal?.throwIfAborted();
          await this.options.authorize(actor, 'test');
          await this.available(job);
          const domain = await this.domain(job, artifact.draft.kind);
          const deps = dependencies(job, artifact);
          if (artifact.publication) {
            if (!artifact.candidate) throw new CreatorError('creator_candidate_changed');
            await domain.validate({ actor, candidate: artifact.candidate, dependencies: deps });
            continue;
          }
          if (
            artifact.content &&
            domain.prepareAutomaticDraft &&
            artifact.dependencyDigest &&
            artifact.dependencyDigest !== creatorDigest(deps.map((entry) => entry.draft))
          ) {
            await this.automaticDraft(
              job,
              artifact,
              domain,
              deps,
              artifact.content,
              newEntityId(),
              save
            );
          }
          await this.testArtifact(job, artifact, domain, deps, save, signal);
          if (
            !artifact.evidence!.passed ||
            (artifact.benchmark && !artifact.benchmark.development?.passed) ||
            artifact.evidence!.results.some((result) => !result.passed)
          ) {
            if (options?.automaticRepair !== false)
              await this.repair(job, artifact, domain, deps, save, signal);
            if (
              !artifact.evidence?.passed ||
              (artifact.benchmark && !artifact.benchmark.development?.passed) ||
              artifact.evidence.results.some((result) => !result.passed)
            ) {
              job.state = 'test_failed';
              job.failure = `测试未通过：${localizedAssetField(artifact.draft, 'name')}`;
              await this.checkpoint(job, save);
              return structuredClone(job);
            }
          }
        }
        for (const artifact of job.artifacts)
          if (artifact.benchmark && !artifact.publication) {
            artifact.benchmark.noSkillFinal = await this.evaluateBenchmark(
              job,
              artifact,
              'final',
              save,
              signal,
              true
            );
            await this.checkpoint(job, save);
            artifact.benchmark.final = await this.evaluateBenchmark(
              job,
              artifact,
              'final',
              save,
              signal
            );
            await this.checkpoint(job, save);
            this.verifyBenchmark(artifact);
          }
        job.state = 'tested';
        delete job.failure;
        await this.checkpoint(job, save);
        return structuredClone(job);
      } catch (error) {
        const deadlineExceeded = signal?.aborted && signal.reason?.name === 'TimeoutError';
        job.state = signal?.aborted && !deadlineExceeded ? 'test_interrupted' : 'test_failed';
        job.failure = deadlineExceeded
          ? '创建测试达到宿主执行时限，草稿与已有结果已保留；请检查未完成的样例后继续。'
          : signal?.aborted
            ? '测试已中断，草稿已保留；本次没有完整的测试结果。'
            : error instanceof Error
              ? error.message
              : '测试失败';
        if (error instanceof CreatorError && error.code === 'creator_cancelled') delete job.failure;
        await this.checkpoint(
          job,
          save,
          (job.activeStep as CreatorStep | undefined)?.kind === 'draft' ? undefined : null
        );
        if (job.cancellation) return structuredClone(job);
        throw error;
      }
    });
  }

  async prepare(
    actor: CreatorActor,
    id: string,
    expectedVersion: number,
    artifactKeys?: string[],
    source: 'model' | 'human' = 'human'
  ): Promise<CreatorJob> {
    await this.options.authorize(actor, 'publish');
    return this.locked(actor, id, async (job, save) => {
      const stale = job.version !== expectedVersion;
      // The UI and model may both prepare the exact same tested result.
      // Only the immediately preceding version can replay a live proposal;
      // mutations and a different selection still require the current version.
      if (stale && !(job.version === expectedVersion + 1 && job.state === 'awaiting_confirmation'))
        throw new CreatorError('creator_version_conflict');
      if (source === 'model' && job.reviewChoice?.generation === job.generation)
        throw new CreatorError(
          'creator_human_review_pending',
          '已保留当前结果，请根据用户的新要求继续修改，或由用户重新准备发布。'
        );
      if (!['tested', 'awaiting_confirmation'].includes(job.state))
        throw new CreatorError('creator_tests_required');
      await this.available(job);
      const requested =
        artifactKeys ??
        job.artifacts.filter((entry) => !entry.publication).map((entry) => entry.key);
      if (!requested.length || new Set(requested).size !== requested.length)
        throw new CreatorError('creator_publication_selection_invalid');
      const selected = new Set<string>();
      const checked = new Set<string>();
      const visit = (artifact: CreatorArtifact) => {
        if (checked.has(artifact.key)) return;
        checked.add(artifact.key);
        for (const dependency of dependencies(job, artifact)) visit(dependency);
        if (!artifact.publication) selected.add(artifact.key);
      };
      for (const key of requested) {
        const artifact = job.artifacts.find((entry) => entry.key === key);
        if (!artifact || artifact.publication)
          throw new CreatorError('creator_publication_selection_invalid');
        visit(artifact);
      }
      const keys = job.artifacts
        .filter((entry) => selected.has(entry.key))
        .map((entry) => entry.key);
      for (const artifact of job.artifacts.filter((entry) => checked.has(entry.key))) {
        this.verifyBenchmark(artifact);
        if (!artifact.candidate || !artifact.evidence?.passed)
          throw new CreatorError('creator_tests_required');
        await (
          await this.domain(job, artifact.draft.kind)
        ).validate({
          actor,
          candidate: artifact.candidate,
          dependencies: dependencies(job, artifact)
        });
      }
      const digest = creatorConfirmationDigest(job, keys);
      if (job.confirmation?.digest === digest && new Date(job.confirmation.expiresAt) > this.now())
        return structuredClone(job);
      if (stale) throw new CreatorError('creator_version_conflict');
      if (job.confirmation?.digest !== digest || new Date(job.confirmation.expiresAt) <= this.now())
        job.confirmation = {
          id: newEntityId(),
          artifactKeys: keys,
          digest,
          expiresAt: new Date(
            this.now().getTime() + (this.options.confirmationTtlMs ?? 24 * 3600_000)
          ).toISOString()
        };
      job.state = 'awaiting_confirmation';
      await this.checkpoint(job, save);
      return structuredClone(job);
    });
  }

  /** Host-only entry. Never exposed as a model-callable confirmation tool. */
  async decide(
    actor: CreatorActor,
    input: {
      jobId: string;
      confirmationId: string;
      digest: string;
      decision: 'publish' | 'keep_draft' | 'continue_refining';
      source: { kind: 'button' | 'human_input'; id: string; text?: string };
    }
  ): Promise<CreatorJob> {
    await this.options.authorize(actor, 'publish');
    return this.locked(actor, input.jobId, async (job, save) => {
      const previous = job.reviewChoice;
      if (
        !job.confirmation &&
        previous &&
        previous.generation === job.generation &&
        previous.confirmationId === input.confirmationId &&
        previous.digest === input.digest &&
        previous.decision === input.decision
      )
        return structuredClone(job);
      const confirmation = job.confirmation;
      if (
        !confirmation ||
        confirmation.id !== input.confirmationId ||
        confirmation.digest !== input.digest ||
        creatorConfirmationDigest(job) !== input.digest
      )
        throw new CreatorError('creator_confirmation_changed');
      if (!input.source.id.trim()) throw new CreatorError('creator_human_source_required');
      if (job.cancellation) throw new CreatorError('creator_cancelled');
      const selected = job.artifacts.filter(
        (entry) => !confirmation.artifactKeys || confirmation.artifactKeys.includes(entry.key)
      );
      if (input.decision !== 'publish') {
        if (confirmation.decision) throw new CreatorError('creator_already_committed');
        if (new Date(confirmation.expiresAt) <= this.now())
          throw new CreatorError('creator_confirmation_expired');
        job.reviewChoice = {
          decision: input.decision,
          generation: job.generation,
          confirmationId: confirmation.id,
          digest: confirmation.digest,
          actorUserId: actor.userId,
          source: input.source,
          at: this.now().toISOString()
        };
        job.state = 'tested';
        delete job.confirmation;
        await this.checkpoint(job, save);
        return structuredClone(job);
      }
      if (confirmation.decision && selected.every((entry) => entry.publication))
        return structuredClone(job);
      if (!['awaiting_confirmation', 'publishing', 'partial'].includes(job.state))
        throw new CreatorError('creator_not_publishable');
      if (!confirmation.decision && new Date(confirmation.expiresAt) <= this.now())
        throw new CreatorError('creator_confirmation_expired');
      await this.available(job);
      // Validate the reviewed set and its existing dependencies before the first mutation.
      const validateKeys = new Set(selected.map((entry) => entry.key));
      const includeDependencies = (artifact: CreatorArtifact) => {
        for (const dependency of dependencies(job, artifact)) {
          if (!validateKeys.has(dependency.key)) {
            validateKeys.add(dependency.key);
            includeDependencies(dependency);
          }
        }
      };
      for (const artifact of selected) includeDependencies(artifact);
      for (const artifact of job.artifacts.filter((entry) => validateKeys.has(entry.key))) {
        this.verifyBenchmark(artifact);
        if (!artifact.candidate || !artifact.evidence?.passed)
          throw new CreatorError('creator_tests_required');
        await (
          await this.domain(job, artifact.draft.kind)
        ).validate({
          actor,
          candidate: artifact.candidate,
          dependencies: dependencies(job, artifact)
        });
      }
      confirmation.decision ??= {
        actorUserId: actor.userId,
        source: input.source,
        at: this.now().toISOString()
      };
      job.state = 'publishing';
      await this.checkpoint(job, save);
      try {
        for (const artifact of selected) {
          if (artifact.publication) continue;
          await this.options.authorize(actor, 'publish');
          await this.available(job);
          const domain = await this.domain(job, artifact.draft.kind);
          const deps = dependencies(job, artifact);
          if (deps.some((entry) => !entry.publication))
            throw new CreatorError('creator_dependency_not_published');
          await domain.validate({ actor, candidate: artifact.candidate!, dependencies: deps });
          const operationKey = `${job.id}:${confirmation.id}:publish:${artifact.key}`;
          await this.checkpoint(job, save, {
            kind: 'publish',
            artifactKey: artifact.key,
            operationKey
          });
          const publication = await domain.publish({
            actor,
            candidate: artifact.candidate!,
            dependencies: deps,
            operationKey
          });
          if (
            publication.entityId !== artifact.draft.entityId ||
            publication.candidateDigest !== artifact.candidate!.digest ||
            publication.scope !== 'personal' ||
            !publication.revisionId
          )
            throw new CreatorError('creator_publication_receipt_invalid');
          artifact.publication = publication;
          await this.checkpoint(job, save, null);
        }
        job.state = job.artifacts.every((entry) => entry.publication) ? 'published' : 'tested';
        delete job.failure;
      } catch (error) {
        job.state = 'partial';
        job.failure = error instanceof Error ? error.message : '发布未完成';
        if (error instanceof CreatorError && error.code === 'creator_cancelled') delete job.failure;
      }
      await this.checkpoint(job, save);
      return structuredClone(job);
    });
  }

  async cancel(
    actor: CreatorActor,
    id: string,
    source: NonNullable<CreatorJob['cancellation']>['source'] = {
      kind: 'button',
      id: newEntityId()
    }
  ): Promise<CreatorJob> {
    await this.options.authorize(actor, 'create');
    if (!source.id.trim()) throw new CreatorError('creator_human_source_required');
    return this.options.store.requestCancellation(actor, id, {
      requestedAt: this.now().toISOString(),
      actorUserId: actor.userId,
      source
    });
  }
}
