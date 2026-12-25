import { mkdir, mkdtemp, readlink, realpath, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  directoryLinkType,
  linkSetupGuidance,
  normalizeStoredLinkTarget
} from '@keeco/plugin-platform/platform-links';

const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

describe('directoryLinkType', () => {
  it('prefers junctions on Windows and plain directory symlinks elsewhere', () => {
    expect(directoryLinkType('win32')).toBe('junction');
    expect(directoryLinkType('linux')).toBe('dir');
    expect(directoryLinkType('darwin')).toBe('dir');
    expect(directoryLinkType()).toBe(process.platform === 'win32' ? 'junction' : 'dir');
  });
});

describe('linkSetupGuidance', () => {
  it('maps a refused link creation to a user-executable action', () => {
    const refused = Object.assign(new Error('operation not permitted'), { code: 'EPERM' });
    expect(linkSetupGuidance(refused)).toContain('开发者模式');
    expect(linkSetupGuidance(refused, 'junction')).toContain('NTFS');
    expect(linkSetupGuidance(Object.assign(new Error('no entry'), { code: 'ENOENT' }))).toBeNull();
    expect(linkSetupGuidance(new Error('plain failure'))).toBeNull();
  });
});

describe('normalizeStoredLinkTarget', () => {
  it('strips the volume prefix some junctions report', () => {
    expect(normalizeStoredLinkTarget('\\\\?\\D:\\data\\skill')).toBe('D:\\data\\skill');
    expect(normalizeStoredLinkTarget('D:\\data\\skill')).toBe('D:\\data\\skill');
  });
});

describe.skipIf(process.platform !== 'win32')('junction links on the real filesystem', () => {
  it('creates without privilege and reads the stored target back verbatim', async () => {
    const root = await mkdtemp(join(tmpdir(), 'keeco-junction-'));
    roots.push(root);
    const target = join(root, 'materialized', 'skill');
    await mkdir(target, { recursive: true });
    const link = join(root, 'link');
    await symlink(target, link, directoryLinkType());
    // Framework-skill bookkeeping compares readlink with the recorded target:
    // the junction round-trip must stay exact for that comparison to hold.
    expect(await readlink(link)).toBe(target);
    expect(await realpath(link)).toBe(await realpath(target));
    await expect(symlink(target, link, directoryLinkType())).rejects.toMatchObject({
      code: 'EEXIST'
    });
  });
});
