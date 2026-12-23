import {
  historyContentDigest,
  sessionToolEvidence,
  type RunHistorySource,
  type RunStore,
  type RunToolEvidence,
  type SessionToolEvidence
} from '@keeco/agent-runtime/portable';
import { sameLocalOwnerExecutionAuthority } from '@keeco/contracts';
import { jsonDomainDeepEqual as isDeepStrictEqual } from '@keeco/contracts/json-domain';
import { evidencePage, recordedEvidenceParameters } from '@keeco/plugins/composition/evidence-page';
import {
  sessionEvidenceMatchesReceipt as matchesLedger,
  memoryHistoryValue
} from '@keeco/plugins/composition/libraries/evidence/receipt';
import { toolFailureReadbackSupported } from '@keeco/plugins/composition/libraries/evidence/failure-readback';
import { validateAgentResultIndex } from '@keeco/plugins/composition/libraries/evidence/result-index';
import type { SessionEvidenceReader } from './session-evidence.js';
import {
  assertSessionMaintenanceEvidenceScope,
  type SessionMaintenanceEvidenceScope,
  type SessionMaintenanceSourceRequest
} from './session-maintenance-evidence.js';
import { sessionEvidencePresentationMatches } from './session-summary-sources.js';
export {
  memoryHistoryValue,
  sessionEvidenceMatchesReceipt,
  memoryHistoryValue as sessionEvidenceReceiptValue
} from '@keeco/plugins/composition/libraries/evidence/receipt';

const record = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const parse = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    throw new Error('memory_lineage_json_invalid');
  }
};

export interface SessionEvidenceLineagePorts {
  runs: Pick<RunStore, 'getHistorySource' | 'readToolEvidence' | 'readNativeToolFailure'>;
  reader():
    | (Pick<SessionEvidenceReader, 'readDependency'> &
        Partial<
          Pick<
            SessionEvidenceReader,
            'readCallResult' | 'readMaintenanceDependency' | 'readMaintenanceCallResult'
          >
        >)
    | undefined;
}
export type MemoryEvidenceLineagePorts = SessionEvidenceLineagePorts;

/** The same page proof applies to current and historical Session readback copies. */
export function validateMemorySessionCopy(
  parameters: Record<string, unknown>,
  value: unknown,
  source: SessionToolEvidence
): void {
  const part = parameters.part ?? 'receipt';
  const original =
    part === 'receipt' ? source.content : part === 'arguments' ? source.arguments : null;
  if (original === null) throw new Error('memory_lineage_part_unavailable');
  const digest = historyContentDigest(original);
  if (parameters.contentDigest !== undefined && parameters.contentDigest !== digest)
    throw new Error('memory_lineage_digest_mismatch');
  if (
    !isDeepStrictEqual(
      value,
      evidencePage(
        original,
        recordedEvidenceParameters(parameters, value),
        'memory_lineage_range_invalid',
        {
          reference: source.reference,
          digest: source.digest,
          part,
          contentDigest: digest,
          offsetUnit: 'utf16-code-units'
        }
      )
    )
  )
    throw new Error('memory_lineage_copy_mismatch');
}

/** A copy stays bound to the original Session item, exact ledger receipt and current domain owner. */
export async function authorizeSessionEvidenceCopy(
  run: RunHistorySource,
  copy: SessionToolEvidence,
  ports: SessionEvidenceLineagePorts,
  acceptsSource: (tool: string) => boolean,
  signal?: AbortSignal,
  ancestry: readonly string[] = []
): Promise<boolean | 'unsupported'> {
  return authorizeEvidenceCopy({ kind: 'run', run }, copy, ports, acceptsSource, signal, ancestry);
}

/** Maintenance retains its current Session owner; original Runs only establish lineage. */
export async function authorizeSessionMaintenanceEvidenceCopy(
  request: SessionMaintenanceSourceRequest,
  copy: SessionToolEvidence,
  ports: SessionEvidenceLineagePorts,
  acceptsSource: (tool: string) => boolean,
  signal?: AbortSignal,
  sourceScope?: SessionMaintenanceEvidenceScope,
  ancestry: readonly string[] = []
): Promise<boolean | 'unsupported'> {
  request = structuredClone(request);
  copy = structuredClone(copy);
  assertSessionMaintenanceEvidenceScope(sourceScope, request, copy);
  const controller = new AbortController();
  const dispose = sourceScope.onDispose(() =>
    controller.abort(new Error('session_maintenance_source_scope_required'))
  );
  const active = AbortSignal.any([controller.signal, ...(signal ? [signal] : [])]);
  try {
    const value = await authorizeEvidenceCopy(
      { kind: 'maintenance', request },
      copy,
      ports,
      acceptsSource,
      active,
      [...ancestry]
    );
    assertSessionMaintenanceEvidenceScope(sourceScope, request, copy);
    active.throwIfAborted();
    return value;
  } finally {
    dispose();
  }
}

