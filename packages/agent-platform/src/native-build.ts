import { createHash } from 'node:crypto';
import { canonicalizeSpec, parseAgentSpec, type AgentSpec } from './spec.js';
import { authorityDigest, newCandidateId, type AgentCandidateRecord } from './lifecycle.js';
import {
  artifactRevisionDigest,
  newArtifactRevisionId,
  type ArtifactRevision
} from './construction.js';
import { AgentPlatformError, type AgentDraftRecord, type AgentRecord } from './types.js';
import type { AgentPlatformStore } from './store.js';
import type { NativeConstructionResult } from './native-construction.js';
import { isGraphAgentSpec } from './graph-definition/index.js';
import { verifyGraphPlan, type GraphPlan } from '@keeco/agent-runtime/graph-plan';
import { compileNativeGraphBuild } from './native-graph-build.js';
import { candidateWithSource, candidateWithValidatedSource } from './candidate-source.js';
import {
  NATIVE_BUILD_VERSION,
  NATIVE_GRAPH_BUILD_VERSION,
  NATIVE_ARTIFACT_DEPENDENCY,
  NATIVE_BUNDLE_MAX_BYTES,
  NATIVE_VALIDATION_SUITES,
  nativeArtifactByteLimit
} from './native-artifact-format.js';

export * from './native-artifact-format.js';
const hash = (text: string) => `sha256:${createHash('sha256').update(text, 'utf8').digest('hex')}`;
const json = (value: unknown): string => JSON.stringify(value);

export interface NativeBuildCommand {
  tenantId: string;
  agentId: string;
  expectedDraftVersion: number;
  actor: string;
  now: Date;
}
export interface NativeBuildResult {
  candidate: AgentCandidateRecord;
  artifact: ArtifactRevision;
  replayed: boolean;
}

/** Native bundles contain data, never a fetched package or executable code.
 * Reports state their scope explicitly; no fake scanner/signature success. */
export function compileNativeBuild(
  draft: AgentDraftRecord,
  command: NativeBuildCommand
): NativeBuildResult {
  const built = isGraphAgentSpec(draft.spec)
    ? compileNativeGraphBuild(draft, command)
    : compileNativeDeclarationV1(draft, command);
  return { ...built, candidate: candidateWithSource(built.candidate, draft) };
}

/** Historical compiler: preserve its bytes and unsupported-semantics reports,
 * including declarations that already contained a versioned graph. */
