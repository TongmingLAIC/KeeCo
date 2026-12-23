import { AgentPlatformError } from './types.js';

/**
 * Workflow capability authorization mode. Port of the legacy
 * `WorkflowCapabilityAuthorizationModeController`: a process-level control
 * plane for the runtime boundary. The deployment supplies the initial value
 * (validated YAML `workflowRuntime.authorizationMode`); an authorized operator
 * may change it for later node executions without rebuilding published
 * workflows. It is deliberately NOT part of a workflow draft — authored
 * content must never downgrade its own protection level. The development-only
 * disabled mode stays deployment-owned and is unreachable from this surface.
 */

export const WORKFLOW_AUTHORIZATION_MODES = ['observe', 'enforce'] as const;
export type WorkflowAuthorizationMode = (typeof WORKFLOW_AUTHORIZATION_MODES)[number];

export const normalizeWorkflowAuthorizationMode = (value: string): WorkflowAuthorizationMode => {
  const normalized = value.trim().toLowerCase();
  return normalized === 'enforce' ? 'enforce' : 'observe';
};

export class WorkflowAuthorizationModeController {
  private mode: WorkflowAuthorizationMode;

  constructor(initial: string = 'observe') {
    this.mode = normalizeWorkflowAuthorizationMode(initial);
  }

  current(): WorkflowAuthorizationMode {
    return this.mode;
  }

  /** Operator-facing set: only observe/enforce; anything else fails closed. */
  set(mode: string): WorkflowAuthorizationMode {
    const normalized = mode.trim().toLowerCase();
    if (normalized !== 'observe' && normalized !== 'enforce') {
      throw new AgentPlatformError(
        'workflow_authorization_mode_invalid',
        'Workflow authorization mode must be observe or enforce.'
      );
    }
    this.mode = normalized;
    return this.mode;
  }
}
