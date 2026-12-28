import { newEntityId } from '@keeco/ids';
import {
  canonicalSkillManifest,
  instructionAsset,
  sha256Digest,
  type SkillManifest
} from '../manifest.js';
import type { SkillService } from '../service.js';
import { SkillError } from '../types.js';
import type { AkoStore } from './store.js';
import {
  AkoError,
  digest,
  suiteInputSchema,
  type AkoActor,
  type AkoCandidate,
  type AkoCase,
  type AkoCheck,
  type AkoExecutor,
  type AkoInstructionAssetWriter,
  type AkoPartitionScore,
  type AkoProposer,
  type AkoReport,
  type AkoSuite,
  type AkoSuiteInput,
  type AkoTrial,
  type SkillUpgradeRequest
} from './types.js';

const MAX_INSTRUCTION_BYTES = 64 * 1024;
const MAX_MODEL_OUTPUT_BYTES = 64 * 1024;
const TRIAL_DEADLINE_MS = 60_000;

function requireActor(actor: AkoActor): void {
  if (!actor.tenantId?.trim() || !actor.userId?.trim())
    throw new AkoError('ako_actor_invalid', '需要已认证的企业和用户身份。');
}

function validInstruction(value: string): string {
  if (typeof value !== 'string') throw new AkoError('ako_candidate_invalid', '需要提供指令内容。');
  const content = value.trim();
  const bytes = new TextEncoder().encode(content);
  if (
    content === '' ||
    bytes.byteLength > MAX_INSTRUCTION_BYTES ||
    content.includes('\0') ||
    /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(content)
  )
    throw new AkoError('ako_candidate_invalid', '指令内容无效或超过 64 KiB。');
  return content;
}

export function checkOutput(output: string, check: AkoCheck): boolean {
  switch (check.kind) {
    case 'exact':
      return output.trim() === check.value.trim();
    case 'includes':
      return output.includes(check.value);
    case 'excludes':
      return !output.includes(check.value);
    case 'json_valid':
      try {
        JSON.parse(output);
        return true;
      } catch {
        return false;
      }
    case 'json_field_equals':
      try {
        let current: unknown = JSON.parse(output);
        for (const part of check.path.split('.')) {
          if (current === null || typeof current !== 'object' || !Object.hasOwn(current, part))
            return false;
          current = (current as Record<string, unknown>)[part];
        }
        return current === check.value;
      } catch {
        return false;
      }
    case 'number_range': {
      const value = Number(output.trim());
      return (
        output.trim() !== '' && Number.isFinite(value) && value >= check.min && value <= check.max
      );
    }
  }
}

function score(
  cases: readonly AkoCase[],
  trials: readonly AkoTrial[],
  variant: AkoTrial['variant']
): number {
  let earned = 0;
  let possible = 0;
  for (const item of cases) {
    const matching = trials.filter(
      (trial) => trial.caseId === item.id && trial.variant === variant
    );
    for (const trial of matching) {
      possible += item.weight;
      if (trial.passed) earned += item.weight;
    }
  }
  return possible === 0 ? 0 : earned / possible;
}

function partitionScore(cases: readonly AkoCase[], trials: readonly AkoTrial[]): AkoPartitionScore {
  return {
    baseline: score(cases, trials, 'baseline'),
    candidate: score(cases, trials, 'candidate')
  };
}

