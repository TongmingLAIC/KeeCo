import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import {
  chmod,
  mkdtemp,
  mkdir,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  stat,
  writeFile
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import type { Readable } from 'node:stream';
import { expect, it } from 'vitest';

async function worker(root: string, action: string) {
  const child = spawn(
    process.execPath,
    [
      fileURLToPath(new URL('./fixtures/local-folder-write-process.mjs', import.meta.url)),
      root,
      action
    ],
    { stdio: ['ignore', 'ignore', 'pipe', 'pipe'] }
  );
  let errors = '';
  child.stderr!.on('data', (chunk) => {
    errors += chunk;
  });
  const stopped = once(child, 'exit');
  const lines = createInterface({ input: child.stdio[3] as Readable });
  try {
    const result = await Promise.race([
      once(lines, 'line').then(([line]) => String(line)),
      stopped.then(([code, signal]) => {
        throw Error(`worker ${code}/${signal}: ${errors}`);
      })
    ]);
    if (result === 'ready') {
      child.kill('SIGKILL');
      expect((await stopped)[1]).toBe('SIGKILL');
      return;
    }
    expect((await stopped)[0], errors).toBe(0);
    return JSON.parse(result);
  } finally {
    child.kill();
    lines.close();
  }
}

it.each([
  ['before', 'recover'],
  ['after', 'recover'],
  ['edit-before', 'cancelled'],
  ['edit-before', 'edit-retry'],
  ['edit-after', 'recover'],
  ['write-before-receipt', 'recover'],
  ['edit-before-receipt', 'recover'],
  ['write-after-receipt', 'recover'],
  ['edit-after-receipt', 'recover'],
  ['edit-after', 'user-edit'],
  ['before', 'revoke'],
  ['after', 'revoke'],
  ['before', 'correction'],
  ['before', 'replace'],
  ['after', 'replace']
])(
  'reconciles the original folder write after SIGKILL at %s with %s',
  async (point, following) => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'keeco-folder-crash-')));
    const folder = join(root, 'repository');
    const file = join(folder, 'source.txt');
    const edit = point.startsWith('edit-');
    const original = edit ? '\uFEFFheader😀\r\noriginal text\r\nunread tail\r\n' : 'original text';
    const committed = edit ? '\uFEFFheader😀\r\ncommitted $&\r\nunread tail\r\n' : 'committed text';
    try {
      await mkdir(folder);
      await writeFile(join(root, 'key'), randomBytes(32), { mode: 0o600 });
      await writeFile(file, original);
      if (following === 'recover') await chmod(file, 0o444);
      await worker(root, point);
      expect(await readFile(file, 'utf8')).toBe(point.endsWith('before') ? original : committed);
      if (following === 'user-edit') {
        const published = await stat(file, { bigint: true });
        await writeFile(file, 'user saved after publication');
        expect((await stat(file, { bigint: true })).ino).toBe(published.ino);
      }
      if (following === 'replace') {
        // Identical bytes from an independent writer must never constitute
        // evidence of either the original precondition or the committed effect.
        const replacement = join(folder, 'incoming');
        await writeFile(replacement, await readFile(file));
        await rename(replacement, file);
      }
      const stage = (await readdir(folder)).find((name) => name.startsWith('.keeco-write-'));
      if (point.endsWith('-receipt')) expect(stage).toBeUndefined();
      else {
        expect(stage).toBeTruthy();
        expect((await stat(join(folder, stage!))).mode & 0o777).toBe(0o700);
      }
      const before = await stat(file, { bigint: true });
      const recovered = await worker(root, following);
      const after = await stat(file, { bigint: true });
      if (following === 'recover') {
        expect(recovered.error).toBeUndefined();
        expect(recovered.receipt).toMatchObject({
          outcome: 'succeeded',
          result: {
            value: {
              file: { path: 'source.txt', version: 2 },
              ...(edit ? { replacements: 1 } : {})
            }
          }
        });
        expect(recovered.version).toBe(2);
        expect(await readFile(file, 'utf8')).toBe(committed);
        expect(after.ino === before.ino).toBe(!point.endsWith('before'));
        if (point.endsWith('-receipt')) expect(after.ctimeNs).toBe(before.ctimeNs);
        expect(after.mode & 0o777n).toBe(0o444n);
        const replay = await worker(root, 'recover');
        expect(replay.error).toBeUndefined();
        expect(replay.receipt).toEqual(recovered.receipt);
        expect((await stat(file, { bigint: true })).ctimeNs).toBe(after.ctimeNs);
      } else if (following === 'cancelled' || following === 'edit-retry') {
        expect(recovered.error).toBeUndefined();
        expect(recovered.receipt).toMatchObject({
          outcome: 'failed',
          result: {
            isError: true,
            error: {
              info: { code: 'DISPATCH_REFUSED' },
              message: expect.stringContaining('原文件未改动')
            }
          }
        });
        if (following === 'edit-retry') {
          expect(recovered.version).toBe(2);
          expect(await readFile(file, 'utf8')).toBe(committed);
        } else {
          expect(recovered.version).toBe(1);
          expect(await readFile(file, 'utf8')).toBe(original);
          expect(after.ino).toBe(before.ino);
          expect(after.ctimeNs).toBe(before.ctimeNs);
        }
        expect(await readdir(folder)).not.toContain(stage);
      } else {
        expect(recovered.error).toBeTruthy();
        if (following === 'user-edit')
          expect(await readFile(file, 'utf8')).toBe('user saved after publication');
        if (following === 'correction') {
          expect(recovered.receipt).toMatchObject({
            outcome: 'external-unknown',
            reason: 'host_interrupted'
          });
          expect(await readFile(file, 'utf8')).toBe(original);
          expect(await readdir(folder)).not.toContain(stage);
        } else if (following === 'replace' || following === 'user-edit')
          expect([null, 'external-unknown']).toContain(recovered.receipt?.outcome ?? null);
        else expect(recovered.receipt).toBeNull();
        if (following === 'revoke') expect(await readdir(folder)).not.toContain(stage);
        expect(after.ino).toBe(before.ino);
        expect(after.ctimeNs).toBe(before.ctimeNs);
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
  90000
);

it.each(['partial-read', 'partial-replaceAll'])(
  'refuses %s after only the first 80 lines reached the model',
  async (action) => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'keeco-partial-read-')));
    const folder = join(root, 'repository');
    const file = join(folder, 'source.txt');
    const visible = 'original text\n'.repeat(80);
    const original = visible + 'original text in uncommitted user changes\n';
    try {
      await mkdir(folder);
      await writeFile(join(root, 'key'), randomBytes(32), { mode: 0o600 });
      await writeFile(file, original);
      const { receipt } = await worker(root, action);
      expect(receipt).toMatchObject({
        outcome: 'failed',
        result: {
          isError: true,
          error: {
            info: { code: 'DISPATCH_REFUSED' },
            message: expect.stringContaining('offset=' + visible.length)
          }
        }
      });
      expect(await readFile(file, 'utf8')).toBe(original);
      expect(await readdir(folder)).toEqual(['source.txt']);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
  90000
);

