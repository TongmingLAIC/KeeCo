import type { AgentReferenceRequest } from './context-references.js';
import type { DriverTranscriptEntry } from './messages.js';

/** Source checks are independent of selection/compression and never modify model input. */
export interface AgentInputRequest extends AgentReferenceRequest {
  readonly transcript: readonly DriverTranscriptEntry[];
  readonly sessionContinuityVersion?: 1;
}
export interface AgentInputValidatorIdentity {
  readonly id: string;
  readonly version: string;
}
export interface AgentInputValidation {
  validateInput?(
    request: AgentInputRequest,
    required?: readonly AgentInputValidatorIdentity[]
  ): Promise<readonly AgentInputValidatorIdentity[]>;
}
