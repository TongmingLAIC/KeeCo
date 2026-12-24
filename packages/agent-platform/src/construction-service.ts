import { newEntityId } from '@keeco/ids';
import { candidateWithSource } from './candidate-source.js';
import { createHash } from 'node:crypto';
import { adapterForKind, type SourceAdapter } from './construction-sources.js';
import {
  artifactBuildPlanDigest,
  artifactRevisionDigest,
  artifactSupplyChainPending,
  candidateEligible,
  constructionConversionDigest,
  digestJSON,
  isTerminalConstructionStatus,
  isValidDigest,
  marshalConstructionSource,
  newCandidateArtifactBinding,
  newConstructionInput,
  newConstructionInputId,
  newConstructionOutputId,
  newConstructionRun,
  newConstructionRunId,
  newConstructionStepId,
  newResolutionItem,
  newResolutionItemId,
  newSourceSnapshotId,
  pinArtifactRevision,
  resolutionCodes,
  sameSourceSnapshotBinding,
  sourceRequiresArtifactBuild,
  validateArtifactRevision,
  type ArtifactInspectionCheck,
  type ArtifactRevision,
  type ConstructionExecution,
  type ConstructionInput,
  type ConstructionOutput,
  type ConstructionRun,
  type ConstructionRunSummary,
  type ConstructionSource,
  type ConstructionStatus,
  type ConstructionStepEvidence,
  type ConstructionStepOutcome,
  type ResolutionItem,
  type SourceConversion
} from './construction.js';
import { authorityDigest, newCandidateId, type AgentCandidateRecord } from './lifecycle.js';
import { agentSpecSchema, canonicalizeSpec, type AgentSpec, type CanonicalSpec } from './spec.js';
import type { AgentPlatformStore } from './store.js';
import { AgentPlatformError, type AgentDraftRecord } from './types.js';

/**
 * Construction build plane service (P12c batch 6, b-1), ported from the
 * legacy Go `agent/service/construction.go` + `artifact_build.go`.
 *
 * Documented boundaries:
 * - BuildSandbox stays a port: without a producer, artifact builds release
 *   the run for bounded backoff retry (legacy ErrArtifactBuildUnavailable
 *   path) — no build success is ever fabricated;
 * - authoring snapshots from the legacy chain are folded into the P12b
 *   candidate record (the platform has no separate snapshot table);
 * - the execution coordinator is in-process: a run owns its retry timers,
 *   there is no pending-row scan (same ownership model as legacy).
 */

const MAX_CONSTRUCTION_RETRY_DELAY_MS = 300_000;

/** Legacy constructionRetryBackoff: 2^attempt seconds, capped at 300s. */
export function constructionRetryBackoff(attempt: number): number {
  const effective = attempt <= 0 ? 1 : attempt;
  if (effective >= 9) return MAX_CONSTRUCTION_RETRY_DELAY_MS;
  return Math.min((1 << effective) * 1000, MAX_CONSTRUCTION_RETRY_DELAY_MS);
}

export class ArtifactBuildUnavailableError extends Error {
  constructor(message = 'artifact build unavailable') {
    super(message);
    this.name = 'ArtifactBuildUnavailableError';
  }
}

export class ArtifactBuildRejectedError extends Error {
  constructor(message = 'artifact build rejected') {
    super(message);
    this.name = 'ArtifactBuildRejectedError';
  }
}

export interface ArtifactBuildCommand {
  readonly tenantId: string;
  readonly agentId: string;
  readonly runId: string;
  readonly requestDigest: string;
  readonly inputKind: 'git-commit';
  readonly sourceLocator: string;
  readonly sourceRevision: string;
  readonly subdirectory: string;
  readonly buildKind: 'dockerfile' | 'buildpacks';
  readonly descriptorPath: string;
  readonly buildPlanDigest: string;
  readonly agentSpecDigest: string;
}

export interface ArtifactBuildResult {
  readonly requestDigest: string;
  readonly sourceRevision: string;
  readonly buildPlanDigest: string;
  readonly artifactReference: string;
  readonly artifactDigest: string;
  readonly runtimeManifest: string;
  readonly manifestDigest: string;
  readonly evidence: {
    sbom: string;
    provenance: string;
    signature: string;
    vulnerability: string;
    license: string;
    conformance: string;
  };
  readonly inspectionChecks: readonly ArtifactInspectionCheck[];
  readonly policyRevision: string;
  readonly environmentFingerprint: string;
  readonly builderIdentity: string;
}

export interface BuildSandbox {
  build(command: ArtifactBuildCommand): Promise<ArtifactBuildResult>;
}

/** Legacy ConstructionExecutionCoordinator. */
export interface ConstructionCoordinator {
  dispatch(key: string, job: () => Promise<void>): void;
}

/** In-process coordinator: detached async execution, errors are logged. */
export class InProcessConstructionCoordinator implements ConstructionCoordinator {
  constructor(private readonly onError: (error: unknown) => void = () => {}) {}

  dispatch(_key: string, job: () => Promise<void>): void {
    queueMicrotask(() => {
      job().catch((error: unknown) => this.onError(error));
    });
  }
}

export interface ConstructionActor {
  readonly tenantId: string;
  readonly userId: string;
}

/** Frontend request shape: native carries an empty payload (spec comes from the draft). */
export type ConstructionSourceRequest =
  | Exclude<ConstructionSource, { kind: 'oci' }>
  | { readonly kind: 'native'; readonly version: string; readonly native: Record<string, never> };