async function authorizeEvidenceCopy(
  access:
    | { kind: 'run'; run: RunHistorySource }
    | { kind: 'maintenance'; request: SessionMaintenanceSourceRequest },
  copy: SessionToolEvidence,
  ports: SessionEvidenceLineagePorts,
  acceptsSource: (tool: string) => boolean,
  signal?: AbortSignal,
  ancestry: readonly string[] = []
): Promise<boolean | 'unsupported'> {
  const principal = access.kind === 'run' ? access.run.input.principal : access.request.principal;
  const tenantId = access.kind === 'run' ? access.run.tenantId : access.request.principal.tenantId;
  const workspaceId =
    access.kind === 'run' ? access.run.workspaceId : access.request.principal.workspaceId;
  const sessionId =
    access.kind === 'run' ? access.run.input.sessionContext?.sessionId : access.request.sessionId;
  signal?.throwIfAborted();
  const key = JSON.stringify([tenantId, sessionId, copy.runId, copy.callId]);
  if (ancestry.includes(key)) throw new Error('memory_lineage_cycle');
  if (ancestry.length >= 8) throw new Error('memory_lineage_depth_exceeded');
  if (!ports.runs.getHistorySource || !ports.runs.readToolEvidence || !ports.reader())
    throw new Error('memory_lineage_owner_unavailable');
  const reader = ports.reader();
  if (!reader) throw new Error('memory_lineage_owner_unavailable');
  const observe = async <T>(task: () => Promise<T>): Promise<T> => {
    signal?.throwIfAborted();
    if (ports.reader() !== reader) throw new Error('memory_lineage_owner_unavailable');
    const value = await task();
    signal?.throwIfAborted();
    if (ports.reader() !== reader) throw new Error('memory_lineage_owner_unavailable');
    return value;
  };
  const dependency = async (locator: { runId: string; callId: string }) => {
    const entry = await observe(() =>
      access.kind === 'run'
        ? reader.readDependency(access.run, locator, signal, [...ancestry, key])
        : reader.readMaintenanceDependency
          ? reader.readMaintenanceDependency(access.request, locator, signal, [...ancestry, key])
          : Promise.reject(new Error('memory_lineage_owner_unavailable'))
    );
    return entry;
  };
  const origin = await observe(() => ports.runs.getHistorySource!(copy.runId));
  if (
    !origin ||
    origin.id !== copy.runId ||
    origin.tenantId !== tenantId ||
    origin.workspaceId !== workspaceId ||
    !origin.input.sessionContext ||
    origin.input.sessionContext.sessionId !== sessionId ||
    !isDeepStrictEqual(origin.input.principal, origin.binding?.principal) ||
    origin.input.principal?.tenantId !== origin.tenantId ||
    origin.input.principal?.workspaceId !== origin.workspaceId ||
    origin.input.principal?.subject.kind !== 'user' ||
    principal?.subject.kind !== 'user' ||
    origin.input.principal.subject.id !== principal.subject.id ||
    (access.kind === 'maintenance' &&
      (origin.input.principal.peerAccess ||
        principal.peerAccess ||
        ((origin.input.principal.localOwnerAuthentication || principal.localOwnerAuthentication) &&
          !sameLocalOwnerExecutionAuthority(
            origin.input.principal.localOwnerAuthentication,
            principal.localOwnerAuthentication
          ))))
  )
    throw new Error('memory_lineage_origin_denied');
  const expectedOrigin = structuredClone(origin);
  const copiedLedger = await observe(() => ports.runs.readToolEvidence!(origin.id, copy.callId));
  if (!copiedLedger || !matchesLedger(copy, copiedLedger))
    throw new Error('memory_lineage_copy_changed');
  const parameters = parse(copy.arguments);
  if (!record(parameters)) throw new Error('memory_lineage_arguments_invalid');
  const value = memoryHistoryValue(copy.content);
  if (copy.tool === 'agent.result' && value.historical === true) {
    // Route by the original sealed receipt, not the copied result's claimed
    // tool. Unrelated domain routers must not replay the same dependency (and
    // all of its authorization checks) before returning their decision.
    const sources = sessionToolEvidence(origin.input.sessionContext.sections).filter(
      (entry) =>
        entry.runId !== origin.id &&
        (entry.callId === parameters.callId ||
          entry.callId === `tool:${parameters.callId}` ||
          entry.toolCallId === parameters.callId)
    );
    if (
      sources.length !== 1 ||
      ['agent.result', 'session.evidence.read'].includes(sources[0]!.tool)
    )
      throw new Error('memory_lineage_source_unavailable');
    if (!acceptsSource(sources[0]!.tool)) return 'unsupported';
    // Cross-run readbacks retain the original Session/source policy. Rebuild the
    // exact page from the origin's sealed history, under today's reading floor.
    const replay = recordedEvidenceParameters(parameters, value);
    const checked = await observe(async () =>
      access.kind === 'run'
        ? reader.readCallResult?.(origin, replay, signal, access.run)
        : reader.readMaintenanceCallResult?.(access.request, origin, replay, signal, [
            ...ancestry,
            key
          ])
    );
    if (!checked || !isDeepStrictEqual(checked, value))
      throw new Error('memory_lineage_copy_mismatch');
    if (
      !isDeepStrictEqual(
        await observe(() => ports.runs.getHistorySource!(origin.id)),
        expectedOrigin
      ) ||
      !isDeepStrictEqual(
        await observe(() => ports.runs.readToolEvidence!(origin.id, copiedLedger.callId)),
        copiedLedger
      )
    )
      throw new Error('memory_lineage_changed');
    signal?.throwIfAborted();
    return true;
  }
  if (copy.tool === 'agent.result' && parameters.part === 'index') {
    validateAgentResultIndex(parameters, value);
    signal?.throwIfAborted();
    if (
      !isDeepStrictEqual(
        await observe(() => ports.runs.getHistorySource!(origin.id)),
        expectedOrigin
      ) ||
      !isDeepStrictEqual(
        await observe(() => ports.runs.readToolEvidence!(origin.id, copiedLedger.callId)),
        copiedLedger
      )
    )
      throw new Error('memory_lineage_changed');
    signal?.throwIfAborted();
    return true;
  }
  let supported: boolean;
  let sourceLedger: RunToolEvidence | undefined;
  if (copy.tool === 'agent.result') {
    if (typeof parameters.callId !== 'string' || typeof value.callId !== 'string')
      throw new Error('memory_lineage_arguments_invalid');
    const original =
      parameters.part === 'failure'
        ? await observe(async () =>
            ports.runs.readNativeToolFailure?.(origin.id, value.callId as string)
          )
        : await observe(() => ports.runs.readToolEvidence!(origin.id, value.callId as string));
    if (!original || original.callId !== value.callId)
      throw new Error('memory_lineage_source_unavailable');
    if (parameters.part === 'failure' && !toolFailureReadbackSupported(original.tool))
      throw new Error('memory_lineage_part_unavailable');
    sourceLedger = original;
    const part = parameters.part ?? 'result';
    const material =
      part === 'result' ? original.result : part === 'arguments' ? original.arguments : null;
    if (!material) throw new Error('memory_lineage_part_unavailable');
    const digest = historyContentDigest(material.content);
    if (parameters.expectedDigest !== undefined && parameters.expectedDigest !== digest)
      throw new Error('memory_lineage_digest_mismatch');
    const expected = evidencePage(
      material.content,
      recordedEvidenceParameters(parameters, value),
      'memory_lineage_range_invalid',
      {
        callId: original.callId,
        tool: original.tool,
        part,
        contentDigest: digest,
        encoding: material.encoding,
        rangeUnit: 'utf16-code-units'
      }
    );
    if (!isDeepStrictEqual(value, expected)) throw new Error('memory_lineage_copy_mismatch');
    supported = acceptsSource(original.tool);
    if (supported) {
      const source = await dependency({ runId: origin.id, callId: original.callId });
      if (!matchesLedger(source, original)) throw new Error('memory_lineage_source_changed');
    }
  } else if (copy.tool === 'session.evidence.read') {
    const matches = sessionToolEvidence(origin.input.sessionContext.sections).filter(
      (entry) => entry.reference === parameters.reference && entry.digest === parameters.digest
    );
    if (matches.length !== 1) throw new Error('memory_lineage_reference_unavailable');
    const expectedSource = matches[0]!;
    validateMemorySessionCopy(parameters, value, expectedSource);
    supported =
      acceptsSource(expectedSource.tool) ||
      ['agent.result', 'session.evidence.read'].includes(expectedSource.tool);
    if (supported) {
      const source = await dependency({
        runId: expectedSource.runId,
        callId: expectedSource.callId
      });
      if (!sessionEvidencePresentationMatches(expectedSource, source))
        throw new Error('memory_lineage_source_changed');
    }
  } else return 'unsupported';
  signal?.throwIfAborted();
  if (
    !isDeepStrictEqual(
      await observe(() => ports.runs.getHistorySource!(origin.id)),
      expectedOrigin
    ) ||
    !isDeepStrictEqual(
      await observe(() => ports.runs.readToolEvidence!(origin.id, copiedLedger.callId)),
      copiedLedger
    ) ||
    (sourceLedger &&
      !isDeepStrictEqual(
        await observe(() => ports.runs.readToolEvidence!(origin.id, sourceLedger!.callId)),
        sourceLedger
      ))
  )
    throw new Error('memory_lineage_changed');
  signal?.throwIfAborted();
  return supported ? true : 'unsupported';
}

/** Memory retains its original domain routing; copies share the same ledger checks. */
export function authorizeMemoryCopy(
  run: RunHistorySource,
  copy: SessionToolEvidence,
  ports: MemoryEvidenceLineagePorts,
  signal?: AbortSignal,
  ancestry: readonly string[] = []
): Promise<boolean | 'unsupported'> {
  return authorizeSessionEvidenceCopy(
    run,
    copy,
    ports,
    (tool) => tool === 'memory.read',
    signal,
    ancestry
  );
}
