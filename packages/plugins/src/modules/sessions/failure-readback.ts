import { isRecordedOfficeUseTool } from '@keeco/office/task-policy';
import { isRecordedMeetingTool } from '../meeting/tool-contract.js';
/** Shared with automatic tool-result projections. Resource-owned and derived
 * receipts cannot be treated as ordinary Run-scoped output. */
export function toolEvidenceOwner(
  tool: string
): 'run' | 'office' | 'memory' | 'meeting' | 'sessionResource' | 'readback' {
  if (tool === 'session.resource.read' || tool === 'project.material.read')
    return 'sessionResource';
  if (isRecordedOfficeUseTool(tool)) return 'office';
  if (tool === 'memory.read') return 'memory';
  if (isRecordedMeetingTool(tool)) return 'meeting';
  if (['agent.result', 'session.evidence.read'].includes(tool)) return 'readback';
  return 'run';
}

/** Failure text is diagnostic history, never successful resource evidence.
 * Resource owners whose readers require committed content cannot authorize a
 * failed receipt through that contract. Keep their original failure in context
 * until they provide a dedicated failure authorization path. */
export function toolFailureReadbackSupported(tool: string): boolean {
  return toolEvidenceOwner(tool) === 'run';
}
