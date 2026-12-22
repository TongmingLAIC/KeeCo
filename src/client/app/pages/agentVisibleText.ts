// Some chat-compatible providers put a leading reasoning block in content.
// This is a display projection only: keep the original response in storage
// and model history, including the reasoning needed for later tool turns.
export function agentVisibleText(text: string, streaming = false): string {
  let remaining = text;
  while (true) {
    const start = remaining.trimStart();
    if (streaming && start.length <= 7 && start && '<think>'.startsWith(start.toLowerCase()))
      return '';
    if (!/^<think>/iu.test(start)) return remaining;
    const end = foldedIndexOf(start, '</think>', 7);
    if (end < 0) return '';
    remaining = start.slice(end + 8).trimStart();
  }
}

function foldedIndexOf(text: string, needle: string, from = 0): number {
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