export interface StartConstructionCommand {
  readonly agentId: string;
  readonly expectedDraftVersion: number;
  readonly idempotencyKey: string;
  readonly source: ConstructionSourceRequest;
}

const invalid = (
  code:
    'construction_invalid' | 'construction_source_invalid' | 'construction_candidate_ineligible',
  message: string
): never => {
  throw new AgentPlatformError(code, message);
};

const conflict = (
  code:
    | 'construction_idempotency_conflict'
    | 'construction_draft_version_conflict'
    | 'construction_execution_conflict'
    | 'source_snapshot_binding_conflict',
  message: string
): never => {
  throw new AgentPlatformError(code, message);
};

/** Legacy RequiredValidationSuites (platform-owned; adapters cannot weaken). */
export function requiredValidationSuites(spec: AgentSpec): string[] {
  const suites = ['workflow-static', 'dependency-resolution', 'policy'];
  if (spec.dependencyRequirements.some((dependency) => dependency.kind === 'artifact')) {
    suites.push('artifact-supply-chain');
  }
  // New spec model: the legacy Sandbox bool maps to deploymentTarget=sandbox.
  if (spec.executionRequirements.deploymentTarget === 'sandbox') {
    suites.push('sandbox-conformance');
  }
  suites.push(...spec.evaluationPolicy.requiredSuites);
  return [...new Set(suites)].sort();
}

export class ConstructionService {
  constructor(
    private readonly store: AgentPlatformStore,
    private readonly options: {
      coordinator?: ConstructionCoordinator;
      buildSandbox?: BuildSandbox;
      now?: () => Date;
      sleep?: (ms: number) => Promise<void>;
    } = {}
  ) {}

  private get now(): () => Date {
    return this.options.now ?? (() => new Date());
  }

  private get sleep(): (ms: number) => Promise<void> {
    return (
      this.options.sleep ?? ((ms: number) => new Promise<void>((done) => setTimeout(done, ms)))
    );
  }

  private adapterFor(source: ConstructionSource): SourceAdapter {
    const adapter = adapterForKind(source.kind);
    if (!adapter || adapter.kind !== source.kind || adapter.version !== source.version) {
      return invalid('construction_source_invalid', 'construction source adapter is unavailable');
    }
    return adapter;
  }

  async startConstruction(
    actor: ConstructionActor,
    command: StartConstructionCommand
  ): Promise<{ run: ConstructionRun; replayed: boolean }> {
    const agentId = command.agentId.trim();
    if (agentId === '' || command.expectedDraftVersion <= 0) {
      invalid('construction_invalid', 'construction agent and expected draft version are required');
    }
    const idempotencyKey = command.idempotencyKey.trim();
    if (idempotencyKey === '' || idempotencyKey.length > 256) {
      invalid('construction_invalid', 'idempotency key is required (≤256 chars)');
    }
    // Legacy normalizeConstructionSourceRequest: the native envelope is
    // validated without a spec (materialized from the draft below).
    let sourceRequest: ConstructionSource;
    if (command.source.kind === 'native') {
      if (command.source.version !== 'native/v1') {
        invalid('construction_source_invalid', 'native construction source envelope is invalid');
      }
      const draftForNative = await this.store.getDraft(actor.tenantId, agentId);
      if (!draftForNative) {
        throw new AgentPlatformError('agent_draft_not_found', 'draft not found');
      }
      sourceRequest = {
        kind: 'native',
        version: 'native/v1',
        native: { spec: draftForNative.spec }
      };
    } else {
      sourceRequest = command.source;
    }
    this.adapterFor(sourceRequest);
    const sourceRequestDigest =
      sourceRequest.kind === 'native'
        ? digestJSON({ kind: sourceRequest.kind, version: sourceRequest.version })
        : `sha256:${
            // digest of the exact validated wire bytes
            createConstructionSourceDigest(sourceRequest)
          }`;

    const fingerprint = digestJSON({
      agentId,
      expectedDraftVersion: command.expectedDraftVersion,
      sourceRequestDigest
    });
    const replay = await this.store.findConstructionRunByIdempotencyKey(
      actor.tenantId,
      idempotencyKey
    );
    if (replay) {
      if (replay.idempotencyFingerprint !== fingerprint) {
        conflict(
          'construction_idempotency_conflict',
          'idempotency key is already used for a different construction'
        );
      }
      return { run: replay, replayed: true };
    }

    const draft = await this.store.getDraft(actor.tenantId, agentId);
    if (!draft) throw new AgentPlatformError('agent_draft_not_found', 'draft not found');
    if (draft.version !== command.expectedDraftVersion) {
      conflict('construction_draft_version_conflict', 'construction draft version has changed');
    }

    const now = this.now();
    const base = newConstructionRun(
      newConstructionRunId(),
      actor.tenantId,
      agentId,
      actor.userId,
      now
    );
    const run: ConstructionRun = {
      ...base,
      idempotencyKey,
      idempotencyFingerprint: fingerprint
    };
    const input = newConstructionInput(
      newConstructionInputId(),
      run,
      draft.version,
      sourceRequest,
      actor.userId,
      now
    );
    await this.store.insertConstructionRun(run);
    await this.store.insertConstructionInput(input);

    const coordinator = this.options.coordinator;
    if (!coordinator) {
      throw new AgentPlatformError(
        'construction_unavailable',
        'construction execution coordinator is unavailable'
      );
    }
    coordinator.dispatch(`construction:${actor.tenantId}:${run.id}`, () =>
      this.executeConstruction(actor.tenantId, run.id)
    );
    const current = await this.store.getConstructionRun(actor.tenantId, run.id);
    return { run: current ?? run, replayed: false };
  }

