import type { NativeModelCall } from '@keeco/model-gateway';
import type { RunRecord } from '@keeco/agent-runtime';
import type { ModelMediaRequest } from './media-operations.js';
import type { BuiltinToolContribution } from '../../modules/types.js';
export interface ModelToolOwners {
  call: NativeModelCall;
  media?(
    run: RunRecord,
    input: ModelMediaRequest,
    signal?: AbortSignal,
    dispatch?: Parameters<BuiltinToolContribution['run']>[3]
  ): Promise<Record<string, unknown>>;
}
