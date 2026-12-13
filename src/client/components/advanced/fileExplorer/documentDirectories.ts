import type { ExplorerEntry } from './directoryEntries';

export function documentDirectories(files: readonly ExplorerEntry[]) {
  const directories = new Map<string, ExplorerEntry[]>([['', []]]);
  for (const file of files) {
    let parent = '';
    const parts = file.key.split('/');
    for (const name of parts.slice(0, -1)) {
      const path = parent ? `${parent}/${name}` : name;
      if (!directories.has(path)) {
        directories.get(parent)!.push({ key: path, name, folder: true });
        directories.set(path, []);
      }
      parent = path;
    }
    directories.get(parent)!.push(file);
  }
  return directories;
}

export function documentDirectoryPath(directory: string): ExplorerEntry[] {
  const parts = directory ? directory.split('/') : [];
  return parts.map((name, index) => ({
    key: parts.slice(0, index + 1).join('/'),
    name,
    folder: true
  }));
}