  async getConstruction(
    tenantId: string,
    agentId: string,
    runId: string
  ): Promise<ConstructionRun> {
    const run = await this.store.getConstructionRun(tenantId, runId.trim());
    if (!run || run.agentId !== agentId.trim()) {
      throw new AgentPlatformError('construction_not_found', 'construction run not found');
    }
    return run;
  }

  async listConstructions(
    tenantId: string,
    agentId: string,
    sourceKind: string | undefined,
    limit: number
  ): Promise<ConstructionRunSummary[]> {
    if (agentId.trim() === '' || limit < 1 || limit > 100) {
      invalid('construction_invalid', 'construction list parameters are invalid');
    }
    const agent = await this.store.getAgent(tenantId, agentId.trim());
    if (!agent) throw new AgentPlatformError('agent_not_found', 'agent not found');
    if (sourceKind !== undefined && sourceKind !== '') {
      if (!['native', 'git', 'template'].includes(sourceKind)) {
        invalid('construction_source_invalid', 'construction source kind is invalid');
      }
    }
    return this.store.listConstructionRuns(tenantId, agentId.trim(), {
      ...(sourceKind !== undefined && sourceKind !== ''
        ? { sourceKind: sourceKind as ConstructionRunSummary['sourceKind'] }
        : {}),
      limit
    });
  }

  async listResolutionItems(
    tenantId: string,
    agentId: string,
    runId: string
  ): Promise<ResolutionItem[]> {
    const run = await this.getConstruction(tenantId, agentId, runId);
    const conversion = await this.store.getConstructionConversion(run.tenantId, run.id);
    return conversion ? [...conversion.resolutionItems] : [];
  }

  async getArtifactInspection(
    tenantId: string,
    agentId: string,
    runId: string
  ): Promise<ArtifactRevision | null> {
    const run = await this.getConstruction(tenantId, agentId, runId);
    return this.store.getArtifactRevisionForConstruction(run.tenantId, run.id);
  }

  async getConstructionSource(
    tenantId: string,
    agentId: string,
    runId: string
  ): Promise<ConstructionSource> {
    const run = await this.getConstruction(tenantId, agentId, runId);
    const input = await this.store.getConstructionInput(run.tenantId, run.id);
    if (!input)
      throw new AgentPlatformError('construction_not_found', 'construction input not found');
    return input.source;
  }

  // -------------------------------------------------------------------------
  // Execution pipeline (legacy processConstructionExecution)
  // -------------------------------------------------------------------------

  /** Legacy executeConstruction: owns the run through timer-based retries. */
  async executeConstruction(tenantId: string, runId: string): Promise<void> {
    for (;;) {
      const run = await this.store.beginConstructionRun(tenantId, runId, this.now());
      const input = await this.store.getConstructionInput(tenantId, runId);
      if (!input) {
        throw new AgentPlatformError('construction_not_found', 'construction input not found');
      }
      const execution: ConstructionExecution = { run, input, fenceToken: run.fenceToken };
      await this.processExecution(execution);
      const current = await this.store.getConstructionRun(tenantId, runId);
      if (!current) return;
      const delay = current.nextAttemptAt.getTime() - this.now().getTime();
      if (delay <= 0) return;
      await this.sleep(delay);
    }
  }

  private async processExecution(execution: ConstructionExecution): Promise<void> {
    let conversion: SourceConversion | null = null;
    let outputDigest = '';
    for (;;) {
      switch (execution.run.status as ConstructionStatus) {
        case 'accepted':
          await this.advanceStage(execution, 'fetching', 'completed', execution.input.sourceDigest);
          break;
        case 'fetching':
          await this.advanceStage(execution, 'parsing', 'completed', execution.input.sourceDigest);
          break;
        case 'parsing': {
          const converted = await this.convertGuarded(execution);
          if (!converted) return;
          conversion = converted.conversion;
          outputDigest = converted.outputDigest;
          await this.advanceStage(execution, 'converting', 'completed', outputDigest);
          break;
        }
        case 'converting': {
          if (!conversion) {
            const converted = await this.convertGuarded(execution);
            if (!converted) return;
            conversion = converted.conversion;
            outputDigest = converted.outputDigest;
          }
          await this.advanceStage(execution, 'resolving_dependencies', 'completed', outputDigest);
          break;
        }
        case 'resolving_dependencies': {
          if (!conversion) {
            const converted = await this.convertGuarded(execution);
            if (!converted) return;
            conversion = converted.conversion;
            outputDigest = converted.outputDigest;
          }
          if (conversion.resolutionItems.length !== 0 && !artifactSupplyChainPending(conversion)) {
            const result = await this.guarded(() =>
              this.completeResolution(execution, conversion as SourceConversion, outputDigest)
            );
            if (result.kind === 'error') {
              await this.handleCompletionError(execution, outputDigest, result.error);
            }
            return;
          }
          const outcome: ConstructionStepOutcome = artifactSupplyChainPending(conversion)
            ? 'completed'
            : 'not_required';
          const reasons = artifactSupplyChainPending(conversion)
            ? ['artifact_supply_chain_required']
            : ['artifact_not_required'];
          await this.advanceStage(execution, 'building_artifacts', outcome, outputDigest, reasons);
          break;
        }
        case 'building_artifacts':
        case 'validating': {
          if (!conversion) {
            const converted = await this.convertGuarded(execution);
            if (!converted) return;
            conversion = converted.conversion;
            outputDigest = converted.outputDigest;
          }
          if (artifactSupplyChainPending(conversion)) {
            const built = await this.buildGuarded(execution, conversion, outputDigest);
            if (!built) return;
            conversion = built;
            outputDigest = constructionConversionDigest(conversion);
          }
          if (execution.run.status === 'building_artifacts') {
            await this.advanceStage(execution, 'validating', 'completed', outputDigest);
            break;
          }
          const result = await this.guarded(() =>
            this.completeCandidate(execution, conversion as SourceConversion)
          );
          if (result.kind === 'draftDrift') return;
          if (result.kind === 'error') {
            await this.handleCompletionError(execution, outputDigest, result.error);
          }
          return;
        }
        default:
          throw new AgentPlatformError(
            'construction_execution_conflict',
            'construction status cannot be executed'
          );
      }
    }
  }