function compileNativeDeclarationV1(
  draft: AgentDraftRecord,
  command: NativeBuildCommand
): NativeBuildResult {
  if (
    draft.tenantId !== command.tenantId ||
    draft.agentId !== command.agentId ||
    !command.actor.trim()
  )
    throw new AgentPlatformError('agent_invalid', '原生构建标识不匹配。');
  if (draft.version !== command.expectedDraftVersion)
    throw new AgentPlatformError('agent_version_conflict', '构建前草稿已变化。');
  let source;
  try {
    source = canonicalizeSpec(draft.spec);
  } catch {
    throw new AgentPlatformError('agent_spec_not_valid', '草稿包含结构校验错误。');
  }
  const spec = parseAgentSpec(JSON.parse(source.json));
  if (
    spec.dependencyRequirements.some(
      (dep) => dep.kind === 'artifact' || dep.id === NATIVE_ARTIFACT_DEPENDENCY
    )
  )
    throw new AgentPlatformError(
      'native_build_artifact_conflict',
      '原生声明不能包含外部产物或使用保留的原生包依赖。'
    );
  const conformance: string[] = [];
  if (spec.graph.nodes.length > 0) conformance.push('agent_graph_unsupported');
  if (
    spec.executionRequirements.deploymentTarget !== 'platform' ||
    spec.executionRequirements.sandboxProvider
  )
    conformance.push('native_execution_target_unsupported');
  if (spec.stateContract.slots.length > 0) conformance.push('native_state_contract_unsupported');
  if (spec.experience.surfaces.length > 0) conformance.push('native_experience_unsupported');
  const report = (check: string, result: string, details: unknown) => ({
    schema: NATIVE_BUILD_VERSION,
    check,
    scope: 'native-declaration-only',
    result,
    details
  });
  const reports = {
    sbom: report('declared-dependencies', 'recorded', {
      dependencies: spec.dependencyRequirements,
      transitiveInventory: false
    }),
    provenance: report('source', 'recorded', {
      tenantId: command.tenantId,
      agentId: command.agentId,
      sourceDigest: source.digest,
      compilerVersion: source.compilerVersion
    }),
    signature: report('package-signature', 'not-applicable', {
      reason:
        'No executable package is embedded. This declaration is unsigned; authorship is recorded by the authenticated build operation.'
    }),
    vulnerability: report('package-vulnerability-scan', 'not-applicable', {
      reason:
        'No executable package is embedded. Referenced dependencies require independent authorization and validation; no external scan was performed.'
    }),
    license: report('package-license-scan', 'not-applicable', {
      reason: 'No executable package is embedded. No external license scan was performed.'
    }),
    conformance: report('native-runtime-semantics', conformance.length ? 'failed' : 'passed', {
      reasonCodes: conformance
    })
  };
  const nativeBundle = json({
    schema: NATIVE_BUILD_VERSION,
    spec: JSON.parse(source.json),
    reports
  });
  if (Buffer.byteLength(nativeBundle, 'utf8') > NATIVE_BUNDLE_MAX_BYTES)
    throw new AgentPlatformError('native_build_too_large', '原生声明包超过 2 MiB。');
  const artifactDigest = hash(nativeBundle);
  const runtimeManifest = json({
    schema: NATIVE_BUILD_VERSION,
    runtime: 'platform-agent-loop',
    sourceDigest: source.digest
  });
  const evidence = {
    sbom: hash(json(reports.sbom)),
    provenance: hash(json(reports.provenance)),
    signature: hash(json(reports.signature)),
    vulnerability: hash(json(reports.vulnerability)),
    license: hash(json(reports.license)),
    conformance: hash(json(reports.conformance))
  };
  const artifactBase = {
    id: newArtifactRevisionId(),
    tenantId: command.tenantId,
    agentId: command.agentId,
    sourceKind: 'native' as const,
    sourceRevision: source.digest,
    sourceDigest: source.digest,
    buildRequestDigest: hash(
      json({
        schema: NATIVE_BUILD_VERSION,
        tenantId: command.tenantId,
        agentId: command.agentId,
        sourceDigest: source.digest
      })
    ),
    buildPlanDigest: hash(NATIVE_BUILD_VERSION),
    artifactReference: `keeco-native-declaration@${artifactDigest}`,
    artifactDigest,
    nativeBundle,
    runtimeManifest,
    manifestDigest: hash(runtimeManifest),
    evidence,
    inspectionChecks: Object.entries(reports).map(([key, value]) => ({
      key,
      result: value.result,
      outcome: value.result,
      reasonCode: key === 'conformance' && conformance.length ? conformance[0]! : '',
      executor: NATIVE_BUILD_VERSION,
      evidenceDigest: hash(json(value)),
      findingCount: key === 'conformance' ? conformance.length : 0,
      metricKind: '',
      metricValue: 0,
      summary: value.scope
    })),
    policyRevision: NATIVE_BUILD_VERSION,
    environmentFingerprint: hash(NATIVE_BUILD_VERSION),
    builderIdentity: NATIVE_BUILD_VERSION,
    createdBy: command.actor.trim(),
    createdAt: command.now
  };
  const artifact: ArtifactRevision = {
    ...artifactBase,
    revisionDigest: artifactRevisionDigest(artifactBase)
  };
  const candidateSpec = parseAgentSpec({
    ...spec,
    dependencyRequirements: [
      ...spec.dependencyRequirements,
      { id: NATIVE_ARTIFACT_DEPENDENCY, kind: 'artifact', revisionDigest: artifact.revisionDigest }
    ]
  });
  const canonical = canonicalizeSpec(candidateSpec);
  const candidate: AgentCandidateRecord = {
    id: newCandidateId(),
    tenantId: command.tenantId,
    agentId: command.agentId,
    canonicalSpec: parseAgentSpec(JSON.parse(canonical.json)),
    behaviorDigest: canonical.digest,
    candidateDigest: authorityDigest(canonical.digest),
    compilerVersion: canonical.compilerVersion,
    requiredSuites: [
      ...new Set([...NATIVE_VALIDATION_SUITES, ...spec.evaluationPolicy.requiredSuites])
    ].sort(),
    createdBy: command.actor.trim(),
    createdAt: command.now
  };
  return { candidate, artifact, replayed: false };
}

/** Names the exact unsupported semantics behind native_execution_unsupported:
 * graph artifacts cannot run on the agent loop, and each failed declaration
 * conformance check carries a reason code a publisher can act on. */
const NATIVE_UNIMPLEMENTED_REASON_TEXT: Record<string, string> = {
  agent_graph_unsupported: '声明了带版本图定义之外的图节点',
  native_execution_target_unsupported: '声明了非平台的部署目标或沙箱提供方',
  native_state_contract_unsupported: '声明了状态契约槽位',
  native_experience_unsupported: '声明了体验面'
};
const NATIVE_UNIMPLEMENTED_MESSAGE_PREFIX = '本机运行时尚不支持当前声明中的这些能力';

