/** Decode Git porcelain v1 paths, including C-quoted UTF-8 bytes. */
function decodePath(value: string) {
  if (!value.startsWith('"')) return value;
  if (!value.endsWith('"')) return null;
  const bytes: number[] = [];
  const encoder = new TextEncoder();
  const input = value.slice(1, -1);
  for (let i = 0; i < input.length; i++) {
    if (input[i] !== '\\') {
      const character = String.fromCodePoint(input.codePointAt(i)!);
      bytes.push(...encoder.encode(character));
      i += character.length - 1;
      continue;
    }
    const octal = input.slice(i + 1).match(/^[0-7]{3}/)?.[0];
    if (octal) {
      bytes.push(parseInt(octal, 8));
      i += 3;
      continue;
    }
    const escaped = input[++i];
    const character = (
      { t: '\t', n: '\n', r: '\r', b: '\b', f: '\f', v: '\v', '\\': '\\', '"': '"' } as Record<
        string,
        string
      >
    )[escaped ?? ''];
    if (character === undefined) return null;
    bytes.push(...encoder.encode(character));
  }
  return new TextDecoder().decode(new Uint8Array(bytes));
}
export function parseGitEntry(entry: string) {
  const status = entry.slice(0, 2);
  const raw = entry.slice(3);
  // Split rename arrows only outside quoted strings.
  let quoted = false,
    escaped = false,
    start = 0;
  for (let i = 0; i < raw.length; i++) {
    if (escaped) {
      escaped = false;
      continue;
    }
    if (raw[i] === '\\' && quoted) {
      escaped = true;
      continue;
    }
    if (raw[i] === '"') quoted = !quoted;
    if (!quoted && raw.slice(i, i + 4) === ' -> ') start = i + 4;
  }
  const path = decodePath(raw.slice(start));
  if (
    !path ||
    path.startsWith('/') ||
    path.split('/').some((part) => part === '..' || part === '.') ||
    [...path].some((character) => character.charCodeAt(0) < 32)
  )
    return null;
  return {
    status,
    path,
    conflicted: ['DD', 'AU', 'UD', 'UA', 'DU', 'AA', 'UU'].includes(status),
    untracked: status === '??',
    staged: ![' ', '?'].includes(status[0] ?? ' '),
    unstaged: ![' ', '?'].includes(status[1] ?? ' ')
  };
}