  /** Convert; on failure apply the legacy error policy. Null = handled. */
  private async convertGuarded(
    execution: ConstructionExecution
  ): Promise<{ conversion: SourceConversion; outputDigest: string } | null> {
    try {
      const adapter = this.adapterFor(execution.input.source);
      const conversion = adapter.convert(execution.input.source);
      if (
        conversion.report.adapterKind !== execution.input.source.kind ||
        conversion.report.adapterVersion !== execution.input.source.version
      ) {
        invalid('construction_source_invalid', 'source_schema_invalid: adapter identity mismatch');
      }
      return { conversion, outputDigest: constructionConversionDigest(conversion) };
    } catch (error) {
      // Legacy handleConstructionConversionError.
      if (
        error instanceof AgentPlatformError &&
        (error.code === 'construction_source_invalid' || error.code === 'construction_invalid')
      ) {
        const errorCode = error.message.includes('source_schema_invalid')
          ? 'source_schema_invalid'
          : 'construction_source_invalid';
        await this.completePermanent(execution, errorCode, execution.input.sourceDigest);
        return null;
      }
      await this.store.releaseConstructionForRetry({
        tenantId: execution.run.tenantId,
        runId: execution.run.id,
        fenceToken: execution.fenceToken,
        retryDelayMs: constructionRetryBackoff(execution.run.attemptCount),
        errorCode: 'construction_adapter_unavailable',
        now: this.now()
      });
      return null;
    }
  }

  /** Legacy handleArtifactBuildError + buildConstructionArtifact call. */
  private async buildGuarded(
    execution: ConstructionExecution,
    conversion: SourceConversion,
    outputDigest: string
  ): Promise<SourceConversion | null> {
    try {
      return await this.buildArtifact(execution, conversion);
    } catch (error) {
      if (error instanceof ArtifactBuildUnavailableError) {
        await this.store.releaseConstructionForRetry({
          tenantId: execution.run.tenantId,
          runId: execution.run.id,
          fenceToken: execution.fenceToken,
          retryDelayMs: constructionRetryBackoff(execution.run.attemptCount),
          errorCode: 'artifact_build_unavailable',
          now: this.now()
        });
        return null;
      }
      await this.completePermanent(execution, 'artifact_build_evidence_invalid', outputDigest);
      return null;
    }
  }

  private async buildArtifact(
    execution: ConstructionExecution,
    conversion: SourceConversion
  ): Promise<SourceConversion> {
    const existing = await this.store.getArtifactRevisionForConstruction(
      execution.run.tenantId,
      execution.run.id
    );
    if (existing) {
      if (artifactInspectionRejected(existing.inspectionChecks)) {
        throw new ArtifactBuildRejectedError();
      }
      return pinArtifactRevision(conversion, existing);
    }
    const sandbox = this.options.buildSandbox;
    if (!sandbox) throw new ArtifactBuildUnavailableError();
    const command = newArtifactBuildCommand(execution, conversion);
    const result = await sandbox.build(command);
    const now = this.now();
    const revisionBase = {
      id: newEntityId(),
      tenantId: execution.run.tenantId,
      agentId: execution.run.agentId,
      sourceKind: 'git' as const,
      sourceRevision: result.sourceRevision,
      sourceDigest: execution.input.sourceDigest,
      buildRequestDigest: result.requestDigest,
      buildPlanDigest: result.buildPlanDigest,
      artifactReference: result.artifactReference,
      artifactDigest: result.artifactDigest,
      runtimeManifest: result.runtimeManifest,
      manifestDigest: result.manifestDigest,
      evidence: result.evidence,
      inspectionChecks: result.inspectionChecks,
      policyRevision: result.policyRevision,
      environmentFingerprint: result.environmentFingerprint,
      builderIdentity: result.builderIdentity,
      createdBy: 'api-direct',
      createdAt: now
    };
    const revision: ArtifactRevision = {
      ...revisionBase,
      revisionDigest: artifactRevisionDigest(revisionBase)
    };
    try {
      validateArtifactRevision(revision);
    } catch {
      throw new ArtifactBuildRejectedError();
    }
    const locked = await this.store.getConstructionRun(execution.run.tenantId, execution.run.id);
    if (!locked || locked.fenceToken !== execution.fenceToken) {
      conflict('construction_execution_conflict', 'construction execution fence has changed');
    }
    const { revision: persisted } = await this.store.createOrGetArtifactRevision(revision);
    if (persisted.revisionDigest !== revision.revisionDigest) {
      conflict(
        'source_snapshot_binding_conflict',
        'artifact_revision_binding_conflict: artifact build digest is already bound to different evidence'
      );
    }
    await this.store.insertConstructionArtifactBinding({
      tenantId: execution.run.tenantId,
      runId: execution.run.id,
      agentId: execution.run.agentId,
      buildRequestDigest: result.requestDigest,
      artifactRevisionId: persisted.id,
      artifactRevisionDigest: persisted.revisionDigest,
      createdAt: now
    });
    if (artifactInspectionRejected(persisted.inspectionChecks)) {
      throw new ArtifactBuildRejectedError();
    }
    try {
      return pinArtifactRevision(conversion, persisted);
    } catch {
      throw new ArtifactBuildRejectedError();
    }
  }