function assess(
  suite: AkoSuite,
  trials: readonly AkoTrial[]
): {
  train: AkoPartitionScore;
  holdout: AkoPartitionScore;
  complete: boolean;
  reasonCodes: string[];
  modelFingerprint: string | null;
} {
  const train = partitionScore(
    suite.cases.filter((item) => item.partition === 'train'),
    trials
  );
  const holdout = partitionScore(
    suite.cases.filter((item) => item.partition === 'holdout'),
    trials
  );
  const expected = new Set<string>();
  for (const item of suite.cases)
    for (let repeat = 0; repeat < suite.repeats; repeat += 1)
      for (const variant of ['baseline', 'candidate'])
        expected.add(`${item.id}:${repeat}:${variant}`);
  const seen = new Set<string>();
  const exactTrials =
    trials.length === expected.size &&
    trials.every((trial) => {
      const key = `${trial.caseId}:${trial.repeat}:${trial.variant}`;
      const item = suite.cases.find((entry) => entry.id === trial.caseId);
      if (!expected.has(key) || seen.has(key) || item?.partition !== trial.partition) return false;
      seen.add(key);
      return true;
    });
  const fingerprints = [...new Set(trials.map((trial) => trial.modelFingerprint))];
  const modelStable = fingerprints.length === 1 && fingerprints[0] !== null;
  const complete = exactTrials && trials.every((trial) => trial.errorCode === null);
  const criticalFailure = suite.cases.some(
    (item) =>
      item.critical &&
      trials.some(
        (trial) => trial.caseId === item.id && trial.variant === 'candidate' && !trial.passed
      )
  );
  const reasonCodes = [
    ...(!complete ? ['incomplete'] : []),
    ...(!modelStable ? ['model_drift'] : []),
    ...(criticalFailure ? ['critical_regression'] : []),
    ...(train.candidate - train.baseline + 1e-12 < suite.minGain
      ? ['insufficient_train_gain']
      : []),
    ...(holdout.candidate + 1e-12 < holdout.baseline ? ['holdout_regression'] : []),
    ...(suite.maxCandidateTokens !== null &&
    trials.some((trial) => trial.variant === 'candidate' && trial.totalTokens === null)
      ? ['usage_missing']
      : []),
    ...(suite.maxCandidateTokens !== null &&
    trials
      .filter((trial) => trial.variant === 'candidate')
      .reduce((sum, trial) => sum + (trial.totalTokens ?? 0), 0) > suite.maxCandidateTokens
      ? ['token_budget_exceeded']
      : []),
    ...(suite.maxCandidateLatencyMs !== null &&
    trials
      .filter((trial) => trial.variant === 'candidate')
      .reduce((sum, trial) => sum + trial.latencyMs, 0) > suite.maxCandidateLatencyMs
      ? ['latency_budget_exceeded']
      : [])
  ];
  return { train, holdout, complete, reasonCodes, modelFingerprint: fingerprints[0] ?? null };
}

export interface AkoServiceOptions {
  store: AkoStore;
  skills: SkillService;
  executor: AkoExecutor;
  proposer?: AkoProposer;
  assetWriter?: AkoInstructionAssetWriter;
  authorizeUpgradeDecision?: (actor: AkoActor, sessionId: string) => Promise<boolean>;
  now?: () => Date;
}

/** Persistent evidence and candidate decisions; Cordis only owns its lifetime. */
export class AkoService {
  private readonly now: () => Date;

  constructor(private readonly options: AkoServiceOptions) {
    this.now = options.now ?? (() => new Date());
  }

  async createSuite(actor: AkoActor, input: AkoSuiteInput): Promise<AkoSuite> {
    requireActor(actor);
    const parsed = suiteInputSchema.safeParse(input);
    if (!parsed.success) throw new AkoError('ako_suite_invalid', '评测套件无效。');
    const body = parsed.data;
    if (body.skillId) {
      const skill = await this.options.skills.getSkill(actor.tenantId, { id: body.skillId });
      if (skill.status !== 'active')
        throw new AkoError('ako_suite_invalid', '评测套件技能必须处于启用状态。');
    }
    if (
      new Set(body.cases.map((item) => item.id)).size !== body.cases.length ||
      !body.cases.some((item) => item.partition === 'train') ||
      !body.cases.some((item) => item.partition === 'holdout') ||
      body.cases.length * body.repeats * 2 > 48
    )
      throw new AkoError(
        'ako_suite_invalid',
        '评测套件需要唯一的用例标识、训练集与保留集，且模型调用不超过 48 次。'
      );
    const suite: AkoSuite = {
      id: newEntityId(),
      tenantId: actor.tenantId,
      ...(body.skillId ? { skillId: body.skillId } : {}),
      name: body.name,
      cases: body.cases,
      repeats: body.repeats,
      minGain: body.minGain,
      maxCandidateTokens: body.maxCandidateTokens,
      maxCandidateLatencyMs: body.maxCandidateLatencyMs,
      digest: digest(['keeco.ako-suite/v1', body]),
      createdBy: actor.userId,
      createdAt: this.now().toISOString()
    };
    await this.options.store.saveSuite(suite);
    return suite;
  }

