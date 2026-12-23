import { join } from 'node:path';
import type { BrowserWorkflow } from '../../../composition/slots/browser.workflow.js';
import { KleinWorkflowHost } from '../host/workflow.js';
import {
  kleinAnalysisInstruction,
  kleinAnalysisPending,
  kleinAnalysisTools
} from '../host/tools.js';

const provider: BrowserWorkflow = {
  async open(db, root) {
    const workflow = new KleinWorkflowHost(db, join(root, 'mcp-workflows'));
    await workflow.initialize();
    return workflow;
  },
  async defer(run, history) {
    return kleinAnalysisPending(run.binding, await history(kleinAnalysisTools))
      ? kleinAnalysisInstruction
      : undefined;
  }
};
export default { order: 0, value: provider };
