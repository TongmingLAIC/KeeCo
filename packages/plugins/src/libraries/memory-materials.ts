import { memoryMaterialDigest, type MemoryMaterial } from '@keeco/memory/portable';
import { teamMethodBlocks } from './memory-methods.js';

export function isDocumentPart(source: MemoryMaterial['source']) {
  return (
    source.part === 'body' ||
    (source.resourceType === 'team' && /^(?:body|method):\d+$/.test(source.part))
  );
}

/** Keep the original slices and the document revision together so removing a method invalidates dispatch. */
export function documentMaterials(item: MemoryMaterial) {
  if (item.source.resourceType !== 'team') return [item];
  const blocks = teamMethodBlocks(item.text);
  if (!blocks.length) return [item];
  const result: MemoryMaterial[] = [];
  function add(start: number, end: number, method = false) {
    const text = item.text.slice(start, end);
    if (!text.trim()) return;
    result.push({
      ...item,
      text,
      label: method ? '团队工作方法' : item.label,
      source: {
        ...item.source,
        part: (method ? 'method:' : 'body:') + start,
        digest: memoryMaterialDigest(text)
      }
    });
  }
  let offset = 0;
  for (const block of blocks) {
    add(offset, block.start);
    add(block.start, block.end, true);
    offset = block.end;
  }
  add(offset, item.text.length);
  return result;
}
