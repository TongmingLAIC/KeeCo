import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from 'node:fs';
import { spawn, spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  WorkspaceAccess,
  WorkspaceAccessError
} from '../packages/agent-runtime/src/execution/workspace-access.js';
import {
  WorkspaceFileService,
  workspaceFilesFromGrant
} from '../packages/agent-runtime/src/execution/workspace-files.js';
import { WorkspaceTerminalService } from '../packages/agent-runtime/src/execution/workspace-terminals.js';

const SEATBELT = process.platform === 'darwin' && existsSync('/usr/bin/sandbox-exec');

function grant(root: string, turnId = 'turn-1') {
  return {
    sessionId: 'session-1',
    turnId,
    principal: { tenantId: 'tenant-a', workspaceId: 'ws-1', subject: 'test' },
    workspaceRoot: root,
    allow: ['read', 'write', 'terminal'] as const,
    maxReadBytes: 4_096,
    maxWriteBytes: 4_096,
    maxOutputBytes: 8_192
  };
}

const temps: string[] = [];
afterEach(() => {
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('workspace access authorization', () => {
  it('rejects path escape, symlinks, oversize writes and other-turn grants', () => {
    const root = mkdtempSync(join(tmpdir(), 'p07l-files-'));
    const outside = mkdtempSync(join(tmpdir(), 'p07l-out-'));
    temps.push(root, outside);
    writeFileSync(join(outside, 'secret.txt'), 'nope');
    writeFileSync(join(root, 'ok.txt'), 'x'.repeat(16));
    symlinkSync(join(outside, 'secret.txt'), join(root, 'link.txt'));
    const access = new WorkspaceAccess(grant(root));
    const files = new WorkspaceFileService(access);
    expect(() =>
      files.read({ sessionId: 'session-1', turnId: 'turn-1', path: join(outside, 'secret.txt') })
    ).toThrow(WorkspaceAccessError);
    expect(() =>
      files.read({ sessionId: 'session-1', turnId: 'turn-1', path: 'link.txt' })
    ).toThrow(/拒绝符号链接/);
    expect(() =>
      files.write({
        sessionId: 'session-1',
        turnId: 'turn-1',
        path: 'big.txt',
        content: 'x'.repeat(8_000)
      })
    ).toThrow(/too_large/);
    expect(() => files.read({ sessionId: 'session-1', turnId: 'turn-2', path: 'ok.txt' })).toThrow(
      /grant_mismatch/
    );
    expect(() =>
      files.read({
        sessionId: 'session-1',
        turnId: 'turn-1',
        path: 'ok.txt',
        encoding: 'utf16le' as unknown as 'utf8'
      })
    ).toThrow(/encoding_unsupported/);
    expect(() =>
      files.read({
        sessionId: 'session-1',
        turnId: 'turn-1',
        path: 'https://example.invalid/secret'
      })
    ).toThrow(/远程 URI/);
    access.revoke();
    expect(() => files.read({ sessionId: 'session-1', turnId: 'turn-1', path: 'ok.txt' })).toThrow(
      /revoked/
    );
    expect(readFileSync(join(outside, 'secret.txt'), 'utf8')).toBe('nope');
  });

  it('rejects parent traversal after missing segments during write containment and host write', () => {
    const parent = realpathSync(mkdtempSync(join(tmpdir(), 'p07l-traverse-')));
    const root = join(parent, 'workspace');
    const escapedDir = join(parent, 'escaped-outside');
    mkdirSync(root);
    temps.push(parent);

    const access = new WorkspaceAccess(grant(root));
    const traversalPath = `${root}/missing/../../${basename(escapedDir)}/pwned.txt`;
    expect(() => access.contain(traversalPath, 'write')).toThrow(WorkspaceAccessError);
    expect(() => access.contain(`${root}/missing/..`, 'write')).toThrow(WorkspaceAccessError);
    expect(access.contain(`${root}/./nested/sub/ok.txt`, 'write')).toEqual({
      path: join(root, 'nested', 'sub', 'ok.txt'),
      root
    });

    const hostScript = resolve('packages/agent-runtime/dist/execution/workspace-file-host.js');
    const hostResult = spawnSync(process.execPath, [hostScript], {
      input: JSON.stringify({
        op: 'write',
        path: traversalPath,
        roots: [root],
        writeRoots: [root],
        content: 'pwned',
        maxReadBytes: 4_096,
        maxWriteBytes: 4_096
      }),
      encoding: 'utf8'
    });
    expect(hostResult.status).toBe(0);
    expect(JSON.parse(hostResult.stdout)).toMatchObject({ ok: false, code: 'path_denied' });
    expect(existsSync(escapedDir)).toBe(false);
    expect(existsSync(join(root, 'missing'))).toBe(false);

    const validWrite = spawnSync(process.execPath, [hostScript], {
      input: JSON.stringify({
        op: 'write',
        path: `${root}/./nested/sub/ok.txt`,
        roots: [root],
        writeRoots: [root],
        content: 'inside',
        maxReadBytes: 4_096,
        maxWriteBytes: 4_096
      }),
      encoding: 'utf8'
    });
    expect(validWrite.status).toBe(0);
    expect(JSON.parse(validWrite.stdout)).toMatchObject({
      ok: true,
      path: join(root, 'nested', 'sub', 'ok.txt')
    });
    expect(readFileSync(join(root, 'nested', 'sub', 'ok.txt'), 'utf8')).toBe('inside');
  });
});

describe.skipIf(!SEATBELT)('workspace access files (macOS seatbelt)', () => {
  it('reads and atomically writes inside the grant, including line ranges', () => {
    const root = mkdtempSync(join(tmpdir(), 'p07l-files-'));
    temps.push(root);
    writeFileSync(join(root, 'a.txt'), 'one\ntwo\nthree\n');
    const access = new WorkspaceAccess(grant(root));
    const files = new WorkspaceFileService(access);
    const ranged = files.read({
      sessionId: 'session-1',
      turnId: 'turn-1',
      path: 'a.txt',
      lineStart: 2,
      lineEnd: 3
    });
    expect(ranged.content).toBe('two\nthree');
    const written = files.write({
      sessionId: 'session-1',
      turnId: 'turn-1',
      path: 'nested/b.txt',
      content: 'atomic'
    });
    expect(readFileSync(written.path, 'utf8')).toBe('atomic');
    expect(
      readdirSync(join(root, 'nested')).filter((name) => name.startsWith('.keeco-write-'))
    ).toEqual([]);
  });

  it('honors extra roots, refuses directory reads, and keeps extra-read write-denied', () => {
    const root = mkdtempSync(join(tmpdir(), 'p07l-files-'));
    const extraWrite = realpathSync(mkdtempSync(join(tmpdir(), 'p07l-wextra-')));
    const extraRead = realpathSync(mkdtempSync(join(tmpdir(), 'p07l-rextra-')));
    temps.push(root, extraWrite, extraRead);
    writeFileSync(join(extraRead, 'in.txt'), 'from-extra-read');
    mkdirSync(join(root, 'dir'));
    const access = new WorkspaceAccess({
      ...grant(root),
      extraReadRoots: [extraRead],
      extraWriteRoots: [extraWrite]
    });
    const files = new WorkspaceFileService(access);
    expect(
      files.read({ sessionId: 'session-1', turnId: 'turn-1', path: join(extraRead, 'in.txt') })
        .content
    ).toBe('from-extra-read');
    expect(() =>
      files.write({
        sessionId: 'session-1',
        turnId: 'turn-1',
        path: join(extraRead, 'nope.txt'),
        content: 'x'
      })
    ).toThrow(/path_denied/);
    const written = files.write({
      sessionId: 'session-1',
      turnId: 'turn-1',
      path: join(extraWrite, 'out.txt'),
      content: 'extra-ok'
    });
    expect(readFileSync(written.path, 'utf8')).toBe('extra-ok');
    expect(() => files.read({ sessionId: 'session-1', turnId: 'turn-1', path: 'dir' })).toThrow(
      /regular files|path_denied/
    );
    expect(existsSync(join(extraRead, 'nope.txt'))).toBe(false);
  });

  it('does not return outside bytes when an ancestor directory is swapped for a symlink', async () => {
    const root = mkdtempSync(join(tmpdir(), 'p07l-race-ws-'));
    const outside = mkdtempSync(join(tmpdir(), 'p07l-race-out-'));
    temps.push(root, outside);
    const sub = join(root, 'sub');
    mkdirSync(sub);
    writeFileSync(join(sub, 'a.txt'), 'inside-ok');
    writeFileSync(join(outside, 'a.txt'), 'synthetic-outside');
    const access = new WorkspaceAccess(grant(root));
    const files = new WorkspaceFileService(access);
    const attacker = spawn(
      process.execPath,
      [
        '-e',
        `const { mkdirSync, rmSync, symlinkSync, writeFileSync } = require('node:fs');
const sub = ${JSON.stringify(sub)};
const outside = ${JSON.stringify(outside)};
for (let i = 0; i < 80; i++) {
  try { rmSync(sub, { recursive: true, force: true }); } catch {}
  try { mkdirSync(sub); writeFileSync(sub + '/a.txt', 'inside-ok'); } catch {}
  try { rmSync(sub, { recursive: true, force: true }); symlinkSync(outside, sub); } catch {}
}`
      ],
      { stdio: 'ignore' }
    );
    const seen: string[] = [];
    for (let i = 0; i < 40; i++) {
      try {
        const result = files.read({ sessionId: 'session-1', turnId: 'turn-1', path: 'sub/a.txt' });
        seen.push(result.content);
      } catch {
        // Denied or missing path is the safe outcome of the race.
      }
      try {
        files.write({
          sessionId: 'session-1',
          turnId: 'turn-1',
          path: 'sub/written.txt',
          content: 'from-grant'
        });
      } catch {
        // Write through a swapped ancestor must fail closed.
      }
    }
    attacker.kill('SIGKILL');
    await new Promise((resolve) => attacker.once('exit', resolve));
    expect(seen.some((content) => content.includes('synthetic-outside'))).toBe(false);
    expect(readFileSync(join(outside, 'a.txt'), 'utf8')).toBe('synthetic-outside');
    // The atomic write (temp + rename) never landed outside the grant either:
    // no target, no temp file, nothing else in the attacker's directory.
    expect(existsSync(join(outside, 'written.txt'))).toBe(false);
    expect(readdirSync(outside)).toEqual(['a.txt']);
  }, 30_000);

  it('bounds lineRange reads, keeps UTF-8 code points whole, and refuses invalid UTF-8', () => {
    const root = mkdtempSync(join(tmpdir(), 'p07l-files-'));
    temps.push(root);
    writeFileSync(join(root, 'lines.txt'), 'αβγ\n😀 two\nthree\n');
    // Budget large enough for the whole file, so the window must be the only limiter.
    const { files } = workspaceFilesFromGrant({ ...grant(root), maxReadBytes: 64 });
    const window = files.read({
      sessionId: 'session-1',
      turnId: 'turn-1',
      path: 'lines.txt',
      lineRange: { start: 2, end: 2 }
    });
    expect(window.content).toBe('😀 two');
    expect(window.bytes).toBe(Buffer.byteLength('😀 two'));
    expect(window.lineCount).toBe(3);
    expect(window.lineRange).toEqual({ start: 2, end: 2 });
    // end past EOF is clamped, and a trailing LF does not create a phantom line.
    const tail = files.read({
      sessionId: 'session-1',
      turnId: 'turn-1',
      path: 'lines.txt',
      lineRange: { start: 3, end: 50 }
    });
    expect(tail.content).toBe('three');
    expect(tail.lineRange).toEqual({ start: 3, end: 3 });
    expect(() =>
      files.read({
        sessionId: 'session-1',
        turnId: 'turn-1',
        path: 'lines.txt',
        lineRange: { start: 4 }
      })
    ).toThrow(/line_range_out_of_bounds/);
    for (const range of [
      { start: 0 },
      { start: 2, end: 1 },
      { start: 1.5 },
      { start: 1, end: 20_000 }
    ]) {
      expect(() =>
        files.read({
          sessionId: 'session-1',
          turnId: 'turn-1',
          path: 'lines.txt',
          lineRange: range
        })
      ).toThrow(/invalid_args/);
    }
    expect(() =>
      files.read({
        sessionId: 'session-1',
        turnId: 'turn-1',
        path: 'lines.txt',
        lineRange: { start: 1 },
        lineStart: 1
      })
    ).toThrow(/invalid_args/);
    // Budget is on real bytes read, independent of the window: a 1-line window of a
    // file past maxReadBytes is too_large, never a partial decode.
    const { files: tight } = workspaceFilesFromGrant({ ...grant(root), maxReadBytes: 8 });
    expect(() =>
      tight.read({
        sessionId: 'session-1',
        turnId: 'turn-1',
        path: 'lines.txt',
        lineRange: { start: 1, end: 1 }
      })
    ).toThrow(/too_large/);
    // Invalid UTF-8 (a lone continuation byte, a truncated 4-byte sequence) is refused,
    // never returned as U+FFFD or a dangling surrogate.
    writeFileSync(join(root, 'bad.txt'), Buffer.from([0x61, 0x80, 0x62]));
    writeFileSync(join(root, 'cut.txt'), Buffer.from([0xf0, 0x9f, 0x98]));
    for (const name of ['bad.txt', 'cut.txt']) {
      expect(() => files.read({ sessionId: 'session-1', turnId: 'turn-1', path: name })).toThrow(
        /encoding_invalid/
      );
    }
    const whole = files.read({ sessionId: 'session-1', turnId: 'turn-1', path: 'lines.txt' });
    expect(whole.content).toBe('αβγ\n😀 two\nthree\n');
    expect(whole.lineCount).toBeUndefined();
  });

  it('caps actual file bytes at maxReadBytes and snapshots a mutable grant', () => {
    const root = mkdtempSync(join(tmpdir(), 'p07l-files-'));
    temps.push(root);
    writeFileSync(join(root, 'small.txt'), 'x');
    writeFileSync(join(root, 'grown.txt'), `${'x'.repeat(1_048_577)}`);
    const mutable = {
      sessionId: 'session-1',
      turnId: 'turn-one',
      principal: { tenantId: 'tenant-a', workspaceId: 'ws-1', subject: 'test' },
      workspaceRoot: root,
      allow: ['read'] as Array<'read' | 'write' | 'terminal'>,
      maxReadBytes: 8,
      maxWriteBytes: 4_096
    };
    const { access, files } = workspaceFilesFromGrant(mutable);
    expect(
      files.read({ sessionId: 'session-1', turnId: 'turn-one', path: 'small.txt' }).content
    ).toBe('x');
    expect(() =>
      files.read({ sessionId: 'session-1', turnId: 'turn-one', path: 'grown.txt' })
    ).toThrow(/too_large/);
    mutable.turnId = 'turn-two';
    mutable.allow.push('write');
    expect(() =>
      files.read({ sessionId: 'session-1', turnId: 'turn-two', path: 'small.txt' })
    ).toThrow(/grant_mismatch/);
    expect(() =>
      files.write({
        sessionId: 'session-1',
        turnId: 'turn-one',
        path: 'elevated.txt',
        content: 'written'
      })
    ).toThrow(/denied/);
    expect(access.grant.turnId).toBe('turn-one');
    expect(access.grant.allow).toEqual(['read']);
    expect(existsSync(join(root, 'elevated.txt'))).toBe(false);
  });
});

describe.skipIf(!SEATBELT)('workspace terminals (macOS seatbelt)', () => {
  it('binds handles to the grant, bounds output, and confirms release', async () => {
    const root = mkdtempSync(join(tmpdir(), 'p07l-term-'));
    temps.push(root);
    const access = new WorkspaceAccess(grant(root));
    const terminals = new WorkspaceTerminalService(access, { allowedEnvKeys: ['TERM_MARK'] });
    const handle = await terminals.create({
      sessionId: 'session-1',
      turnId: 'turn-1',
      argv: ['/bin/echo', 'from-terminal'],
      env: { TERM_MARK: 'ok' }
    });
    const waited = await terminals.wait(handle);
    expect(waited.stdout).toContain('from-terminal');
    const released = await terminals.release(handle);
    expect(released.released).toBe(true);
    expect(() => terminals.output(handle)).toThrow(/unknown_terminal/);
  }, 30_000);

  it('refuses unapproved env, escaped cwd, and operations after revoke', async () => {
    const root = mkdtempSync(join(tmpdir(), 'p07l-term-'));
    temps.push(root);
    const access = new WorkspaceAccess(grant(root));
    const terminals = new WorkspaceTerminalService(access, { allowedEnvKeys: [] });
    await expect(
      terminals.create({
        sessionId: 'session-1',
        turnId: 'turn-1',
        argv: ['/bin/echo', 'x'],
        env: { PATH: '/bin' }
      })
    ).rejects.toThrow(/不在授权白名单中/);
    await expect(
      terminals.create({
        sessionId: 'session-1',
        turnId: 'turn-1',
        argv: ['/bin/echo', 'x'],
        cwd: tmpdir()
      })
    ).rejects.toThrow(WorkspaceAccessError);
    const handle = await terminals.create({
      sessionId: 'session-1',
      turnId: 'turn-1',
      argv: ['/bin/echo', 'keep']
    });
    access.revoke();
    expect(() => terminals.output(handle)).toThrow(/revoked/);
    const released = await terminals.release(handle);
    expect(released.released).toBe(true);
    const restored = new WorkspaceAccess(grant(root));
    const other = new WorkspaceTerminalService(restored);
    await expect(
      other.kill({ id: handle.id, sessionId: 'session-1', turnId: 'turn-1' })
    ).rejects.toThrow(/unknown_terminal/);
  }, 30_000);

  it('returns full terminal output beyond 64 KiB when no output budget was set', async () => {
    const root = mkdtempSync(join(tmpdir(), 'p07l-unlimited-'));
    temps.push(root);
    const { maxOutputBytes: _omitted, ...unlimited } = grant(root);
    const terminals = new WorkspaceTerminalService(new WorkspaceAccess(unlimited));
    const expected = '😀'.repeat(32_000) + 'END';
    writeFileSync(join(root, 'large.mjs'), `process.stdout.write(${JSON.stringify(expected)});`);
    const handle = await terminals.create({
      sessionId: 'session-1',
      turnId: 'turn-1',
      argv: [process.execPath, join(root, 'large.mjs')]
    });
    try {
      expect(await terminals.wait(handle)).toMatchObject({
        stdout: expected,
        truncated: false,
        exitCode: 0
      });
    } finally {
      await terminals.release(handle);
    }
  }, 30_000);

  it('rejects partial output under explicit byte grants and keeps frozen terminal identity', async () => {
    const root = mkdtempSync(join(tmpdir(), 'p07l-term-'));
    temps.push(root);
    const mutable = {
      ...grant(root),
      allow: ['read', 'write', 'terminal'] as Array<'read' | 'write' | 'terminal'>,
      maxOutputBytes: 1
    };
    const access = new WorkspaceAccess(mutable);
    const terminals = new WorkspaceTerminalService(access);
    writeFileSync(join(root, 'emoji.mjs'), "process.stdout.write('😀');\n");
    const handle = await terminals.create({
      sessionId: 'session-1',
      turnId: 'turn-1',
      argv: [process.execPath, join(root, 'emoji.mjs')]
    });
    await expect(terminals.wait(handle)).rejects.toMatchObject({ code: 'output_limit_exceeded' });
    expect(Object.isFrozen(handle)).toBe(true);
    expect(() => {
      (handle as { turnId: string }).turnId = 'turn-two';
    }).toThrow();
    expect(handle.turnId).toBe('turn-1');
    mutable.turnId = 'turn-two';
    expect(() =>
      terminals.output({ id: handle.id, sessionId: handle.sessionId, turnId: 'turn-two' })
    ).toThrow(/grant_mismatch/);
    expect(() => terminals.output(handle)).toThrow(/output_limit_exceeded/);
    const released = await terminals.release(handle);
    expect(released.released).toBe(true);
    expect(released.remainingPids).toEqual([]);
  }, 30_000);
});
