import { diffChars } from 'diff';

export type WordEdit = { start: number; count: number; text: string };

function edits(base: string, text: string, backwards: boolean) {
  const reverse = (value: string) => Array.from(value).reverse().join('');
  const diff = diffChars(backwards ? reverse(base) : base, backwards ? reverse(text) : text, {
    maxEditLength: 2048
  });
  if (!diff) return;
  const changes: WordEdit[] = [];
  let offset = 0;
  let edit: WordEdit | undefined;
  for (const part of backwards ? diff.reverse() : diff) {
    if (part.added || part.removed) {
      if (!edit) {
        edit = { start: offset, count: 0, text: '' };
        changes.push(edit);
      }
      if (part.added) edit.text += backwards ? reverse(part.value) : part.value;
      else edit.count += part.count;
    } else edit = undefined;
    if (!part.added) offset += part.count;
  }
  return changes;
}

function translate(incoming: WordEdit[], changes: WordEdit[]) {
  const mapped: WordEdit[] = [];
  let offset = 0;
  let index = 0;
  for (const edit of incoming) {
    let duplicate = false;
    while (index < changes.length) {
      const other = changes[index]!;
      if (other.start === edit.start && other.count === edit.count && other.text === edit.text) {
        duplicate = true;
        break;
      }
      if (!other.count && !edit.count && other.start === edit.start) return;
      if (other.start >= edit.start + edit.count) break;
      if (other.start + other.count > edit.start) return;
      offset += Array.from(other.text).length - other.count;
      index++;
    }
    if (!duplicate) mapped.push({ ...edit, start: edit.start + offset });
  }
  return mapped;
}

export function rebaseWordEdits(base: string, incoming: string | WordEdit, current: string) {
  if (base.length + current.length > 128_000) return;
  const forward = edits(base, current, false);
  const backward = edits(base, current, true);
  const intended = typeof incoming === 'string' ? edits(base, incoming, false) : [incoming];
  if (!forward || !backward || !intended) return;
  if (
    typeof incoming === 'string' &&
    JSON.stringify(intended) !== JSON.stringify(edits(base, incoming, true))
  )
    return;
  const mapped = translate(intended, forward);
  // Repeated text can admit more than one alignment. Never choose a target by guesswork.
  if (!mapped || JSON.stringify(mapped) !== JSON.stringify(translate(intended, backward))) return;
  return mapped;
}

export function mergeWordText(base: string, incoming: string, current: string) {
  if (incoming === base || incoming === current) return current;
  if (base === current) return incoming;
  const mapped = rebaseWordEdits(base, incoming, current);
  if (!mapped) return;
  const text = Array.from(current);
  for (const edit of mapped.reverse())
    text.splice(edit.start, edit.count, ...Array.from(edit.text));
  return text.join('');
}
