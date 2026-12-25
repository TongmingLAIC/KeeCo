export { sectionsWithoutWithheld, sessionToolEvidence, type WithheldHistory } from './context.js';

/** A locator is not a grant. Only derive these from the server-sealed snapshot. */
export interface SessionToolEvidence {
  readonly reference: string;
  readonly digest: string;
  readonly runId: string;
  readonly callId: string;
  readonly toolCallId: string;
  readonly tool: string;
  readonly arguments: string;
  readonly content: string;
}
