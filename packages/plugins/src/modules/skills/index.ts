import {
  createCreatorNativeTools,
  type CreatorMcpOptions
} from '../../libraries/authoring/creator.js';
import {
  createOptimizationNativeTools,
  type OptimizationHost
} from '../../libraries/authoring/optimization.js';
import type { BuiltinToolContribution } from '../types.js';
import { skillTools, type SkillToolsHost } from './tools.js';

/**
 * Skills: verified instruction reads and the skills administration surface,
 * plus the `skill_creator_*` and `skill_optimize_*` drafts bound to this
 * module's registry commands.
 */

export * from './tools.js';
export * from './providers.js';

/** Registry commands whose creator drafts this module owns. */
export const SKILL_CREATOR_COMMANDS = ['skill-creator'] as const;
/** Registry strategies whose optimization jobs this module owns. */
export const SKILL_OPTIMIZE_COMMANDS = ['skill-optimize'] as const;

export function createSkillTools(host: SkillToolsHost): BuiltinToolContribution[] {
  return skillTools(host);
}

export function skillCreatorTools(options: CreatorMcpOptions): BuiltinToolContribution[] {
  return createCreatorNativeTools(options, SKILL_CREATOR_COMMANDS);
}

export function skillOptimizerTools(host: OptimizationHost): BuiltinToolContribution[] {
  return createOptimizationNativeTools(host, SKILL_OPTIMIZE_COMMANDS);
}

export * from '@keeco/skills';
