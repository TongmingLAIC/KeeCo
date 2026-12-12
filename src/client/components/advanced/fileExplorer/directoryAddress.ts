export function directoryAddressPath(value: string) {
  const path = value.trim().replace(/^cd\s+(?:\/d\s+)?/i, '');
  const quote = path[0];
  const unquoted =
    (quote === '"' || quote === "'") && path.length > 1 && path.endsWith(quote)
      ? path.slice(1, -1)
      : path;
  return unquoted.replaceAll('\\', '/');
}

export function directoryAddressParts(path: string, current: readonly string[] = []) {
  const parts = path.startsWith('/') ? [] : [...current];
  for (const part of path.split('/')) {
    if (part === '..') parts.pop();
    else if (part && part !== '.') parts.push(part);
  }
  return parts;
}

export function absoluteDirectoryAddress(path: string) {
  const volume = path.match(/^(?:[a-z]:(?=\/|$)|\/\/[^/]+\/[^/]+)/i)?.[0];
  if (!volume && !path.startsWith('/')) return undefined;
  const parts = directoryAddressParts(path.slice(volume?.length ?? 0));
  return `${volume ?? ''}/${parts.join('/')}`;
}
