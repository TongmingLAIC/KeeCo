import {
  withoutNativeToolReceipt,
  type ExecutionBinding,
  type RunStore,
  type RunToolEvidence
} from '@keeco/agent-runtime';
import { budgetedRunResultView } from '@keeco/execution-plane';
import {
  dataChatSchemas,
  versionRefSchema,
  type DataChatTool,
  type VersionRef
} from '@keeco/plugins/data';
import {
  dataMetadataOnly,
  dataMethodOwnerResult,
  dataSourceEvidenceSchema,
  validateDataDirectoryEvidence,
  type DataSourceEvidence
} from '@keeco/plugins/data/host/source-evidence';
import { isDeepStrictEqual } from 'node:util';
import { legacyDataMessages } from './local-data-legacy-messages.js';

export interface DataModelSourcePorts<Run extends { id: string }> {
  readToolEvidence(runId: string, callId: string): Promise<RunToolEvidence | null>;
  resolveOperation?: DataSourceOperationResolver<Run>;
  consume(
    run: Run,
    tool: DataChatTool,
    args: Record<string, unknown>,
    sources: readonly VersionRef[],
    signal: AbortSignal | undefined,
    evidence: DataSourceEvidence | undefined,
    receipt: RunToolEvidence
  ): Promise<void>;
}
export type DataSourceOperationResolver<Run> = (
  run: Run,
  capability: string
) => Promise<DataChatTool | null>;
/** Routing candidates only; the package owner still classifies App receipts. */
export const isDataSourceCandidate = (capability: string) =>
  capability.startsWith('data.') || capability.startsWith('app.');
/** A canonical App name carries no business meaning. Only the source owner
 * may classify its sealed package/export; unavailable resolution is a refusal. */
export async function resolveDataSourceOperation<Run>(
  run: Run,
  capability: string,
  resolve?: DataSourceOperationResolver<Run>
): Promise<DataChatTool | null> {
  if (capability.startsWith('app.')) {
    if (!resolve) throw new Error('data_application_source_resolver_required');
    const operation = await resolve(run, capability);
    if (operation === null) return null;
    if (!Object.hasOwn(dataChatSchemas, operation))
      throw new Error('data_application_source_operation_invalid');
    return operation;
  }
  if (!capability.startsWith('data.')) return null;
  if (!Object.hasOwn(dataChatSchemas, capability))
    throw new Error('data_model_source_provenance_unavailable');
  return capability as DataChatTool;
}
const record = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);
const invalid = () => new Error('data_model_evidence_invalid');
const unavailable = () => new Error('data_model_source_provenance_unavailable');
function historicalSources(tool: DataChatTool, output: Record<string, unknown>): VersionRef[] {
  const result =
    record(output.result) && typeof output.readId === 'string' ? output.result : output;
  let candidates: unknown[];
  if (tool === 'data.query' || tool === 'data.graph.schema' || tool === 'data.graph.entities') {
    if (!Array.isArray(result.sources)) throw unavailable();
    candidates = result.sources.map((item) => (record(item) ? item.version : undefined));
  } else if (tool === 'data.sources' || tool === 'data.search') {
    if (!Array.isArray(result.items)) throw unavailable();
    candidates = result.items.map((item) => (record(item) ? item.version : undefined));
  } else if (['data.read', 'data.table.describe', 'data.table.rows'].includes(tool))
    candidates = [result.version];
  else throw unavailable();
  // Legacy empty arrays cannot attest that there were no omitted dependencies.
  if (!candidates.length) throw unavailable();
  return candidates.map((value) => {
    const parsed = versionRefSchema.safeParse(value);
    if (!parsed.success) throw unavailable();
    return parsed.data;
  });
}
/** Decode only an authenticated original receipt. Current and historical inputs
 * share these coverage rules; the returned sources still require owner authorization. */
