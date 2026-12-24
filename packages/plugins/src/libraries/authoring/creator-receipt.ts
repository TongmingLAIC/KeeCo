import type { CreatorPin, CreatorJob, CreatorTestEvidence } from '@keeco/creator-runtime';

/**
 * Pure creator receipt/pin projections (phase 5d extraction, 2026-10-23).
 *
 * These five functions are the host/model boundary for replaying creator tool
 * receipts and pins; they touch no registry, no MCP server and no Node
 * builtin — only `@keeco/creator-runtime` TYPES. They previously lived at the
 * top of `creator.ts`; that module is a Node/MCP closure, so the portable
 * session-messages lane (`creatorModelReceipt` when projecting settled model
 * output) now reaches them here and `creator.ts` re-exports them unchanged
 * for every existing import path.
 */

/** The executable pin's host-facing projection: identity + digests only. */
export function modelPin({
  plugin,
  version,
  digest,
  configDigest
}: Pick<CreatorPin, 'plugin' | 'version' | 'digest' | 'configDigest'>) {
  return { plugin, version, digest, configDigest };
}

/** Executable archive locations remain host-owned; models need only binding metadata. */
export function creatorModelPins(pins: Record<string, CreatorPin>) {
  return Object.fromEntries(Object.entries(pins).map(([key, pin]) => [key, modelPin(pin)]));
}

function evidenceSummary(evidence: CreatorTestEvidence) {
  // Older model receipts already contain only identity/verdict metadata.
  // Replaying them must remain idempotent and must not invent test results.
  if (!evidence || !Array.isArray(evidence.results)) return evidence;
  return {
    ...evidence,
    results: evidence.results.map(({ output: _output, toolEvidence: _tools, ...result }) => result)
  };
}

export function creatorModelJob(job: CreatorJob, full = false) {
  const { input, repairs, modelOrigin: _modelOrigin, creation: _creation, ...state } = job;
  return {
    ...state,
    // Current artifact content is authoritative after automatic repairs. The
    // original input and repair transcripts are retained by the host and can
    // be requested explicitly, not repeated in every status/read receipt.
    ...(full || !job.artifacts.length ? { input } : {}),
    detailReadArguments: { jobId: job.id, detail: 'full' },
    ...(repairs
      ? {
          repairs: full
            ? repairs
            : repairs.map(
                ({
                  instructionBefore: _before,
                  instructionAfter: _after,
                  baseline,
                  evidence,
                  ...repair
                }) => ({
                  ...repair,
                  baseline: evidenceSummary(baseline),
                  ...(evidence ? { evidence: evidenceSummary(evidence) } : {})
                })
              )
        }
      : {}),
    pins: creatorModelPins(job.pins),
    optimizationPins: Object.fromEntries(
      Object.entries(job.optimizationPins ?? {}).map(([kind, pin]) => [kind, modelPin(pin)])
    ),
    // Compiled snapshots duplicate instructions, schemas and dependency
    // archives in every tool reply. Keep authoring content and real test
    // evidence; immutable executable details stay in the host's store.
    artifacts: job.artifacts.map(
      ({
        candidate,
        evidence,
        benchmark: _benchmark,
        draft: { authoring: _authoring, ...draft },
        ...artifact
      }) => ({
        ...artifact,
        draft,
        ...(evidence ? { evidence: full ? evidence : evidenceSummary(evidence) } : {}),
        ...(candidate ? { candidate: { id: candidate.id, digest: candidate.digest } } : {})
      })
    )
  };
}

/** Apply the same host/model boundary when replaying older saved tool receipts.
 * The retired business_system prefix remains only for historical redaction;
 * it does not register an executable capability or revive its Creator. */
export function creatorModelReceipt(tool: string, receipt: unknown, full = false): unknown {
  if (!/^(?:(agent|skill)_(creator|optimizer)|business_system)_/.test(tool)) return receipt;
  const record = (value: unknown): value is Record<string, unknown> =>
    value !== null && typeof value === 'object' && !Array.isArray(value);
  const project = (value: unknown): unknown => {
    if (
      !record(value) ||
      !record(value.pins) ||
      !Array.isArray(value.artifacts) ||
      !value.artifacts.every((artifact) => record(artifact) && record(artifact.draft))
    )
      return value;
    const job = creatorModelJob(value as unknown as CreatorJob, full);
    if (
      !/^(?:(agent|skill)_creator|business_system)_(create|revise|test|prepare_publication|record_requirements)$/.test(
        tool
      )
    )
      return job;
    // Mutation receipts identify the saved revision. Full editable content is
    // available through read, rather than copied after every state transition.
    const { input: _input, ...status } = job;
    return {
      ...status,
      ...(!job.artifacts.length ? { input: job.input } : {}),
      contentReadTool: tool.replace(
        /_(create|revise|test|prepare_publication|record_requirements)$/,
        '_read'
      ),
      artifacts: job.artifacts.map(
        ({ content: _content, examples: _examples, evidence, ...artifact }) => ({
          ...artifact,
          ...(evidence
            ? {
                evidence: tool.endsWith('_test')
                  ? evidence
                  : {
                      id: evidence.id,
                      passed: evidence.passed,
                      candidateDigest: evidence.candidateDigest,
                      executionId: evidence.executionId
                    }
              }
            : {})
        })
      )
    };
  };
  if (!record(receipt)) return receipt;
  // Native tool receipts may wrap their returned value; preserve both forms.
  if (record(receipt.value))
    return { ...receipt, value: creatorModelReceipt(tool, receipt.value, full) };
  return {
    ...receipt,
    ...('creation' in receipt ? { creation: project(receipt.creation) } : {}),
    ...(Array.isArray(receipt.creations) ? { creations: receipt.creations.map(project) } : {})
  };
}
