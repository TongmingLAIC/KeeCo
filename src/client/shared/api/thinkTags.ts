export interface ThinkTagSplitResult {
  content: string;
  reasoning: string;
}

const OPEN_TAG = '<think>';
const CLOSE_TAG = '</think>';

function indexOfTag(value: string, tag: string) {
  const lowered = value.toLowerCase();
  const at = lowered.indexOf(tag);
  if (at < 0 || lowered.length === value.length) return at;
  return originalIndex(value, at);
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

function partialTagSuffixLength(value: string, tag: string) {
  const lower = value.toLowerCase();
  const max = Math.min(tag.length - 1, lower.length);
  for (let length = max; length > 0; length -= 1) {
    if (lower.endsWith(tag.slice(0, length))) return length;
  }
  return 0;
}

export function createThinkTagSplitter() {
  let buffer = '';
  let insideThink = false;

  const consume = (flush: boolean): ThinkTagSplitResult => {
    let content = '';
    let reasoning = '';

    for (;;) {
      const tag = insideThink ? CLOSE_TAG : OPEN_TAG;
      const tagIndex = indexOfTag(buffer, tag);
      if (tagIndex >= 0) {
        const before = buffer.slice(0, tagIndex);
        if (insideThink) {
          reasoning += before;
        } else {
          content += before;
        }
        buffer = buffer.slice(tagIndex + tag.length);
        insideThink = !insideThink;
        continue;
      }

      if (flush) {
        if (insideThink) {
          reasoning += buffer;
        } else {
          content += buffer;
        }
        buffer = '';
        break;
      }

      const keepLength = partialTagSuffixLength(buffer, tag);
      const ready = buffer.slice(0, buffer.length - keepLength);
      if (insideThink) {
        reasoning += ready;
      } else {
        content += ready;
      }
      buffer = buffer.slice(buffer.length - keepLength);
      break;
    }

    return { content, reasoning };
  };

  return {
    push(delta: string): ThinkTagSplitResult {
      if (!delta) return { content: '', reasoning: '' };
      buffer += delta;
      return consume(false);
    },
    flush(): ThinkTagSplitResult {
      return consume(true);
    }
  };
}

export function splitThinkTaggedContent(value: string): ThinkTagSplitResult {
  const splitter = createThinkTagSplitter();
  const first = splitter.push(value);
  const last = splitter.flush();
  return {
    content: `${first.content}${last.content}`,
    reasoning: `${first.reasoning}${last.reasoning}`
  };
}