function describeUnimplementedNativeSemantics(
  version: unknown,
  reports: { conformance?: { details?: { reasonCodes?: unknown } } } | undefined,
  checks: ArtifactRevision['inspectionChecks']
): string {
  const parts: string[] = [];
  if (version === NATIVE_GRAPH_BUILD_VERSION) parts.push('原生图执行计划无法在当前运行时执行');
  const codes: string[] = [];
  const declared = reports?.conformance?.details?.reasonCodes;
  if (Array.isArray(declared))
    for (const code of declared)
      if (typeof code === 'string' && code.trim() && !codes.includes(code)) codes.push(code);
  for (const check of checks) {
    if (check.outcome !== 'failed') continue;
    const code = check.reasonCode.trim() || check.key;
    if (!codes.includes(code)) codes.push(code);
  }
  for (const code of codes)
    parts.push(
      `${code} (${NATIVE_UNIMPLEMENTED_REASON_TEXT[code] ?? '当前声明请求了此宿主不支持的运行时语义'})`
    );
  return parts.length ? parts.join('; ') : '当前声明请求了此宿主不支持的运行时语义';
}

/** Recompute exact bytes, reports and source binding rather than trusting
 * stored success strings. Callers may require supported runtime semantics. */
export function verifyNativeCandidate(
  candidate: AgentCandidateRecord,
  artifact: ArtifactRevision,
  requireConformance = false
): void {
  candidateWithValidatedSource(candidate);
  if (candidate.sourceEvidence && candidate.sourceEvidence.draftDigest !== artifact.sourceDigest)
    throw new AgentPlatformError('native_artifact_invalid', '原生来源绑定已变化。');
  if (
    artifact.sourceKind !== 'native' ||
    !artifact.nativeBundle ||
    Buffer.byteLength(artifact.nativeBundle, 'utf8') >
      nativeArtifactByteLimit(artifact.builderIdentity)
  )
    throw new AgentPlatformError('native_artifact_invalid', '原生声明字节缺失或无效。');
  let spec: AgentSpec;
  let version: unknown;
  let bundleReports: { conformance?: { details?: { reasonCodes?: unknown } } } | undefined;
  try {
    const bundle = JSON.parse(artifact.nativeBundle) as {
      schema: unknown;
      spec: unknown;
      reports?: { conformance?: { details?: { reasonCodes?: unknown } } };
    };
    version = bundle.schema;
    spec = parseAgentSpec(bundle.spec);
    bundleReports = bundle.reports;
  } catch {
    throw new AgentPlatformError('native_artifact_invalid', '无法解码原生声明。');
  }
  if (version !== NATIVE_BUILD_VERSION && version !== NATIVE_GRAPH_BUILD_VERSION)
    throw new AgentPlatformError('native_artifact_invalid', '不支持的原生产物版本。');
  let expected: NativeBuildResult;
  try {
    const compile =
      version === NATIVE_GRAPH_BUILD_VERSION ? compileNativeGraphBuild : compileNativeDeclarationV1;
    expected = compile(
      {
        id: 'verification',
        tenantId: candidate.tenantId,
        agentId: candidate.agentId,
        spec,
        digest: artifact.sourceDigest,
        version: 1,
        createdBy: artifact.createdBy,
        updatedBy: artifact.createdBy,
        createdAt: artifact.createdAt,
        updatedAt: artifact.createdAt
      },
      {
        tenantId: candidate.tenantId,
        agentId: candidate.agentId,
        expectedDraftVersion: 1,
        actor: artifact.createdBy,
        now: artifact.createdAt
      }
    );
  } catch {
    throw new AgentPlatformError('native_artifact_invalid', '原生声明来源无效。');
  }
  if (
    artifact.tenantId !== candidate.tenantId ||
    artifact.agentId !== candidate.agentId ||
    artifact.nativeBundle !== expected.artifact.nativeBundle ||
    artifact.revisionDigest !== expected.artifact.revisionDigest ||
    artifactRevisionDigest(artifact) !== expected.artifact.revisionDigest ||
    candidate.behaviorDigest !== expected.candidate.behaviorDigest ||
    candidate.candidateDigest !==
      (candidate.sourceEvidence
        ? authorityDigest(
            expected.candidate.behaviorDigest,
            [],
            candidate.sourceEvidence.contentDigest
          )
        : expected.candidate.candidateDigest) ||
    candidate.compilerVersion !== expected.candidate.compilerVersion ||
    json([...candidate.requiredSuites].sort()) !== json(expected.candidate.requiredSuites) ||
    canonicalizeSpec(candidate.canonicalSpec).digest !== expected.candidate.behaviorDigest
  )
    throw new AgentPlatformError('native_artifact_invalid', '原生声明字节或候选版本绑定已变化。');
  if (
    requireConformance &&
    (version === NATIVE_GRAPH_BUILD_VERSION ||
      expected.artifact.inspectionChecks.some((check) => check.outcome === 'failed'))
  )
    throw new AgentPlatformError(
      'native_execution_unsupported',
      `${NATIVE_UNIMPLEMENTED_MESSAGE_PREFIX}: ${describeUnimplementedNativeSemantics(
        version,
        bundleReports,
        expected.artifact.inspectionChecks
      )}`
    );
}