  private async advanceStage(
    execution: ConstructionExecution,
    next: ConstructionStatus,
    outcome: ConstructionStepOutcome,
    outputDigest: string,
    reasonCodes: readonly string[] = []
  ): Promise<void> {
    const now = this.now();
    const step = this.stepEvidence(execution, next, outcome, outputDigest, reasonCodes, now);
    await this.store.appendConstructionStep(step);
    execution.run = await this.store.advanceConstructionRun({
      tenantId: execution.run.tenantId,
      runId: execution.run.id,
      fenceToken: execution.fenceToken,
      fromStatus: execution.run.status,
      toStatus: next,
      now
    });
  }

  private stepEvidence(
    execution: ConstructionExecution,
    stage: ConstructionStatus,
    outcome: ConstructionStepOutcome,
    outputDigest: string,
    reasonCodes: readonly string[],
    now: Date
  ): ConstructionStepEvidence {
    return {
      id: newConstructionStepId(),
      tenantId: execution.run.tenantId,
      runId: execution.run.id,
      stage,
      outcome,
      attempt: execution.run.attemptCount,
      fenceToken: execution.fenceToken,
      inputDigest: execution.input.sourceDigest,
      outputDigest,
      reasonCodes: [...reasonCodes],
      occurredAt: now
    };
  }

  /** Legacy completeConstructionResolution. */
  private async completeResolution(
    execution: ConstructionExecution,
    conversion: SourceConversion,
    outputDigest: string
  ): Promise<void> {
    const now = this.now();
    const locked = await this.lockedRun(execution);
    const snapshot = await this.sourceSnapshotFor(execution, conversion, now);
    const items = conversion.resolutionItems.map((seed) =>
      newResolutionItem(newResolutionItemId(), execution.run.tenantId, execution.run.id, seed, now)
    );
    const output = this.newOutput(execution, conversion, snapshot.id, 'needs_resolution', now);
    await this.store.persistConstructionConversion({ output, resolutionItems: items });
    await this.store.appendConstructionStep(
      this.stepEvidence(
        execution,
        'needs_resolution',
        'needs_resolution',
        outputDigest,
        resolutionCodes(items),
        now
      )
    );
    await this.store.completeConstructionRun({
      tenantId: locked.tenantId,
      runId: locked.id,
      fenceToken: execution.fenceToken,
      status: 'needs_resolution',
      sourceSnapshotId: snapshot.id,
      now
    });
  }

