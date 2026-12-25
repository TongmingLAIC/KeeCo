export function nativeToolResultJson(content: string | readonly { text?: string }[]): string;
export interface CallableTool {
  type: 'function';
  function: { name: string; description: string; parameters: Record<string, unknown> };
}
export function callableTools(body: { tools?: unknown; messages?: unknown }): CallableTool[];
export function callableToolNames(body: { tools?: unknown; messages?: unknown }): string[];
export function callsOf(body: { messages?: unknown }): { name: string; arguments: string }[];
