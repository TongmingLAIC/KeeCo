import type { DriverState } from './driver.js';
import { catalogDiscoveryTools, type SessionToolRole } from '@keeco/contracts';

/** These tools inspect evidence or control execution; they do not start another work phase. */
export function isPlanWorkTool(name: string, sessionRole?: SessionToolRole): boolean {
  if (sessionRole === 'humanInput') return false;
  return ![
    'agent.plan',
    'agent.finish',
    'agent.result',
    'tools.load',
    ...catalogDiscoveryTools,
    'session.evidence.read',
    'project.process.review',
    // Saved authoring results are evidence needed to review the plan. Keep
    // this explicit: arbitrary read-only tools may still start new work.
    'agent_creator_read',
    'skill_creator_read',
    'agent_optimize_read',
    'skill_optimize_read'
  ].includes(name);
}

/** Only an explicit, valid update can acknowledge the latest work receipts. A plan read cannot. */
export function proposedPlan(state: Pick<DriverState, 'pendingTools'>): DriverState['plan'] {
  const updates = state.pendingTools.filter((tool) => tool.name === 'agent.plan');
  if (updates.length !== 1) return;
  try {
    const input: unknown = JSON.parse(updates[0]!.arguments);
    if (!input || typeof input !== 'object' || Array.isArray(input)) return;
    if (Object.keys(input).some((key) => key !== 'steps' && key !== 'changeReason')) return;
    if (
      'changeReason' in input &&
      (typeof input.changeReason !== 'string' ||
        !input.changeReason.trim() ||
        input.changeReason.trim().length > 500)
    )
      return;
    const steps = (input as { steps?: unknown }).steps;
    if (
      !Array.isArray(steps) ||
      steps.length < 1 ||
      steps.length > 50 ||
      !steps.every(
        (step) =>
          step &&
          typeof step === 'object' &&
          Object.keys(step).every((key) => ['text', 'status', 'editPaths'].includes(key)) &&
          (step.editPaths === undefined ||
            (Array.isArray(step.editPaths) &&
              step.editPaths.length > 0 &&
              step.editPaths.length <= 16 &&
              step.editPaths.every(
                (path: unknown) => typeof path === 'string' && path.length > 0 && path.length <= 512
              ))) &&
          typeof step.text === 'string' &&
          step.text.length > 0 &&
          step.text.length <= 1000 &&
          ['pending', 'in_progress', 'completed'].includes(step.status)
      ) ||
      steps.filter((step) => step.status === 'in_progress').length > 1
    )
      return;
    return steps;
  } catch {
    return;
  }
}

/** Planning is progress guidance, not an additional execution authorization gate. */
export const PLAN_PROGRESS_REMINDER =
  'Plan progress reminder: update the plan when a step changes or new evidence changes the work. Continue authorized work within the active step without repeating an unchanged plan. Mark completion only after observing successful results; a refused edit has not changed the file. agent.finish can record verified remaining steps with completedStepIndexes. The plan itself is not proof of completion.';