  async getSuite(actor: AkoActor, id: string): Promise<AkoSuite> {
    requireActor(actor);
    const suite = await this.options.store.getSuite(actor.tenantId, id);
    if (!suite) throw new AkoError('ako_suite_not_found', '未找到评测套件。');
    const { skillId, name, cases, repeats, minGain, maxCandidateTokens, maxCandidateLatencyMs } =
      suite;
    if (
      digest([
        'keeco.ako-suite/v1',
        {
          ...(skillId ? { skillId } : {}),
          name,
          cases,
          repeats,
          minGain,
          maxCandidateTokens,
          maxCandidateLatencyMs
        }
      ]) !== suite.digest
    )
      throw new AkoError('ako_integrity_error', '评测套件摘要已变化。');
    return suite;
  }

  async createCandidate(
    actor: AkoActor,
    input: {
      skillId: string;
      baseRevisionId: string;
      instruction: string;
      parentCandidateId?: string | null;
    }
  ): Promise<AkoCandidate> {
    requireActor(actor);
    const skill = await this.options.skills.getSkill(actor.tenantId, { id: input.skillId });
    const revision = await this.options.skills.getRevision(actor.tenantId, input.baseRevisionId);
    if (skill.status !== 'active' || revision.skillId !== skill.id || revision.revoked)
      throw new AkoError('ako_base_invalid', '需要启用中的技能及匹配版本。');
    const baseline = await this.options.skills.readInstruction(actor.tenantId, revision.id);
    if (!revision.manifestDigest || baseline.manifestDigest !== revision.manifestDigest)
      throw new AkoError('ako_base_invalid', '基础技能内容校验失败。');
    const instruction = validInstruction(input.instruction);
    if (instruction === baseline.text.trim())
      throw new AkoError('ako_candidate_invalid', '候选修改必须改变指令内容。');
    let parentCandidateId: string | null = null;
    if (input.parentCandidateId) {
      const parent = await this.getCandidate(actor, input.parentCandidateId);
      if (parent.skillId !== skill.id || parent.baseRevisionId !== revision.id)
        throw new AkoError('ako_candidate_invalid', '父候选版本基于其他基础技能。');
      if (parent.instruction === instruction)
        throw new AkoError('ako_candidate_invalid', '候选修改必须改变其父版本的指令内容。');
      parentCandidateId = parent.id;
    }
    const candidate: AkoCandidate = {
      id: newEntityId(),
      tenantId: actor.tenantId,
      skillId: skill.id,
      baseRevisionId: revision.id,
      baseManifestDigest: revision.manifestDigest,
      parentCandidateId,
      instruction,
      instructionDigest: sha256Digest(instruction),
      createdBy: actor.userId,
      createdAt: this.now().toISOString()
    };
    await this.options.store.saveCandidate(candidate);
    return candidate;
  }

  async getCandidate(actor: AkoActor, id: string): Promise<AkoCandidate> {
    requireActor(actor);
    const candidate = await this.options.store.getCandidate(actor.tenantId, id);
    if (!candidate) throw new AkoError('ako_candidate_not_found', '未找到候选修改。');
    if (sha256Digest(candidate.instruction) !== candidate.instructionDigest)
      throw new AkoError('ako_integrity_error', '候选指令摘要已变化。');
    return candidate;
  }

