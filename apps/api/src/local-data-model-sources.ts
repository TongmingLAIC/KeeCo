import {
  withoutNativeToolReceipt,
  type ExecutionBinding,
  type RunStore,
  type RunRecord,
  type RunToolEvidence
} from '@keeco/agent-runtime';
import { budgetedRunResultView } from '@keeco/execution-plane';
import {
  DATA_APPLICATION_PERMISSIONS,
  type DataApplicationPermission as DataChatTool
} from '@keeco/plugins/composition/libraries/analysis/application';
import type {
  DataModelSourcePorts,
  DataSourceOperationResolver
} from '@keeco/plugins/composition/libraries/analysis/ports';
export type {
  DataModelSourcePorts,
  DataSourceOperationResolver
} from '@keeco/plugins/composition/libraries/analysis/ports';
const dataOperations = new Set<string>(DATA_APPLICATION_PERMISSIONS);
import { isDeepStrictEqual } from 'node:util';
import { legacyDataMessages } from './local-data-legacy-messages.js';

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
    if (!dataOperations.has(operation))
      throw new Error('data_application_source_operation_invalid');
    return operation;
  }
  if (!capability.startsWith('data.')) return null;
  if (!dataOperations.has(capability)) throw new Error('data_model_source_provenance_unavailable');
  return capability as DataChatTool;
}
const record = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);
const invalid = () => new Error('data_model_evidence_invalid');
import { recordedDataResultSources } from '@keeco/plugins/composition/libraries/analysis/recorded';
export { recordedDataResultSources } from '@keeco/plugins/composition/libraries/analysis/recorded';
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
  // A recorded receipt never changes its tool, so a call proven to carry no data source
  // stays outside this check. Calls that can carry one are read and authorized every time.
  const unrelated = new Map<string, Set<string>>();
  return async (ref: Ref, messages: readonly unknown[], signal?: AbortSignal): Promise<void> => {
    signal?.throwIfAborted();
    let settled = unrelated.get(ref.id);
    if (!settled) {
      if (unrelated.size >= 64) unrelated.delete(unrelated.keys().next().value!);
      unrelated.set(ref.id, (settled = new Set()));
    }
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
      if (settled.has(callId)) continue;
      const declaration = calls.get(callId);
      // Ask the original run ledger even if a projected history omitted its call.
      const receipt = await ports.readToolEvidence(ref.id, callId);
      signal?.throwIfAborted();
      // An unidentifiable successful tool result may contain data. Only the
      // original ledger can prove that it belongs to a different tool domain.
      if (!receipt || (receipt.callId !== callId && receipt.callId !== `tool:${callId}`))
        throw invalid();
      const toolName = receipt.tool;
      if (!isDataSourceCandidate(toolName)) {
        settled.add(callId);
        continue;
      }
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

/** A result of the run itself, read again. A result that is not Data's needs nothing from Data. */
export function createDataRunResultAuthorizer<Run extends ModelSourceRun>(
  ports: DataModelSourcePorts<Run>
) {
  return async (run: Run, receipt: RunToolEvidence, signal?: AbortSignal): Promise<void> => {
    signal?.throwIfAborted();
    const operation = await resolveDataSourceOperation(run, receipt.tool, ports.resolveOperation);
    if (operation === null) return;
    if (!receipt.arguments) throw invalid();
    let args: unknown, output: unknown;
    try {
      args = JSON.parse(receipt.arguments.content);
      output = JSON.parse(receipt.result.content);
    } catch {
      throw invalid();
    }
    if (!record(args) || !record(output)) throw invalid();
    const { tool, sources, evidence } = recordedDataResultSources(operation, args, output);
    await ports.consume(run, tool, args, sources, signal, evidence, receipt);
    if ((await resolveDataSourceOperation(run, receipt.tool, ports.resolveOperation)) !== operation)
      throw new Error('data_application_source_operation_changed');
    signal?.throwIfAborted();
  };
}

/** Without the owner, still authenticate every tool receipt. Only unrelated
 * results may pass. App receipts require their original owner's resolver. */
export function unmountedSourceValidators(store: () => RunStore | undefined) {
  const ports: DataModelSourcePorts<RunRecord> = {
    readToolEvidence: (runId, callId) => {
      const runs = store();
      if (!runs?.readToolEvidence) throw new Error('data_model_evidence_unavailable');
      return runs.readToolEvidence(runId, callId);
    },
    consume: async () => {
      throw new Error('data_application_authority_required');
    }
  };
  return {
    native: createNativeDataModelSourceValidator(ports),
    legacy: createLocalDataModelSourceValidator({
      ...ports,
      format: 'legacy',
      listCalls: (...args) => {
        const runs = store();
        if (!runs) throw new Error('data_model_evidence_unavailable');
        return runs.listCalls(...args);
      }
    })
  };
}