  /**
   * Legacy completeConstructionCandidate. Returns the candidate, a draftDrift
   * marker (run already blocked), or the raw error for the completion policy.
   */
  private async completeCandidate(
    execution: ConstructionExecution,
    conversion: SourceConversion
  ): Promise<{ candidate: AgentCandidateRecord } | { draftDrift: true }> {
    const now = this.now();
    const outputDigest = constructionConversionDigest(conversion);
    await this.lockedRun(execution);

    const existingBinding = await this.store.getCandidateSourceBindingByRun(
      execution.run.tenantId,
      execution.run.id
    );
    if (existingBinding) {
      const existing = await this.store.getCandidate(
        execution.run.tenantId,
        existingBinding.candidateId
      );
      if (existing) return { candidate: existing };
    }

    if (
      conversion.resolutionItems.length !== 0 ||
      conversion.report.adapterKind !== execution.input.source.kind ||
      conversion.report.adapterVersion !== execution.input.source.version ||
      !candidateEligible(conversion)
    ) {
      invalid(
        'construction_candidate_ineligible',
        'construction output is not eligible for a candidate'
      );
    }
    let canonical: CanonicalSpec;
    try {
      canonical = canonicalizeSpec(conversion.spec);
    } catch {
      return invalid(
        'construction_candidate_ineligible',
        'construction canonical output is inconsistent'
      );
    }
    if (canonical.digest !== conversion.canonicalDigest) {
      invalid('construction_candidate_ineligible', 'construction canonical output is inconsistent');
    }
    const normalizedSpec = agentSpecSchema.parse(JSON.parse(canonical.json));

    const draft = await this.store.getDraft(execution.run.tenantId, execution.run.agentId);
    if (!draft) throw new AgentPlatformError('agent_draft_not_found', 'draft not found');
    if (draft.version !== execution.input.baseDraftVersion) {
      await this.blockDraftConflict(execution, outputDigest, now);
      return { draftDrift: true };
    }
    const updatedDraft: AgentDraftRecord = {
      ...draft,
      spec: normalizedSpec,
      digest: canonical.digest,
      version: draft.version + 1,
      updatedBy: execution.input.createdBy,
      updatedAt: now
    };
    try {
      await this.store.saveDraft(updatedDraft, execution.input.baseDraftVersion, {
        runId: execution.run.id,
        fenceToken: execution.fenceToken
      });
    } catch (error) {
      if (error instanceof AgentPlatformError && error.code === 'agent_version_conflict') {
        await this.blockDraftConflict(execution, outputDigest, now);
        return { draftDrift: true };
      }
      throw error;
    }

    const snapshot = await this.sourceSnapshotFor(execution, conversion, now);
    const output = this.newOutput(execution, conversion, snapshot.id, 'converted', now);
    await this.store.persistConstructionConversion({ output, resolutionItems: [] });

    const agent = await this.store.getAgent(execution.run.tenantId, execution.run.agentId);
    if (!agent) throw new AgentPlatformError('agent_not_found', 'agent not found');
    const bindings = await this.resolveWorkflowBindings(
      execution.run.tenantId,
      agent.boundWorkflowId,
      normalizedSpec
    );
    const capturedDraft = await this.store.getDraft(execution.run.tenantId, execution.run.agentId);
    if (
      !capturedDraft ||
      capturedDraft.version !== updatedDraft.version ||
      capturedDraft.digest !== canonical.digest
    ) {
      await this.blockDraftConflict(execution, outputDigest, now);
      return { draftDrift: true };
    }
    const proposed = candidateWithSource(
      {
        id: newCandidateId(),
        tenantId: execution.run.tenantId,
        agentId: execution.run.agentId,
        canonicalSpec: normalizedSpec,
        behaviorDigest: canonical.digest,
        candidateDigest: authorityDigest(canonical.digest, bindings),
        compilerVersion: canonical.compilerVersion,
        requiredSuites: requiredValidationSuites(normalizedSpec),
        createdBy: execution.input.createdBy,
        createdAt: now
      },
      capturedDraft,
      [...bindings]
    );
    let candidate = await this.store.findCandidateByDigest(
      execution.run.tenantId,
      execution.run.agentId,
      proposed.candidateDigest
    );
    if (!candidate) {
      candidate = proposed;
      await this.store.insertCandidate(candidate, capturedDraft.version);
    }
    await this.store.insertCandidateSourceBinding({
      tenantId: execution.run.tenantId,
      runId: execution.run.id,
      agentId: execution.run.agentId,
      candidateId: candidate.id,
      sourceSnapshotId: snapshot.id,
      createdAt: now
    });
    if (sourceRequiresArtifactBuild(execution.input.source)) {
      const revision = await this.store.getArtifactRevisionForConstruction(
        execution.run.tenantId,
        execution.run.id
      );
      if (!revision) {
        throw new AgentPlatformError(
          'construction_unavailable',
          'artifact revision is missing for a built source'
        );
      }
      await this.store.insertCandidateArtifactBinding(
        newCandidateArtifactBinding(candidate, revision, now)
      );
    }

    await this.store.appendConstructionStep(
      this.stepEvidence(execution, 'candidate_ready', 'completed', outputDigest, [], now)
    );
    execution.run = await this.store.advanceConstructionRun({
      tenantId: execution.run.tenantId,
      runId: execution.run.id,
      fenceToken: execution.fenceToken,
      fromStatus: 'validating',
      toStatus: 'candidate_ready',
      candidateId: candidate.id,
      now
    });
    await this.store.appendConstructionStep(
      this.stepEvidence(execution, 'succeeded', 'completed', outputDigest, [], now)
    );
    await this.store.completeConstructionRun({
      tenantId: execution.run.tenantId,
      runId: execution.run.id,
      fenceToken: execution.fenceToken,
      status: 'succeeded',
      candidateId: candidate.id,
      sourceSnapshotId: snapshot.id,
      now
    });
    return { candidate };
  }

  /** Legacy blockConstructionDraftConflict. */
  private async blockDraftConflict(
    execution: ConstructionExecution,
    outputDigest: string,
    now: Date
  ): Promise<void> {
    await this.store.appendConstructionStep(
      this.stepEvidence(
        execution,
        'blocked',
        'blocked',
        outputDigest,
        ['construction_draft_version_conflict'],
        now
      )
    );
    await this.store.completeConstructionRun({
      tenantId: execution.run.tenantId,
      runId: execution.run.id,
      fenceToken: execution.fenceToken,
      status: 'blocked',
      errorCode: 'construction_draft_version_conflict',
      now
    });
  }

  /** Legacy completeConstructionPermanent. */
  private async completePermanent(
    execution: ConstructionExecution,
    errorCode: string,
    outputDigest: string
  ): Promise<void> {
    const now = this.now();
    await this.store.appendConstructionStep(
      this.stepEvidence(
        execution,
        'failed_permanent',
        'failed_permanent',
        outputDigest,
        [errorCode],
        now
      )
    );
    await this.store.completeConstructionRun({
      tenantId: execution.run.tenantId,
      runId: execution.run.id,
      fenceToken: execution.fenceToken,
      status: 'failed_permanent',
      errorCode,
      now
    });
  }