  async getReport(actor: AkoActor, id: string): Promise<AkoReport> {
    requireActor(actor);
    const report = await this.options.store.getReport(actor.tenantId, id);
    if (!report) throw new AkoError('ako_report_not_found', '未找到评测报告。');
    const { reportDigest, ...body } = report;
    if (reportDigest !== digest(['keeco.ako-report/v1', body]))
      throw new AkoError('ako_integrity_error', '评测报告摘要已变化。');
    return report;
  }

  async listReports(actor: AkoActor, candidateId: string): Promise<AkoReport[]> {
    await this.getCandidate(actor, candidateId);
    const rows = await this.options.store.listReports(actor.tenantId, candidateId);
    return Promise.all(rows.map((row) => this.getReport(actor, row.id)));
  }

  async evaluate(
    actor: AkoActor,
    input: {
      suiteId: string;
      candidateId: string;
      modelIdentifier: string;
      signal?: AbortSignal;
    }
  ): Promise<AkoReport> {
    requireActor(actor);
    const suite = await this.getSuite(actor, input.suiteId);
    const candidate = await this.getCandidate(actor, input.candidateId);
    if (suite.skillId && suite.skillId !== candidate.skillId)
      throw new AkoError('ako_suite_invalid', '评测套件属于其他技能。');
    const modelIdentifier = input.modelIdentifier?.trim();
    if (!modelIdentifier || modelIdentifier.length > 256)
      throw new AkoError('ako_model_invalid', '需要提供模型标识。');
    const revision = await this.options.skills.getRevision(
      actor.tenantId,
      candidate.baseRevisionId
    );
    const baseline = await this.options.skills.readInstruction(actor.tenantId, revision.id);
    if (
      revision.skillId !== candidate.skillId ||
      revision.manifestDigest !== candidate.baseManifestDigest ||
      baseline.manifestDigest !== candidate.baseManifestDigest
    )
      throw new AkoError('ako_base_invalid', '基础技能版本已变化。');

    const trials: AkoTrial[] = [];
    let interrupted = false;
    for (const item of suite.cases) {
      for (let repeat = 0; repeat < suite.repeats; repeat += 1) {
        if (input.signal?.aborted) {
          interrupted = true;
          break;
        }
        // Paired order is stable and alternates to reduce first-call bias.
        const variants =
          repeat % 2 === 0
            ? (['baseline', 'candidate'] as const)
            : (['candidate', 'baseline'] as const);
        for (const variant of variants) {
          const instruction = variant === 'baseline' ? baseline.text : candidate.instruction;
          trials.push(
            await this.runTrial(
              actor,
              modelIdentifier,
              item,
              repeat,
              variant,
              instruction,
              input.signal
            )
          );
        }
      }
      if (interrupted) break;
    }
    const { train, holdout, complete, reasonCodes, modelFingerprint } = assess(suite, trials);
    const baselineTrials = trials.filter((trial) => trial.variant === 'baseline');
    const candidateTrials = trials.filter((trial) => trial.variant === 'candidate');
    const body: Omit<AkoReport, 'reportDigest'> = {
      id: newEntityId(),
      tenantId: actor.tenantId,
      suiteId: suite.id,
      suiteDigest: suite.digest,
      candidateId: candidate.id,
      candidateDigest: candidate.instructionDigest,
      baseRevisionId: revision.id,
      baseManifestDigest: candidate.baseManifestDigest,
      modelIdentifier,
      environmentDigest: digest([
        'keeco.ako-evaluator/v1',
        modelIdentifier,
        modelFingerprint,
        suite.digest
      ]),
      trials,
      train,
      holdout,
      baselineTokens: baselineTrials.reduce((sum, trial) => sum + (trial.totalTokens ?? 0), 0),
      candidateTokens: candidateTrials.reduce((sum, trial) => sum + (trial.totalTokens ?? 0), 0),
      baselineLatencyMs: baselineTrials.reduce((sum, trial) => sum + trial.latencyMs, 0),
      candidateLatencyMs: candidateTrials.reduce((sum, trial) => sum + trial.latencyMs, 0),
      complete: complete && !interrupted,
      eligible: reasonCodes.length === 0,
      reasonCodes,
      createdBy: actor.userId,
      createdAt: this.now().toISOString()
    };
    const report: AkoReport = { ...body, reportDigest: digest(['keeco.ako-report/v1', body]) };
    await this.options.store.saveReport(report);
    return report;
  }