export function recordedDataResultSources(
  toolName: string,
  args: Record<string, unknown>,
  output: Record<string, unknown>
) {
  if (!Object.hasOwn(dataChatSchemas, toolName)) throw unavailable();
  const tool = toolName as DataChatTool;
  if (Object.hasOwn(output, 'dataSourceEvidence')) {
    const parsed = dataSourceEvidenceSchema.safeParse(output.dataSourceEvidence);
    if (
      !parsed.success ||
      parsed.data.coverage === 'unsupported' ||
      (tool === 'data.directory.sync' && parsed.data.coverage !== 'directory') ||
      (parsed.data.coverage === 'directory' && tool !== 'data.directory.sync') ||
      (tool === 'data.workspace.restore' &&
        !(
          parsed.data.coverage === 'sources' &&
          parsed.data.sources.some(
            ({ source }) =>
              source.resource.kind === 'keeco' &&
              source.resource.owner === 'data-archive' &&
              source.resource.entityId === args.artifactId &&
              source.digest === args.digest &&
              source.revision === args.digest &&
              source.readMode === 'immutable' &&
              !source.extraction
          )
        )) ||
      (parsed.data.coverage === 'owner-result' && !dataMethodOwnerResult(tool)) ||
      (parsed.data.coverage === 'sources' && !parsed.data.sources.length) ||
      (parsed.data.coverage === 'metadata-only' &&
        (parsed.data.sources.length > 0 || !dataMetadataOnly(tool, output)))
    )
      throw unavailable();
    if (parsed.data.coverage === 'directory')
      validateDataDirectoryEvidence(parsed.data, args, output);
    return {
      tool,
      args,
      sources: parsed.data.sources.map((item) => item.source),
      evidence: parsed.data
    };
  } else return { tool, args, sources: historicalSources(tool, output), evidence: undefined };
}

type ModelSourceRun = {
  id: string;
  binding?: Pick<ExecutionBinding, 'sessionContinuityVersion'> | null;
};
type ModelSourcePorts<Run extends ModelSourceRun> = DataModelSourcePorts<Run> &
  ({ format?: 'native' } | { format: 'legacy'; listCalls: RunStore['listCalls'] });

export function createNativeDataModelSourceValidator<Run extends ModelSourceRun>(
  ports: DataModelSourcePorts<Run>
) {
  return modelSourceValidator(ports, (ref: { id: string; read(): Promise<Run> }) => ref.read());
}

export function createLocalDataModelSourceValidator<Run extends ModelSourceRun>(
  ports: ModelSourcePorts<Run>
) {
  return modelSourceValidator(ports, (run: Run) => run);
}

/** Messages must come from a validated model-dispatch ledger proof. Tool
 * names are original ledger capability names,
 * never normalized provider-wire names or inferred from user prose. */
