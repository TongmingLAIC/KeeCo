import { OFFICE_USE_CAPABILITY, officeToolOperation } from '@keeco/office/task-policy';
import type { ToolReadback } from '../../../composition/tool-readback.js';

export function catalog(tool: string, args: unknown) {
  const operation = officeToolOperation(
    tool,
    args && typeof args === 'object' && !Array.isArray(args)
      ? (args as Record<string, unknown>)
      : {}
  );
  return operation === 'listthemes' || operation === 'listtemplates';
}

export const defaultCharacters = 768;
const value: ToolReadback = {
  tools: [OFFICE_USE_CAPABILITY, 'office.listthemes', 'office.listtemplates'],
  defaultCharacters,
  maxCharacters: 1536,
  applies(tool, encodedArguments) {
    if (tool !== OFFICE_USE_CAPABILITY) return true;
    try {
      return catalog(tool, JSON.parse(encodedArguments ?? '{}'));
    } catch {
      return false;
    }
  }
};

export default { order: 0, value };
