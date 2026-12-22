/** Index of `needle` in `text` after `toLowerCase`, measured in the original string. */
export function foldedIndexOf(text: string, needle: string, from = 0): number {
  const lowered = text.toLowerCase();
  if (lowered.length === text.length) return lowered.indexOf(needle, from);
  const at = lowered.indexOf(needle, foldedOffset(text, from));
  return at < 0 ? -1 : originalIndex(text, at);
}

function foldedOffset(text: string, original: number): number {
  let foldedAt = 0;
  for (let index = 0; index < original && index < text.length;) {
    const size = text.codePointAt(index)! > 0xffff ? 2 : 1;
    if (index + size > original) break;
    foldedAt += text.slice(index, index + size).toLowerCase().length;
    index += size;
  }
  return foldedAt;
}

function originalIndex(text: string, foldedIndex: number): number {
  let foldedAt = 0;
  for (let index = 0; index < text.length;) {
    const size = text.codePointAt(index)! > 0xffff ? 2 : 1;
    const lower = text.slice(index, index + size).toLowerCase();
    if (foldedIndex < foldedAt + lower.length) return index;
    foldedAt += lower.length;
    index += size;
  }
  return text.length;
}