  /** Legacy handleConstructionResolutionCompletionError. */
  private async handleCompletionError(
    execution: ConstructionExecution,
    outputDigest: string,
    error: unknown
  ): Promise<void> {
    if (error === null) return;
    if (error instanceof AgentPlatformError) {
      if (
        error.code === 'construction_invalid' ||
        error.code === 'construction_source_invalid' ||
        error.code === 'agent_source_evidence_invalid' ||
        error.code === 'construction_candidate_ineligible'
      ) {
        await this.completePermanent(execution, 'construction_output_invalid', outputDigest);
        return;
      }
      if (
        error.code === 'construction_execution_conflict' ||
        error.code === 'source_snapshot_binding_conflict' ||
        error.code === 'agent_version_conflict'
      ) {
        throw error;
      }
    }
    await this.store.releaseConstructionForRetry({
      tenantId: execution.run.tenantId,
      runId: execution.run.id,
      fenceToken: execution.fenceToken,
      retryDelayMs: constructionRetryBackoff(execution.run.attemptCount),
      errorCode: 'construction_persistence_unavailable',
      now: this.now()
    });
  }

  private async lockedRun(execution: ConstructionExecution): Promise<ConstructionRun> {
    const locked = await this.store.getConstructionRun(execution.run.tenantId, execution.run.id);
    if (!locked)
      throw new AgentPlatformError('construction_not_found', 'construction run not found');
    if (locked.fenceToken !== execution.fenceToken) {
      conflict('construction_execution_conflict', 'construction execution fence has changed');
    }
    return locked;
  }

  private async sourceSnapshotFor(
    execution: ConstructionExecution,
    conversion: SourceConversion,
    now: Date
  ) {
    const requested = {
      id: newSourceSnapshotId(),
      tenantId: execution.run.tenantId,
      agentId: execution.run.agentId,
      sourceKind: execution.input.source.kind,
      sourceVersion: execution.input.source.version,
      provenanceDigest: conversion.provenance.provenanceDigest,
      contentDigest: conversion.provenance.contentDigest,
      diagnosticCodes: conversion.provenance.diagnosticCodes,
      retrievedAt: now,
      createdBy: execution.input.createdBy,
      createdAt: now
    };
    const { snapshot } = await this.store.createOrGetSourceSnapshot(requested);
    if (!sameSourceSnapshotBinding(snapshot, requested, true)) {
      conflict(
        'source_snapshot_binding_conflict',
        'source snapshot digest is already bound to different provenance'
      );
    }
    return snapshot;
  }

  private newOutput(
    execution: ConstructionExecution,
    conversion: SourceConversion,
    sourceSnapshotId: string,
    outcome: 'converted' | 'needs_resolution',
    now: Date
  ): ConstructionOutput {
    return {
      id: newConstructionOutputId(),
      tenantId: execution.run.tenantId,
      runId: execution.run.id,
      agentId: execution.run.agentId,
      sourceSnapshotId,
      adapterKind: execution.input.source.kind,
      adapterVersion: execution.input.source.version,
      draftSpec: conversion.spec,
      canonicalDigest: conversion.canonicalDigest === '' ? null : conversion.canonicalDigest,
      report: conversion.report,
      reportDigest: conversion.report.digest,
      outcome,
      createdBy: execution.input.createdBy,
      createdAt: now
    };
  }

  /** Legacy resolveAgentWorkflowRevisionBindings (bound workflow + pins). */
  private async resolveWorkflowBindings(
    tenantId: string,
    boundWorkflowId: string | null,
    spec: AgentSpec
  ): Promise<
    readonly {
      workflowId: string;
      workflowReleaseId: string;
      workflowRevisionId: string;
      workflowRevisionDigest: string;
    }[]
  > {
    const workflowDependencies = spec.dependencyRequirements.filter(
      (dependency) => dependency.kind === 'workflow'
    );
    const boundId = (boundWorkflowId ?? '').trim();
    if (boundId === '' && workflowDependencies.length === 0) return [];

    const bindings = new Map<
      string,
      {
        workflowId: string;
        workflowReleaseId: string;
        workflowRevisionId: string;
        workflowRevisionDigest: string;
      }
    >();
    const resolveLatest = async (
      workflowId: string,
      expectedRevisionId: string,
      expectedRevisionDigest: string
    ) => {
      const releases = (await this.store.listWorkflowReleases(tenantId, workflowId)).filter(
        (release) => release.channel === 'stable'
      );
      let release = null;
      for (const candidateRelease of releases) {
        const revocation = await this.store.getWorkflowReleaseRevocationForRelease(
          tenantId,
          candidateRelease.id
        );
        if (!revocation) {
          release = candidateRelease;
          break;
        }
      }
      if (!release) {
        throw new AgentPlatformError(
          'construction_unavailable',
          'workflow_production_binding_unavailable: no active Workflow release for the binding'
        );
      }
      const revision = await this.store.getWorkflowRevision(tenantId, release.revisionId);
      if (
        !revision ||
        revision.workflowId !== workflowId ||
        release.revisionDigest !== revision.revisionDigest ||
        (expectedRevisionId !== '' && revision.id !== expectedRevisionId) ||
        (expectedRevisionDigest !== '' && revision.revisionDigest !== expectedRevisionDigest) ||
        !isValidDigest(revision.revisionDigest)
      ) {
        return conflict(
          'source_snapshot_binding_conflict',
          'workflow_production_binding_mismatch: bound Workflow release does not match its immutable revision'
        );
      }
      return {
        workflowId,
        workflowReleaseId: release.id,
        workflowRevisionId: revision.id,
        workflowRevisionDigest: revision.revisionDigest
      };
    };

    if (boundId !== '') {
      const binding = await resolveLatest(boundId, '', '');
      bindings.set(binding.workflowId, binding);
    }
    for (const dependency of workflowDependencies) {
      const revisionId = dependency.id.trim();
      const revisionDigest = dependency.revisionDigest.trim();
      const revision = await this.store.getWorkflowRevision(tenantId, revisionId);
      if (
        !revision ||
        revision.id !== revisionId ||
        revision.revisionDigest !== revisionDigest ||
        revision.workflowId.trim() === '' ||
        !isValidDigest(revision.revisionDigest)
      ) {
        return conflict(
          'source_snapshot_binding_conflict',
          'workflow_dependency_revision_mismatch: Workflow dependency does not match its immutable revision'
        );
      }
      const binding = await resolveLatest(
        revision.workflowId,
        revision.id,
        revision.revisionDigest
      );
      const existing = bindings.get(binding.workflowId);
      if (existing) {
        if (
          existing.workflowReleaseId !== binding.workflowReleaseId ||
          existing.workflowRevisionId !== binding.workflowRevisionId ||
          existing.workflowRevisionDigest !== binding.workflowRevisionDigest
        ) {
          conflict(
            'source_snapshot_binding_conflict',
            'workflow_production_binding_conflict: Workflow dependencies resolve to conflicting immutable releases'
          );
        }
        continue;
      }
      bindings.set(binding.workflowId, binding);
    }
    return [...bindings.values()].sort((a, b) => (a.workflowId < b.workflowId ? -1 : 1));
  }

