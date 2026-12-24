/** OPC relationship paths: forward-slash package names, never host filesystem paths. */
function normalize(path: string): string {
  const absolute = path.startsWith('/');
  const result: string[] = [];
  for (const part of path.split('/')) {
    if (!part || part === '.') continue;
    if (part === '..' && result.length && result.at(-1) !== '..') result.pop();
    else if (part !== '..' || !absolute) result.push(part);
  }
  const value = `${absolute ? '/' : ''}${result.join('/')}` || '.';
  return path.endsWith('/') && value !== '/' && value !== '.' ? `${value}/` : value;
}
export const packagePath = {
  normalize,
  join: (...parts: string[]) => normalize(parts.filter(Boolean).join('/')),
  basename: (path: string) => path.replace(/\/+$/, '').split('/').at(-1) ?? '',
  relative(from: string, to: string): string {
    const a = normalize(from)
      .split('/')
      .filter((part) => part && part !== '.');
    const b = normalize(to)
      .split('/')
      .filter((part) => part && part !== '.');
    while (a.length && b.length && a[0] === b[0]) {
      a.shift();
      b.shift();
    }
    return [...a.map(() => '..'), ...b].join('/');
  }
};
