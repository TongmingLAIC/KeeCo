import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import { record, type RecordValue } from '@keeco/shared/pluginUI/callValues';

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
  const memoryOperation = /^linkeemem_([a-z0-9_-]{1,33})_[a-f0-9]{20}$/i.exec(tool ?? '')?.[1];
  const direct = Boolean(memoryOperation) || tool?.startsWith('mcp.');
  const wrapped = /^plugin\.plugin-[a-f0-9]{40}$/.test(tool ?? '');
  const provider = record(record(receipt?.plugin)?.provider);
  if (!direct && !wrapped && provider?.protocol !== 'mcp') return undefined;

  const pinnedOperation = record(receipt?.capability)?.operation;
  const method = (
    typeof pinnedOperation === 'string' ? pinnedOperation : direct ? memoryOperation : operation
  )?.trim();
  if (memoryOperation && method === 'memory_save') return interfaceCopy('保存记忆', {}, language);
  if (memoryOperation && method === 'memory_recall') return interfaceCopy('读取记忆', {}, language);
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
