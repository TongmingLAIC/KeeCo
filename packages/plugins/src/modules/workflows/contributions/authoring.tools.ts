import type { AuthoringTools } from '../../../composition/slots/authoring.tools.js';
import { workflowAuthoringTools, type WorkflowAuthoringHost } from '../tools.js';

declare module '../../../composition/slots/authoring.tools.js' {
  interface AuthoringToolHost {
    workflows?: WorkflowAuthoringHost['workflows'];
  }
}
const tools: AuthoringTools = ({ actor, workflows }) =>
  workflows
    ? workflowAuthoringTools({
        workflows,
        actor,
        canAccess: (who, workflow) => workflow.createdBy === who.actor
      })
    : [];
export default { order: 0, value: tools };
