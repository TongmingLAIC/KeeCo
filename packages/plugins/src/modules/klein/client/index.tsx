import type { Plugin } from '@keeco/cordis';
import { isWorkflowCall } from './workflowCardModel';

/** Browser-only entry: the workflow card below calls of the plugins Klein compiles. */
export function createKleinUIPlugin(): Plugin.Object {
  return {
    name: 'keeco-klein-ui',
    inject: ['slots'],
    apply(ctx) {
      ctx.slots.register(
        { name: 'session.call', id: 'keeco.klein.workflow', matches: isWorkflowCall },
        async () => (await import('./WorkflowCallCard')).default
      );
    }
  };
}