  private async runTrial(
    actor: AkoActor,
    modelIdentifier: string,
    item: AkoCase,
    repeat: number,
    variant: AkoTrial['variant'],
    instruction: string,
    parentSignal?: AbortSignal
  ): Promise<AkoTrial> {
    const signal = AbortSignal.any([
      AbortSignal.timeout(TRIAL_DEADLINE_MS),
      ...(parentSignal ? [parentSignal] : [])
    ]);
    const started = performance.now();
    try {
      const response = await this.options.executor.run({
        actor,
        modelIdentifier,
        instruction,
        prompt: item.prompt,
        signal
      });
      if (signal.aborted) throw new AkoError('ako_trial_canceled', '模型调用已中断。');
      const content = response.content;
      if (!/^sha256:[0-9a-f]{64}$/.test(response.modelFingerprint))
        throw new AkoError('ako_model_invalid', '模型指纹不可用。');
      if (
        typeof content !== 'string' ||
        Buffer.byteLength(content, 'utf8') > MAX_MODEL_OUTPUT_BYTES
      )
        throw new AkoError('ako_output_invalid', '模型返回内容缺失或过大。');
      const failedChecks = item.checks.flatMap((check, index) =>
        checkOutput(content, check) ? [] : [index]
      );
      return {
        caseId: item.id,
        partition: item.partition,
        repeat,
        variant,
        passed: failedChecks.length === 0,
        failedChecks,
        outputDigest: sha256Digest(content),
        modelFingerprint: response.modelFingerprint,
        totalTokens:
          Number.isSafeInteger(response.totalTokens) && response.totalTokens! >= 0
            ? response.totalTokens!
            : null,
        latencyMs: Math.round(performance.now() - started),
        errorCode: null
      };
    } catch (error) {
      return {
        caseId: item.id,
        partition: item.partition,
        repeat,
        variant,
        passed: false,
        failedChecks: [],
        outputDigest: null,
        modelFingerprint: null,
        totalTokens: null,
        latencyMs: Math.round(performance.now() - started),
        errorCode: signal.aborted
          ? 'interrupted'
          : error instanceof AkoError
            ? error.code
            : 'model_error'
      };
    }
  }