  private async guarded<T>(
    action: () => Promise<T>
  ): Promise<
    { kind: 'ok'; value: T } | { kind: 'draftDrift' } | { kind: 'error'; error: unknown }
  > {
    try {
      const value = await action();
      if (
        typeof value === 'object' &&
        value !== null &&
        'draftDrift' in value &&
        (value as { draftDrift: unknown }).draftDrift === true
      ) {
        return { kind: 'draftDrift' };
      }
      return { kind: 'ok', value };
    } catch (error) {
      return { kind: 'error', error };
    }
  }
}

/** Digest of the exact validated source wire (legacy constructionSourceRequestDigest). */
function createConstructionSourceDigest(source: ConstructionSource): string {
  return createHashHex(marshalConstructionSource(source));
}

function createHashHex(body: string): string {
  // Local helper to avoid exporting a raw sha256 from the domain module.
  return digestJSONRaw(body);
}

function digestJSONRaw(body: string): string {
  return createHash('sha256').update(body, 'utf8').digest('hex');
}

// ---------------------------------------------------------------------------
// Artifact build helpers (legacy artifact_build.go)
// ---------------------------------------------------------------------------

function artifactInspectionRejected(checks: readonly ArtifactInspectionCheck[]): boolean {
  return checks.some((check) => check.result === 'failed' && check.outcome !== 'policy_failed');
}

/** Legacy newArtifactBuildCommand + artifactBuildRequestDigest (v3 schema). */
export function newArtifactBuildCommand(
  execution: ConstructionExecution,
  conversion: SourceConversion
): ArtifactBuildCommand {
  const agentSpecDigest = digestJSON(conversion.spec);
  const base = {
    tenantId: execution.run.tenantId,
    agentId: execution.run.agentId,
    runId: execution.run.id,
    sourceRevision: conversion.provenance.sourceRevision,
    agentSpecDigest
  };
  const source = execution.input.source;
  let command: ArtifactBuildCommand;
  if (source.kind === 'git') {
    if (source.git.buildPlan === undefined) throw new ArtifactBuildRejectedError();
    command = {
      ...base,
      requestDigest: '',
      inputKind: 'git-commit',
      sourceLocator: source.git.repositoryUrl,
      subdirectory: source.git.subdirectory,
      buildKind: source.git.buildPlan.kind,
      descriptorPath: source.git.buildPlan.descriptorPath,
      buildPlanDigest: artifactBuildPlanDigest(source.git.buildPlan)
    };
  } else {
    throw new ArtifactBuildRejectedError();
  }
  const schema = 'sandbox-build-request.tlaic.io/v3';
  const wire: Record<string, string> = {
    schemaVersion: schema,
    tenantId: command.tenantId,
    agentId: command.agentId,
    runId: command.runId,
    inputKind: command.inputKind,
    sourceLocator: command.sourceLocator,
    sourceRevision: command.sourceRevision,
    planKind: command.buildKind,
    planDigest: command.buildPlanDigest,
    agentSpecDigest: command.agentSpecDigest
  };
  if (command.subdirectory !== '') wire['subdirectory'] = command.subdirectory;
  if (command.descriptorPath !== '') wire['descriptorPath'] = command.descriptorPath;
  const requestDigest = `sha256:${digestJSONRaw(`${schema}\n${JSON.stringify(wire)}`)}`;
  return { ...command, requestDigest };
}

/** Terminal statuses never re-dispatch. */
export function constructionRunNeedsExecution(run: ConstructionRun): boolean {
  return !isTerminalConstructionStatus(run.status);
}

/** Re-export for REST layers assembling the legacy response shape. */
export type { ConstructionInput };
