import { recordedResultOwner } from '../../composition/recorded-results.js';

/** Shared with automatic tool-result projections. Resource-owned and derived
 * receipts cannot be treated as ordinary Run-scoped output. */
export function toolEvidenceOwner(tool: string): string {
  if (tool === 'agent.executePlan') return 'sessionPlan';
  if (tool === 'session.resource.read' || tool === 'project.material.read')
    return 'sessionResource';
  if (['agent.result', 'session.evidence.read'].includes(tool)) return 'readback';
  return recordedResultOwner(tool)?.kind ?? 'run';
}

/** Failure text is diagnostic history, never successful resource evidence.
 * Resource owners whose readers require committed content cannot authorize a
 * failed receipt through that contract. Keep their original failure in context
 * until they provide a dedicated failure authorization path. */
export function toolFailureReadbackSupported(tool: string): boolean {
  return toolEvidenceOwner(tool) === 'run';
}