  /** A bounded round-based optimizer; every proposal and evaluation is durable. */
  async optimize(
    actor: AkoActor,
    input: {
      suiteId: string;
      skillId: string;
      baseRevisionId: string;
      modelIdentifier: string;
      rounds: number;
      parentCandidateId?: string;
      signal?: AbortSignal;
    }
  ): Promise<{ candidates: AkoCandidate[]; reports: AkoReport[] }> {
    if (!this.options.proposer) throw new AkoError('ako_proposer_unavailable', '尚未配置优化器。');
    if (!Number.isInteger(input.rounds) || input.rounds < 1 || input.rounds > 3)
      throw new AkoError('ako_rounds_invalid', '优化轮次必须在 1 到 3 之间。');
    const suite = await this.getSuite(actor, input.suiteId);
    if (suite.skillId && suite.skillId !== input.skillId)
      throw new AkoError('ako_suite_invalid', '评测套件属于其他技能。');
    if (suite.cases.length * suite.repeats * 2 * input.rounds > 96)
      throw new AkoError('ako_rounds_invalid', '优化超过 96 次评测模型调用。');
    const revision = await this.options.skills.getRevision(actor.tenantId, input.baseRevisionId);
    if (revision.skillId !== input.skillId) throw new AkoError('ako_base_invalid', '技能不匹配。');
    const baseline = await this.options.skills.readInstruction(actor.tenantId, revision.id);
    let parent = input.parentCandidateId
      ? await this.getCandidate(actor, input.parentCandidateId)
      : null;
    if (parent && (parent.skillId !== input.skillId || parent.baseRevisionId !== revision.id))
      throw new AkoError('ako_candidate_invalid', '父候选版本基于其他基础技能。');
    let previousReport = parent
      ? ((await this.listReports(actor, parent.id)).find(
          (report) =>
            report.suiteId === suite.id &&
            report.suiteDigest === suite.digest &&
            report.modelIdentifier === input.modelIdentifier
        ) ?? null)
      : null;
    const candidates: AkoCandidate[] = [];
    const reports: AkoReport[] = [];
    for (let round = 0; round < input.rounds; round += 1) {
      if (input.signal?.aborted) break;
      const failures =
        previousReport?.trials
          .filter(
            (trial) => trial.variant === 'candidate' && trial.partition === 'train' && !trial.passed
          )
          .map((trial) => trial.caseId) ?? [];
      const proposalSignal = AbortSignal.any([
        AbortSignal.timeout(TRIAL_DEADLINE_MS),
        ...(input.signal ? [input.signal] : [])
      ]);
      const instruction = await this.options.proposer.propose({
        actor,
        modelIdentifier: input.modelIdentifier,
        instruction: parent?.instruction ?? baseline.text,
        trainingCases: suite.cases.filter((item) => item.partition === 'train'),
        trainingFailures: [...new Set(failures)],
        signal: proposalSignal
      });
      const candidate = await this.createCandidate(actor, {
        skillId: input.skillId,
        baseRevisionId: revision.id,
        instruction,
        ...(parent ? { parentCandidateId: parent.id } : {})
      });
      candidates.push(candidate);
      const report = await this.evaluate(actor, {
        suiteId: suite.id,
        candidateId: candidate.id,
        modelIdentifier: input.modelIdentifier,
        ...(input.signal ? { signal: input.signal } : {})
      });
      reports.push(report);
      parent = candidate;
      previousReport = report;
      if (report.eligible || !report.complete) break;
    }
    return { candidates, reports };
  }