it.each(['selected-folder', 'selected-replaceAll'])(
  'journals %s in the selected session directory with Projects disabled',
  async (action) => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'keeco-selected-folder-write-')));
    const folder = join(root, 'repository');
    try {
      await mkdir(folder);
      await writeFile(join(root, 'key'), randomBytes(32), { mode: 0o600 });
      const file = join(folder, 'source.txt');
      await writeFile(file, 'original text\n'.repeat(80) + 'unread tail');
      const { receipt } = await worker(root, action);
      expect(receipt.outcome).toBe('succeeded');
      if (action === 'selected-replaceAll') {
        expect(receipt.result.value.replacements).toBe(80);
        expect(await readFile(file, 'utf8')).toBe('committed $&\n'.repeat(80) + 'unread tail');
      } else expect(await readFile(file, 'utf8')).toBe('committed text');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
  90000
);

it.each(['create-before', 'create-after'])(
  'resumes atomic file creation through the native bridge at %s link publication',
  async (point) => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'keeco-folder-crash-')));
    const folder = join(root, 'repository'),
      file = join(folder, 'source.txt');
    try {
      await mkdir(folder);
      await writeFile(join(root, 'key'), randomBytes(32), { mode: 0o600 });
      await worker(root, point);
      const stage = (await readdir(folder)).find((name) => name.startsWith('.keeco-write-'))!;
      const staged = await stat(join(folder, stage, 'content'), { bigint: true });
      expect(staged.nlink).toBe(point === 'create-before' ? 1n : 2n);
      if (point === 'create-before')
        await expect(stat(file)).rejects.toMatchObject({ code: 'ENOENT' });
      else expect((await stat(file, { bigint: true })).ino).toBe(staged.ino);
      const recovered = await worker(root, 'recover');
      expect(recovered.error).toBeUndefined();
      expect(recovered.receipt).toMatchObject({
        outcome: 'succeeded',
        // The original missing-file observation persists version 1; publication is version 2.
        result: { value: { file: { path: 'source.txt', version: 2 } } }
      });
      expect(recovered.version).toBe(2);
      const installed = await stat(file, { bigint: true });
      expect(installed.ino).toBe(staged.ino);
      expect(installed.nlink).toBe(1n);
      expect(await readFile(file, 'utf8')).toBe('committed text');
      expect(await readdir(folder)).toEqual(['source.txt']);
      expect((await worker(root, 'recover')).receipt).toEqual(recovered.receipt);
      expect((await stat(file, { bigint: true })).ctimeNs).toBe(installed.ctimeNs);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
  90000
);
