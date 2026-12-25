import { createHash } from 'node:crypto';
import { GRAPH_PLAN_VERSION } from '@keeco/agent-runtime/graph-plan';
import { compileGraphSource } from '@keeco/agent-runtime/graph';
import { canonicalizeSpec, parseAgentSpec } from './spec.js';
import { isGraphAgentSpec } from './graph-definition/index.js';
import { authorityDigest, newCandidateId, type AgentCandidateRecord } from './lifecycle.js';
import {
  artifactRevisionDigest,
  newArtifactRevisionId,
  type ArtifactRevision
} from './construction.js';
import { AgentPlatformError, type AgentDraftRecord } from './types.js';
import {
  NATIVE_ARTIFACT_DEPENDENCY,
  NATIVE_GRAPH_BUILD_VERSION,
  NATIVE_GRAPH_BUNDLE_MAX_BYTES,
  NATIVE_VALIDATION_SUITES
} from './native-artifact-format.js';
import type { NativeBuildCommand, NativeBuildResult } from './native-build.js';

const json = (value: unknown): string => JSON.stringify(value);
const hash = (value: string) =>
  `sha256:${createHash('sha256').update(value, 'utf8').digest('hex')}`;

/** A reproducible graph source and static plan. No node is executed here, and
 * build reports never assert runtime support or grant publication authority. */
export function compileNativeGraphBuild(
  draft: AgentDraftRecord,
  command: NativeBuildCommand
): NativeBuildResult {
  if (
    draft.tenantId !== command.tenantId ||
    draft.agentId !== command.agentId ||
    !command.actor.trim()
  )
    throw new AgentPlatformError('agent_invalid', 'native graph build identity mismatch');
  if (draft.version !== command.expectedDraftVersion)
    throw new AgentPlatformError('agent_version_conflict', 'draft changed before build');
  let source;
  try {
    source = canonicalizeSpec(draft.spec);
  } catch {
    throw new AgentPlatformError('agent_spec_not_valid', 'invalid native graph source');
  }
  const spec = parseAgentSpec(JSON.parse(source.json));
  if (!isGraphAgentSpec(spec))
    throw new AgentPlatformError('agent_spec_not_valid', 'versioned graph definition required');
  if (
    spec.dependencyRequirements.some(
      (dependency) => dependency.kind === 'artifact' || dependency.id === NATIVE_ARTIFACT_DEPENDENCY
    )
  )
    throw new AgentPlatformError(
      'native_build_artifact_conflict',
      'native graph source cannot contain an artifact or use the reserved bundle dependency'
    );

  // Compile from the source BEFORE adding its own artifact reference. The plan
  // digest must not depend on a candidate containing that same artifact digest.
  // W01: compile failures surface as LOCATED diagnostics (code + JSON path),
  // distinct from any execution failure — nothing dispatched, nothing built.
  const compiled = compileGraphSource(spec);
  if (!compiled.ok) {
    const located = compiled.diagnostics
      .map((diagnostic) => `${diagnostic.code} ${diagnostic.path}: ${diagnostic.message}`)
      .join('; ');
    throw new AgentPlatformError('native_graph_invalid', located);
  }
  const plan = compiled.plan;
  const report = (check: string, result: string, details: unknown) => ({
    schema: NATIVE_GRAPH_BUILD_VERSION,
    check,
    scope: 'native-graph-static-plan-only',
    result,
    details
  });
  const reports = {
    sbom: report('declared-dependencies', 'recorded', {
      dependencies: spec.dependencyRequirements,
      transitiveInventory: false
    }),
    provenance: report('source-and-plan', 'recorded', {
      tenantId: command.tenantId,
      agentId: command.agentId,
      sourceDigest: source.digest,
      compilerVersion: source.compilerVersion,
      planVersion: plan.version,
      definitionDigest: plan.definitionDigest,
      planDigest: plan.digest
    }),
    signature: report('package-signature', 'not-applicable', {
      reason:
        'This data-only graph bundle is unsigned; authenticated build authorship is recorded separately.'
    }),
    vulnerability: report('package-vulnerability-scan', 'not-applicable', {
      reason: 'No executable package is embedded and no external dependency scan was performed.'
    }),
    license: report('package-license-scan', 'not-applicable', {
      reason: 'No executable package is embedded and no external license scan was performed.'
    }),
    conformance: report('static-graph-plan', 'recorded', {
      staticPlan: 'passed',
      requiredNodeKinds: plan.requiredNodeKinds,
      executionRequirements: spec.executionRequirements,
      runtimeSupport: 'not-asserted'
    })
  };
  const nativeBundle = json({ schema: NATIVE_GRAPH_BUILD_VERSION, spec, plan, reports });
  if (Buffer.byteLength(nativeBundle, 'utf8') > NATIVE_GRAPH_BUNDLE_MAX_BYTES)
    throw new AgentPlatformError('native_build_too_large', 'native graph bundle exceeds 12 MiB');
  const artifactDigest = hash(nativeBundle);
  const runtimeManifest = json({
    schema: NATIVE_GRAPH_BUILD_VERSION,
    runtime: GRAPH_PLAN_VERSION,
    sourceDigest: source.digest,
    definitionDigest: plan.definitionDigest,
    planDigest: plan.digest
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
        schema: NATIVE_GRAPH_BUILD_VERSION,
        tenantId: command.tenantId,
        agentId: command.agentId,
        sourceDigest: source.digest
      })
    ),
    buildPlanDigest: hash(NATIVE_GRAPH_BUILD_VERSION),
    artifactReference: `keeco-native-graph@${artifactDigest}`,
    artifactDigest,
    nativeBundle,
    runtimeManifest,
    manifestDigest: hash(runtimeManifest),
    evidence,
    inspectionChecks: Object.entries(reports).map(([key, value]) => ({
      key,
      result: value.result,
      outcome: value.result,
      reasonCode: '',
      executor: NATIVE_GRAPH_BUILD_VERSION,
      evidenceDigest: hash(json(value)),
      findingCount: 0,
      metricKind: '',
      metricValue: 0,
      summary: value.scope
    })),
    policyRevision: NATIVE_GRAPH_BUILD_VERSION,
    environmentFingerprint: hash(NATIVE_GRAPH_BUILD_VERSION),
    builderIdentity: NATIVE_GRAPH_BUILD_VERSION,
    createdBy: command.actor.trim(),
    createdAt: command.now
  };
  const artifact: ArtifactRevision = {
    ...artifactBase,
    revisionDigest: artifactRevisionDigest(artifactBase)
  };
  const canonical = canonicalizeSpec(
    parseAgentSpec({
      ...spec,
      dependencyRequirements: [
        ...spec.dependencyRequirements,
        {
          id: NATIVE_ARTIFACT_DEPENDENCY,
          kind: 'artifact',
          revisionDigest: artifact.revisionDigest
        }
      ]
    })
  );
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
