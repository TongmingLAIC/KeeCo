/** Merge independent edits against their actual shared base, not a row version. */
export function mergeTextDraft(
  base: string,
  draft: string,
  current: string
): { text: string; conflict: false } | { text: string; conflict: true } {
  if (draft === base || draft === current) return { text: current, conflict: false };
  if (current === base) return { text: draft, conflict: false };
  const change = (value: string) => {
    let start = 0;
    while (start < base.length && start < value.length && base[start] === value[start]) start++;
    let end = base.length;
    let valueEnd = value.length;
    while (end > start && valueEnd > start && base[end - 1] === value[valueEnd - 1]) {
      end--;
      valueEnd--;
    }
    return { start, end, value: value.slice(start, valueEnd) };
  };
  const mine = change(draft);
  const theirs = change(current);
  const concurrentInsertion =
    mine.start === theirs.start && mine.start === mine.end && theirs.start === theirs.end;
  if (concurrentInsertion || (mine.start < theirs.end && theirs.start < mine.end)) {
    return { text: draft, conflict: true };
  }
  const [first, second] = [mine, theirs].sort((a, b) => a.start - b.start || a.end - b.end);
  return {
    text:
      base.slice(0, first.start) +
      first.value +
      base.slice(first.end, second.start) +
      second.value +
      base.slice(second.end),
    conflict: false
  };
}