function modelSourceValidator<Run extends ModelSourceRun, Ref extends { id: string }>(
  ports: ModelSourcePorts<Run>,
  load: (ref: Ref) => Run | Promise<Run>
) {
  return async (ref: Ref, messages: readonly unknown[], signal?: AbortSignal): Promise<void> => {
    signal?.throwIfAborted();
    if (ports.format === 'legacy') {
      messages = legacyDataMessages(ref.id, messages, await ports.listCalls(ref.id));
      signal?.throwIfAborted();
    }
    const calls = new Map<string, { tool: string; args: string }>();
    for (const message of messages) {
      if (
        !record(message) ||
        message.role !== 'assistant' ||
        !record(message.source) ||
        message.source.kind !== 'model' ||
        !Array.isArray(message.content)
      )
        continue;
      for (const block of message.content) {
        if (
          !record(block) ||
          block.type !== 'tool-call' ||
          typeof block.id !== 'string' ||
          typeof block.name !== 'string' ||
          typeof block.arguments !== 'string'
        )
          continue;
        const prior = calls.get(block.id);
        if (
          prior &&
          [prior.tool, block.name].some((name) =>
            ['data.', 'app.'].some((prefix) => name.startsWith(prefix))
          )
        )
          throw invalid();
        calls.set(block.id, { tool: block.name, args: block.arguments });
      }
    }
    let run: Run | undefined;
    for (const message of messages) {
      if (!record(message) || message.role !== 'tool' || message.isError === true) continue;
      const callId = message.toolCallId;
      if (typeof callId !== 'string' || !callId) throw invalid();
      const declaration = calls.get(callId);
      // Ask the original run ledger even if a projected history omitted its call.
      const receipt = await ports.readToolEvidence(ref.id, callId);
      signal?.throwIfAborted();
      // An unidentifiable successful tool result may contain data. Only the
      // original ledger can prove that it belongs to a different tool domain.
      if (!receipt || (receipt.callId !== callId && receipt.callId !== `tool:${callId}`))
        throw invalid();
      const toolName = receipt.tool;
      if (!isDataSourceCandidate(toolName)) continue;
      run ??= await load(ref);
      if (run.id !== ref.id) throw invalid();
      signal?.throwIfAborted();
      const operation = await resolveDataSourceOperation(run, toolName, ports.resolveOperation);
      signal?.throwIfAborted();
      if (operation === null) continue;
      if (
        !declaration ||
        declaration.tool !== toolName ||
        !receipt?.arguments ||
        !record(message.source) ||
        message.source.kind !== 'tool' ||
        message.source.callId !== callId ||
        (receipt.callId !== callId && receipt.callId !== `tool:${callId}`) ||
        !Array.isArray(message.content) ||
        message.content.some(
          (block) => !record(block) || block.type !== 'text' || typeof block.text !== 'string'
        )
      )
        throw invalid();
      const parts = message.content.map((block) => (block as { text: string }).text);
      if (
        ports.format !== 'legacy' &&
        receipt.callId === `tool:${callId}` &&
        receipt.result.encoding === 'stored-json' &&
        parts.at(-1) === `Receipt callId: ${JSON.stringify(callId)}`
      )
        parts.pop();
      const text = parts.join('');
      let args: Record<string, unknown>, output: Record<string, unknown>;
      try {
        const requestedArgs: unknown = JSON.parse(declaration.args),
          recordedArgs: unknown = JSON.parse(receipt.arguments.content);
        if (!record(requestedArgs) || !isDeepStrictEqual(requestedArgs, recordedArgs))
          throw invalid();
        if (
          receipt.arguments.encoding === 'recorded-json' &&
          declaration.args !== receipt.arguments.content
        )
          throw invalid();
        const value: unknown = JSON.parse(withoutNativeToolReceipt(receipt, callId, text)),
          original: unknown = JSON.parse(receipt.result.content);
        if (!record(value) || !record(original)) throw invalid();
        const full =
          isDeepStrictEqual(value, original) &&
          (receipt.result.encoding !== 'text' || text === receipt.result.content);
        if (!full) {
          // The preview carries no authority. Only the original declares all protected sources.
          if (
            ports.format === 'legacy' ||
            run.binding?.sessionContinuityVersion !== 1 ||
            receipt.callId !== `tool:${callId}` ||
            receipt.result.encoding !== 'stored-json' ||
            message.content.length !== 1 ||
            text !== budgetedRunResultView(receipt)
          )
            throw invalid();
        }
        args = requestedArgs;
        output = original;
      } catch {
        throw invalid();
      }
      signal?.throwIfAborted();
      const material = recordedDataResultSources(operation, args, output);
      await ports.consume(
        run,
        material.tool,
        args,
        material.sources,
        signal,
        material.evidence,
        receipt
      );
      if (
        toolName.startsWith('app.') &&
        (await resolveDataSourceOperation(run, toolName, ports.resolveOperation)) !== operation
      )
        throw new Error('data_application_source_operation_changed');
      signal?.throwIfAborted();
    }
  };
}
