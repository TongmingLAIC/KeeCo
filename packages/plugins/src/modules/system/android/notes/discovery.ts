export const notes = /备忘录|记事本|笔记(?!本电脑)|\b(?:notes?|notepad|memos?)\b/iu;
export function noteDraft(part: string) {
  if (!notes.test(part) || /苹果|iPhone|iOS|Apple|已有|旧笔记|追加|\bexisting\b/iu.test(part))
    return false;
  return /(?:打开|调起|进入|起草|预填).{0,16}(?:备忘录|记事本|笔记)|(?:备忘录|记事本|笔记).{0,6}(?:草稿|自己保存)|\b(?:open|draft|prefill)\b.{0,40}\b(?:notes?|memo|notepad)\b/iu.test(
    part
  );
}
