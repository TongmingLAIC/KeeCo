import { validNativeModelEntry, type CallCorrelationRecord } from '@keeco/harness';
import {
  memoryMaterialDigest,
  parseResourceMemoryMaterials
} from '@keeco/plugins/memory/materials';

// Before verifying the full request, inspect only its own JSON data properties.
function field(value: unknown, key: string | number): unknown {
  if (!value || typeof value !== 'object' || Array.isArray(value) !== (typeof key === 'number'))
    return;
  const property = Object.getOwnPropertyDescriptor(value, key);
  if (property && (!property.enumerable || !('value' in property)))
    throw new Error('memory_call_invalid');
  return property?.value;
}

function unique(list: unknown, key: string, expected: string): unknown {
  if (!Array.isArray(list)) return;
  let match: unknown;
  for (let index = 0; index < list.length; index++) {
    const item = field(list, index);
    if (field(item, key) !== expected) continue;
    if (match) return;
    match = item;
  }
  return match;
}

/** Presence only. Source names and text stay behind the memory inspection authorization. */
export function hasEnteredMemory(
  call: CallCorrelationRecord,
  scope: { tenantId: string; sessionId: string; userId?: string }
): boolean {
  try {
    if (!scope.userId || field(call, 'kind') !== 'model') return false;
    const input = field(call, 'modelInput');
    if (field(field(input, 'entry'), 'phase') !== 'entered') return false;
    const evidence = field(field(input, 'request'), 'contextEvidence');
    const assembly = unique(evidence, 'kind', 'keeco.references');
    const references = field(field(assembly, 'value'), 'references');
    const entry = unique(references, 'id', 'keeco.core-memory');
    const content = field(entry, 'content');
    if (
      typeof content !== 'string' ||
      !content ||
      memoryMaterialDigest(content) !== field(entry, 'digest')
    )
      return false;
    const memory = parseResourceMemoryMaterials(JSON.parse(content));
    return (
      memory.scope.tenantId === scope.tenantId &&
      memory.scope.sessionId === scope.sessionId &&
      memory.scope.userId === scope.userId &&
      memory.materials.some((material) => !!material.text.trim()) &&
      validNativeModelEntry(input) &&
      input.entry.phase === 'entered'
    );
  } catch {
    return false;
  }
}
