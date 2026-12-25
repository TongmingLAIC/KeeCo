import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import { record, type RecordValue } from '@keeco/shared/pluginUI/callValues';
import { callPresenters } from '../plugins/sessionCalls';

export const isOpaqueToolName = (name: string) =>
  /^(?:(?:app|plugin)\.)?(?:[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}|[a-f0-9]{20,})$/i.test(
    name
  );

export function mcpCallLabel(
  tool: string | undefined,
  receipt: RecordValue | undefined,
  operation: string | undefined,
  language: string
): string | undefined {
  const pinnedOperation = record(receipt?.capability)?.operation;
  const pinned = typeof pinnedOperation === 'string' ? pinnedOperation.trim() : undefined;
  const alias = tool ? callPresenters.mcpAlias(tool, pinned, language) : undefined;
  const direct = !!alias || tool?.startsWith('mcp.');
  const wrapped = /^plugin\.plugin-[a-f0-9]{40}$/.test(tool ?? '');
  const provider = record(record(receipt?.plugin)?.provider);
  if (!direct && !wrapped && provider?.protocol !== 'mcp') return undefined;

  if (alias?.label) return alias.label;
  const method = pinned ?? (direct ? alias?.operation : operation)?.trim();
  if (!method || isOpaqueToolName(method)) return interfaceCopy('调用工具', {}, language);
  return (
    method
      .replace(/[._-]+/g, ' ')
      .trim()
      .slice(0, 100) || interfaceCopy('调用工具', {}, language)
  );
}

export function mcpOutcome(value: RecordValue | undefined): RecordValue | undefined {
  // The bridge owns these fields. The nested result belongs to the called tool.
  return typeof value?.intentId === 'string' &&
    typeof value.state === 'string' &&
    Number.isSafeInteger(value.sendAttempts) &&
    Array.isArray(value.wireRequestIds)
    ? value
    : undefined;
}

export function mcpOutput(value: unknown): unknown {
  const result = record(value);
  if (!Array.isArray(result?.content)) return value ?? undefined;
  if (result.structuredContent != null) return result.structuredContent;
  const content = result.content;
  if (!content.length) return undefined;
  const text = content.map((part) => {
    const block = record(part);
    return block?.type === 'text' && typeof block.text === 'string' ? block.text : undefined;
  });
  return text.every((part) => part !== undefined) ? text.join('\n') : content;
}
