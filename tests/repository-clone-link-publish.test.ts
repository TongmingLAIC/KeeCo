import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  readlink,
  realpath,
  rm,
  symlink,
  writeFile
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { copyExclusive } from '@keeco/execution-plane';

// The staging side of file links is fabricated: this host refuses symlink
// creation outright, so file-link entries (and explicit 'file' links) are
// mocked while junctions and every real byte stay on the actual filesystem.
const fakeFileLinks = vi.hoisted(() => new Map<string, string>());
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  const refused = Object.assign(new Error('mock: no symlink privilege'), { code: 'EPERM' });
  return {
    ...actual,
    lstat: async (path: Parameters<typeof actual.lstat>[0]) => {
      if (fakeFileLinks.has(String(path)))
        return {
          isSymbolicLink: () => true,
          isDirectory: () => false,
          isFile: () => false,
          mode: 0o777
        } as Awaited<ReturnType<typeof actual.lstat>>;
      return actual.lstat(path);
    },
    readlink: async (path: Parameters<typeof actual.readlink>[0]) =>
      fakeFileLinks.get(String(path)) ?? actual.readlink(path),
    symlink: (target: string, path: string, type?: Parameters<typeof actual.symlink>[2]) =>
      type === 'file' ? Promise.reject(refused) : actual.symlink(target, path, type)
  };
});

const roots: string[] = [];
afterEach(async () => {
  fakeFileLinks.clear();
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});
const signal = new AbortController().signal;

async function makeTree() {
  const root = await mkdtemp(join(tmpdir(), 'keeco-clone-publish-'));
  roots.push(root);
  const staging = join(root, 'staging');
  const destination = join(root, 'destination');
  await mkdir(staging);
  await mkdir(destination);
  await writeFile(join(staging, 'inside.txt'), 'inside content');
  await mkdir(join(staging, 'subdir'));
  await mkdir(join(root, 'outside-dir'));
  await writeFile(join(root, 'outside.txt'), 'outside');
  return { root, staging, destination };
}

describe('repository clone link publishing', () => {
  it.skipIf(process.platform !== 'win32')(
    'publishes an in-repo directory link as a junction without privilege',
    async () => {
      const { staging, destination } = await makeTree();
      await symlink(join(staging, 'subdir'), join(staging, 'dirlink'), 'junction');
      await copyExclusive(
        join(staging, 'dirlink'),
        join(destination, 'dirlink'),
        staging,
        signal,
        'win32'
      );
      expect(await readlink(join(destination, 'dirlink'))).toBe(join(staging, 'subdir'));
      expect(await realpath(join(destination, 'dirlink'))).toBe(
        await realpath(join(staging, 'subdir'))
      );
    }
  );

  it.skipIf(process.platform !== 'win32')(
    'keeps the git plain-text representation for a file link outside the repository',
    async () => {
      const { staging, destination } = await makeTree();
      fakeFileLinks.set(join(staging, 'link'), '../outside.txt');
      await copyExclusive(
        join(staging, 'link'),
        join(destination, 'link'),
        staging,
        signal,
        'win32'
      );
      expect(await readFile(join(destination, 'link'), 'utf8')).toBe('../outside.txt');
      expect(await readdir(destination)).toEqual(['link']);
    }
  );

  it.skipIf(process.platform !== 'win32')(
    'falls back to a dereferenced copy for an in-repo file link when links are refused',
    async () => {
      const { staging, destination } = await makeTree();
      fakeFileLinks.set(join(staging, 'link'), 'inside.txt');
      await copyExclusive(
        join(staging, 'link'),
        join(destination, 'link'),
        staging,
        signal,
        'win32'
      );
      expect(await readFile(join(destination, 'link'), 'utf8')).toBe('inside content');
    }
  );

  it.skipIf(process.platform === 'win32')(
    'keeps plain symlinks on Unix hosts exactly as the clone checked them out',
    async () => {
      const { staging, destination } = await makeTree();
      fakeFileLinks.set(join(staging, 'link'), '../outside.txt');
      await copyExclusive(
        join(staging, 'link'),
        join(destination, 'link'),
        staging,
        signal,
        'linux'
      );
      expect(await readlink(join(destination, 'link'))).toBe('../outside.txt');
    }
  );

  it.skipIf(process.platform !== 'win32')(
    'refuses an escaping directory link on Windows without privilege',
    async () => {
      const { root, staging, destination } = await makeTree();
      await symlink(join(root, 'outside-dir'), join(staging, 'escape'), 'junction');
      await expect(
        copyExclusive(
          join(staging, 'escape'),
          join(destination, 'escape'),
          staging,
          signal,
          'win32'
        )
      ).rejects.toThrow('指向目录外的链接');
      expect(await readdir(destination)).toEqual([]);
    }
  );

  it.skipIf(process.platform !== 'win32')(
    'maps an exclusive-creation clash on the fallback copy to a target change',
    async () => {
      const { staging, destination } = await makeTree();
      await writeFile(join(destination, 'link'), 'concurrent');
      fakeFileLinks.set(join(staging, 'link'), 'inside.txt');
      await expect(
        copyExclusive(join(staging, 'link'), join(destination, 'link'), staging, signal, 'win32')
      ).rejects.toThrow('其他内容');
      expect(await readFile(join(destination, 'link'), 'utf8')).toBe('concurrent');
    }
  );
});
