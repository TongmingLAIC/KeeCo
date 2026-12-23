import type { Contribution } from '@keeco/shared/pluginUI/discovery';
import type { ExecutionHooks } from '@keeco/shared/pluginUI/sessionExecutions';
import * as executions from '../hooks/executions';

export default { value: executions } satisfies Contribution<ExecutionHooks>;