/** Load an integrity-checked plan for a candidate. This is artifact data only;
 * callers still need publication proof, live authorization and runtime support. */
export function readNativeGraphPlan(
  candidate: AgentCandidateRecord,
  artifact: ArtifactRevision
): GraphPlan {
  verifyNativeCandidate(candidate, artifact);
  if (artifact.builderIdentity !== NATIVE_GRAPH_BUILD_VERSION)
    throw new AgentPlatformError('native_artifact_invalid', '产物不是原生图执行计划。');
  return verifyGraphPlan((JSON.parse(artifact.nativeBundle!) as { plan: GraphPlan }).plan);
}

export class NativeAgentBuildService {
  constructor(
    private readonly store: AgentPlatformStore,
    private readonly authorize: (
      actor: { tenantId: string; userId: string },
      agent: AgentRecord
    ) => Promise<boolean>,
    private readonly now: () => Date = () => new Date()
  ) {}

  async build(
    actor: { tenantId: string; userId: string },
    input: { agentId: string; expectedDraftVersion: number }
  ): Promise<NativeBuildResult> {
    await this.authorizeBuild(actor, input);
    return this.store.commitNativeBuild({
      ...input,
      tenantId: actor.tenantId,
      actor: actor.userId,
      now: this.now()
    });
  }

  /** Read the exact prior operation without constructing or moving a draft. */
  async findConstruction(
    actor: { tenantId: string; userId: string },
    input: { agentId: string; idempotencyKey: string }
  ) {
    const agent = await this.store.getAgent(actor.tenantId, input.agentId);
    if (!agent) throw new AgentPlatformError('agent_not_found', '未找到此智能体。');
    if (!(await this.authorize(actor, agent)))
      throw new AgentPlatformError('native_build_forbidden', '需要智能体编写权限。');
    const run = await this.store.findConstructionRunByIdempotencyKey(
      actor.tenantId,
      input.idempotencyKey
    );
    if (run && (run.agentId !== input.agentId || run.createdBy !== actor.userId))
      throw new AgentPlatformError('agent_binding_drift', '构建不属于当前操作者和智能体。');
    return run;
  }

  async construct(
    actor: { tenantId: string; userId: string },
    input: { agentId: string; expectedDraftVersion: number; idempotencyKey: string }
  ): Promise<NativeConstructionResult> {
    await this.authorizeBuild(actor, input);
    if (
      typeof input.idempotencyKey !== 'string' ||
      !input.idempotencyKey.trim() ||
      input.idempotencyKey.trim().length > 256
    )
      throw new AgentPlatformError('construction_invalid', '缺少幂等键（不超过 256 个字符）。');
    try {
      return await this.store.commitNativeConstruction({
        ...input,
        idempotencyKey: input.idempotencyKey.trim(),
        tenantId: actor.tenantId,
        actor: actor.userId,
        now: this.now()
      });
    } catch (error) {
      if (error instanceof AgentPlatformError && error.code === 'agent_version_conflict')
        throw new AgentPlatformError('construction_draft_version_conflict', error.message);
      throw error;
    }
  }

  private async authorizeBuild(
    actor: { tenantId: string; userId: string },
    input: { agentId: string; expectedDraftVersion: number }
  ): Promise<void> {
    const agent = await this.store.getAgent(actor.tenantId, input.agentId);
    if (!agent) throw new AgentPlatformError('agent_not_found', '未找到此智能体。');
    if (!(await this.authorize(actor, agent)))
      throw new AgentPlatformError('native_build_forbidden', '需要智能体编写权限。');
    if (agent.boundWorkflowId !== null)
      throw new AgentPlatformError(
        'native_execution_unsupported',
        '原生声明构建尚未实现绑定工作流。'
      );
    if (!Number.isSafeInteger(input.expectedDraftVersion) || input.expectedDraftVersion < 1)
      throw new AgentPlatformError('agent_invalid', 'expectedDraftVersion 必须是正整数。');
  }
}
