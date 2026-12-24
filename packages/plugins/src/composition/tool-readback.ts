import contributions from './bindings/tool.readback.js';

export interface ToolReadback {
  tools: readonly string[];
  applies(tool: string, encodedArguments?: string): boolean;
  defaultCharacters: number;
  maxCharacters: number;
}

const pages = new Map<string, ToolReadback>();
const entries: readonly ToolReadback[] = contributions;
for (const entry of entries) {
  if (
    !Number.isSafeInteger(entry.defaultCharacters) ||
    entry.defaultCharacters < 1 ||
    !Number.isSafeInteger(entry.maxCharacters) ||
    entry.maxCharacters < entry.defaultCharacters
  )
    throw new Error('Invalid readback limits');
  for (const tool of entry.tools) {
    if (pages.has(tool)) throw new Error('Duplicate tool readback: ' + tool);
    pages.set(tool, entry);
  }
}
export const toolReadback = (tool: string) => pages.get(tool);
