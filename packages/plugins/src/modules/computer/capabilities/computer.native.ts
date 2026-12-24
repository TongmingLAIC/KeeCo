import type { WebNativeToolSpec } from '../../../composition/slots/web.native.js';
import { COMPUTER_TOOL_WHITELIST } from '../tools.js';

/** computer.* whitelist → native tool specs (sideEffect vocabulary mapping). */
export function computerNativeToolSpecs(): readonly WebNativeToolSpec[] {
  return COMPUTER_TOOL_WHITELIST.map((tool) => ({
    id: tool.id,
    description: tool.description,
    schema: tool.schema as Record<string, unknown>,
    sideEffect: tool.sideEffect === 'read' ? 'none' : 'external-unknown'
  }));
}