  /** Explicit promotion: current authority and exact evidence are rechecked. */
  private async promote(
    actor: AkoActor,
    reportId: string
  ): Promise<{ revisionId: string; action: string }> {
    requireActor(actor);
    const report = await this.getReport(actor, reportId);
    if (!report.complete || !report.eligible || report.reasonCodes.length > 0)
      throw new AkoError('ako_report_ineligible', '评测未通过升级条件。');
    const suite = await this.getSuite(actor, report.suiteId);
    const candidate = await this.getCandidate(actor, report.candidateId);
    const assessment = assess(suite, report.trials);
    if (
      suite.digest !== report.suiteDigest ||
      candidate.instructionDigest !== report.candidateDigest ||
      candidate.baseRevisionId !== report.baseRevisionId ||
      candidate.baseManifestDigest !== report.baseManifestDigest ||
      !assessment.complete ||
      assessment.reasonCodes.length > 0 ||
      assessment.train.baseline !== report.train.baseline ||
      assessment.train.candidate !== report.train.candidate ||
      assessment.holdout.baseline !== report.holdout.baseline ||
      assessment.holdout.candidate !== report.holdout.candidate ||
      report.environmentDigest !==
        digest([
          'keeco.ako-evaluator/v1',
          report.modelIdentifier,
          assessment.modelFingerprint,
          suite.digest
        ])
    )
      throw new AkoError('ako_integrity_error', '评测输入已变化。');
    const skill = await this.options.skills.getSkill(actor.tenantId, { id: candidate.skillId });
    const base = await this.options.skills.getRevision(actor.tenantId, candidate.baseRevisionId);
    const document = await this.options.skills.readInstruction(actor.tenantId, base.id);
    if (
      skill.status !== 'active' ||
      skill.latestRevisionId !== base.id ||
      base.revoked ||
      base.manifestDigest !== candidate.baseManifestDigest ||
      document.manifestDigest !== candidate.baseManifestDigest
    )
      throw new AkoError('ako_base_invalid', '基础版本不再是当前可用版本。');
    const canonical = canonicalSkillManifest(base.manifest as SkillManifest);
    let manifest: SkillManifest;
    if (typeof canonical.manifest.instructionTemplate === 'string') {
      manifest = { ...canonical.manifest, instructionTemplate: candidate.instruction };
    } else {
      if (!this.options.assetWriter)
        throw new AkoError('ako_asset_writer_unavailable', '指令资产写入暂不可用。');
      const asset = instructionAsset(canonical.manifest);
      if (!asset) throw new AkoError('ako_base_invalid', '基础入口资产缺失。');
      const written = await this.options.assetWriter.write(actor, candidate.instruction);
      if (
        written.digest !== candidate.instructionDigest ||
        written.sizeBytes !== Buffer.byteLength(candidate.instruction, 'utf8')
      )
        throw new AkoError('ako_integrity_error', '写入的资产与已评测候选不一致。');
      manifest = {
        ...canonical.manifest,
        assets: (canonical.manifest.assets ?? []).map((entry) =>
          entry.path === asset.path
            ? { ...entry, contentDigest: written.digest, sizeBytes: written.sizeBytes }
            : entry
        )
      };
    }
    const result = await this.options.skills.publishRevision({
      tenantId: actor.tenantId,
      skillId: skill.id,
      manifest,
      sourceDigest: candidate.instructionDigest,
      actor: actor.userId,
      expectedLatestRevisionId: base.id
    });
    return { revisionId: result.revision.id, action: result.action };
  }

  /** A model may propose an upgrade, but only the collaboration owner can decide it. */
  async requestUpgrade(
    actor: AkoActor,
    sessionId: string,
    reportId: string,
    sourceInputSeq?: number,
    answeringInputSeq?: number
  ): Promise<SkillUpgradeRequest> {
    requireActor(actor);
    if (!sessionId.trim()) throw new AkoError('ako_upgrade_invalid', '需要提供会话。');
    const report = await this.getReport(actor, reportId);
    if (!report.complete || !report.eligible || report.reasonCodes.length > 0)
      throw new AkoError('ako_report_ineligible', '评测未通过升级条件。');
    const candidate = await this.getCandidate(actor, report.candidateId);
    if (candidate.baseRevisionId !== report.baseRevisionId)
      throw new AkoError('ako_integrity_error', '升级候选与报告不一致。');
    const id = `sug_${digest([actor.tenantId, sessionId, reportId]).slice(7, 39)}`;
    return this.options.store.saveUpgrade({
      id,
      tenantId: actor.tenantId,
      sessionId,
      ...(sourceInputSeq ? { sourceInputSeq } : {}),
      ...(answeringInputSeq ? { answeringInputSeq } : {}),
      requestedBy: actor.userId,
      reportId,
      candidateId: candidate.id,
      baseRevisionId: candidate.baseRevisionId,
      status: 'pending',
      decidedBy: null,
      decidedAt: null,
      promotionLeaseUntil: null,
      promotionClaimId: null,
      revisionId: null,
      createdAt: this.now().toISOString()
    });
  }

  async getUpgrade(actor: AkoActor, id: string): Promise<SkillUpgradeRequest> {
    requireActor(actor);
    const request = await this.options.store.getUpgrade(actor.tenantId, id);
    if (!request) throw new AkoError('ako_upgrade_not_found', '未找到此技能升级请求。');
    return request;
  }

  async decideUpgrade(
    actor: AkoActor,
    sessionId: string,
    id: string,
    approved: boolean
  ): Promise<SkillUpgradeRequest> {
    if (!(await this.options.authorizeUpgradeDecision?.(actor, sessionId)))
      throw new AkoError('ako_upgrade_forbidden', '需要会话所有者权限。');
    const request = await this.getUpgrade(actor, id);
    if (request.sessionId !== sessionId)
      throw new AkoError('ako_upgrade_forbidden', '此升级属于其他会话。');
    if (request.status === 'published' || request.status === 'rejected') {
      if ((request.status === 'published') !== approved)
        throw new AkoError('ako_upgrade_conflict', '重放时不能更改升级决定。');
      return request;
    }
    if (request.status === 'failed')
      throw new AkoError('ako_upgrade_conflict', '升级失败，需要重新评测。');
    if ((request.status === 'approved' || request.status === 'publishing') && !approved)
      throw new AkoError('ako_upgrade_conflict', '已批准的升级不能撤销。');
    const decided =
      request.status === 'pending'
        ? await this.options.store.decideUpgrade({
            tenantId: actor.tenantId,
            id,
            decidedBy: actor.userId,
            status: approved ? 'approved' : 'rejected',
            decidedAt: this.now().toISOString()
          })
        : request;
    if (!decided || !decided.decidedBy)
      throw new AkoError('ako_upgrade_conflict', '升级决定已变化。');
    if (decided.status === 'rejected' || decided.status === 'published') {
      if ((decided.status === 'published') !== approved)
        throw new AkoError('ako_upgrade_conflict', '升级决定已变化。');
      return decided;
    }
    if (!approved || (decided.status !== 'approved' && decided.status !== 'publishing'))
      throw new AkoError('ako_upgrade_conflict', '升级决定已变化。');
    const now = this.now();
    const claimId = newEntityId();
    const claimed = await this.options.store.claimUpgrade({
      tenantId: actor.tenantId,
      id,
      now: now.toISOString(),
      leaseUntil: new Date(now.getTime() + 10 * 60_000).toISOString(),
      claimId
    });
    if (!claimed || claimed.status !== 'publishing')
      throw new AkoError('ako_upgrade_conflict', '升级认领已变化。');
    if (claimed.promotionClaimId !== claimId) return claimed;
    const publisher = { tenantId: actor.tenantId, userId: claimed.decidedBy! };
    try {
      const candidate = await this.getCandidate(publisher, claimed.candidateId);
      const skill = await this.options.skills.getSkill(publisher.tenantId, {
        id: candidate.skillId
      });
      if (skill.latestRevisionId !== claimed.baseRevisionId && skill.latestRevisionId) {
        const latest = await this.options.skills.getRevision(
          publisher.tenantId,
          skill.latestRevisionId
        );
        if (
          latest.sourceDigest === candidate.instructionDigest &&
          latest.createdBy === publisher.userId
        ) {
          return (
            (await this.options.store.finishUpgrade({
              tenantId: actor.tenantId,
              id,
              claimId,
              status: 'published',
              revisionId: latest.id
            })) ?? claimed
          );
        }
      }
      const result = await this.promote(publisher, claimed.reportId);
      return (
        (await this.options.store.finishUpgrade({
          tenantId: actor.tenantId,
          id,
          claimId,
          status: 'published',
          revisionId: result.revisionId
        })) ?? decided
      );
    } catch (error) {
      if (error instanceof AkoError || error instanceof SkillError)
        await this.options.store.finishUpgrade({
          tenantId: actor.tenantId,
          id,
          claimId,
          status: 'failed'
        });
      throw error;
    }
  }
}
