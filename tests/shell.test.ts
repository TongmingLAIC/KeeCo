import { mkdtemp, mkdir, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Context } from '@keeco/cordis';
import { SqliteDatabase } from '@keeco/storage/local';
import {
  LocalShell,
  createShellPlugin,
  hasShellSandbox,
  installedToolchains,
  openSqliteExecutionGrants
} from '@keeco/execution-plane';
import { executionPolicy } from '@keeco/plugins/permission-control';
import { newEntityId } from '@keeco/ids';
import type { ExecutionGrant, ShellScope } from '@keeco/plugins/shell';

const memory = 4 * 2 ** 30;
const host = { home: homedir(), memoryBytes: 8 * 2 ** 30 };

it('runs in the scope the host resolved and accepts no root from the caller', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'keeco-shell-dispatch-'));
  const db = await SqliteDatabase.open(join(directory, 'test.sqlite'));
  const ctx = new Context();
  const scope: ShellScope = {
    actor: { tenantId: newEntityId(), userId: newEntityId() },
    kind: 'session-workspace',
    id: newEntityId(),
    revision: 1,
    root: directory,
    directories: [],
    sessionId: newEntityId(),
    runId: newEntityId(),
    callId: 'shell-dispatch',
    validate: async () => {}
  };
  let args: Record<string, unknown> = { script: 'printf done', projectId: newEntityId() };
  const run = vi.spyOn(LocalShell.prototype, 'run').mockResolvedValue({
    executionId: newEntityId(),
    status: 'completed',
    exitCode: 0
  } as never);
  try {
    await ctx.plugin(createShellPlugin(db, {}, async () => ({ scope, args })));
    await expect(ctx.shell.invoke('shell.run', {} as never)).rejects.toThrow();
    expect(run).not.toHaveBeenCalled();
    args = { script: 'printf done' };
    await expect(ctx.shell.invoke('shell.run', {} as never)).resolves.toMatchObject({
      status: 'completed',
      scope: { kind: 'session-workspace', id: scope.id, revision: 1 }
    });
  } finally {
    run.mockRestore();
    await ctx.fiber.dispose();
    await db.close();
    await rm(directory, { recursive: true, force: true });
  }
});

describe.skipIf(!hasShellSandbox())('local shell', () => {
  let directory: string, root: string, db: SqliteDatabase, shell: LocalShell, scope: ShellScope;
  beforeEach(async () => {
    directory = await realpath(await mkdtemp(join(tmpdir(), 'keeco-shell-test-')));
    root = join(directory, 'project');
    await mkdir(root);
    db = await SqliteDatabase.open(join(directory, 'test.sqlite'));
    shell = new LocalShell(db);
    await shell.initialize();
    scope = {
      actor: { tenantId: newEntityId(), userId: newEntityId() },
      kind: 'project',
      id: newEntityId(),
      revision: 1,
      root,
      directories: [],
      grant: executionPolicy.isolated(root, memory),
      sessionId: newEntityId(),
      runId: newEntityId(),
      callId: 'start',
      validate: async () => {}
    };
  });
  afterEach(async () => {
    await shell.close();
    await db.close();
    await rm(directory, { recursive: true, force: true });
  });

  it('writes in the bound directory, polls one execution, and refuses replay or disclosure to another session', async () => {
    const input = {
      script: 'printf A >> count; sleep 0.1; printf done; printf diagnostic >&2',
      waitMs: 0
    };
    scope.sourceDigest = () => readFile(join(root, 'count'), 'utf8').catch(() => 'empty');
    const [first, retry] = await Promise.all([shell.run(scope, input), shell.run(scope, input)]);
    expect(retry.executionId).toBe(first.executionId);
    expect(await shell.wait(scope, first.executionId, 5000)).toMatchObject({
      status: 'completed',
      exitCode: 0,
      stdout: { text: 'done' },
      stderr: { text: 'diagnostic' }
    });
    expect(await readFile(join(root, 'count'), 'utf8')).toBe('A');
    const changes = await db.query(
      "SELECT json_extract(result,'$.sourceChanged') AS changed FROM shell_executions WHERE id=?",
      [first.executionId]
    );
    expect(changes.rows[0]?.changed).toBe(1);
    await expect(shell.run(scope, { ...input, script: 'echo different' })).rejects.toThrow(
      'invocation_conflict'
    );
    await expect(
      shell.wait({ ...scope, sessionId: newEntityId() }, first.executionId)
    ).rejects.toThrow('没有');
    await shell.close();
    shell = new LocalShell(db);
    await shell.initialize();
    expect(await shell.run(scope, input)).toMatchObject({
      executionId: first.executionId,
      status: 'completed'
    });
    expect(await readFile(join(root, 'count'), 'utf8')).toBe('A');
  });

  it('enforces cwd, credential, symlink and network boundaries in the real sandbox', async () => {
    await writeFile(join(directory, 'private'), 'private');
    await writeFile(join(root, '.env'), 'secret');
    await symlink(directory, join(root, 'outside'));
    const result = await shell.run(scope, {
      script: 'cat .env || exit 17',
      waitMs: 5000
    });
    expect(result).toMatchObject({ status: 'failed', exitCode: 17, stdout: { text: '' } });
    expect(
      await shell.run(
        { ...scope, callId: 'outside' },
        { script: 'cat outside/private || exit 18', waitMs: 5000 }
      )
    ).toMatchObject({ exitCode: 18, stdout: { text: '' } });
    for (const [name, path] of [
      ['credential-link', '.env'],
      ['external-link', 'outside/private']
    ] as const) {
      const linked = await shell.run(
        { ...scope, callId: name },
        {
          script: 'ln ' + path + ' alias && cat alias',
          waitMs: 5000
        }
      );
      expect(linked).toMatchObject({ status: 'failed', stdout: { text: '' } });
    }
    expect(
      await shell.run({ ...scope, callId: 'cwd' }, { script: 'pwd', cwd: 'outside', waitMs: 5000 })
    ).toMatchObject({ status: 'failed' });
    expect(
      await shell.run(
        { ...scope, callId: 'network' },
        {
          script: 'curl --noproxy "*" -sSf --connect-timeout 1 https://127.0.0.1:443 || exit 19',
          waitMs: 5000
        }
      )
    ).toMatchObject({ exitCode: 19 });
  });

  it('protects git worktree .git files and symlinked credential entries without breaking sandbox startup', async () => {
    const outsideSecret = join(directory, 'outside-secret');
    await writeFile(outsideSecret, 'outside');
    await writeFile(join(root, '.git'), 'gitdir: /tmp/main-repo/.git/worktrees/wt1\n');
    await mkdir(join(root, 'real-keys'));
    await writeFile(join(root, 'real-keys', 'id_rsa'), 'private-key');
    await symlink(join(root, 'real-keys'), join(root, '.ssh'));
    await mkdir(join(root, 'config'));
    await writeFile(join(root, 'config', 'secret.txt'), 'inside-secret');
    await symlink(join(root, 'config', 'secret.txt'), join(root, '.env'));
    await symlink('/nonexistent/secret', join(root, '.env.dangling'));
    await symlink(outsideSecret, join(root, '.env.outside'));

    expect(
      await shell.run({ ...scope, callId: 'worktree-ok' }, { script: 'printf ok', waitMs: 5000 })
    ).toMatchObject({ status: 'completed', exitCode: 0, stdout: { text: 'ok' } });
    expect(
      await shell.run(
        { ...scope, callId: 'worktree-git' },
        { script: 'cat .git || exit 26', waitMs: 5000 }
      )
    ).toMatchObject({ exitCode: 26, stdout: { text: '' } });
    expect(
      await shell.run(
        { ...scope, callId: 'dangling-env' },
        { script: 'cat .env.dangling || exit 27', waitMs: 5000 }
      )
    ).toMatchObject({ exitCode: 27, stdout: { text: '' } });
    expect(
      await shell.run(
        { ...scope, callId: 'outside-env' },
        { script: 'cat .env.outside || exit 28', waitMs: 5000 }
      )
    ).toMatchObject({ exitCode: 28, stdout: { text: '' } });
    if (process.platform === 'linux') {
      expect(
        await shell.run(
          { ...scope, callId: 'symlink-ssh' },
          { script: 'cat .ssh/id_rsa || exit 29', waitMs: 5000 }
        )
      ).toMatchObject({ exitCode: 29, stdout: { text: '' } });
      expect(
        await shell.run(
          { ...scope, callId: 'symlink-env' },
          { script: 'cat .env || exit 30', waitMs: 5000 }
        )
      ).toMatchObject({ exitCode: 30, stdout: { text: '' } });
    }
  });

  it('matches credential names below the root only and leaves .git to a scope without a repository owner', async () => {
    const workspace = join(directory, '.keeco', 'session-workspaces', 'one');
    await mkdir(workspace, { recursive: true });
    const decided = executionPolicy.decide({
      scope: { kind: 'session-workspace', root: workspace, directories: [] },
      toolchains: [],
      host
    });
    if (decided.kind !== 'grant') throw Error('grant expected');
    const own = { ...scope, runId: newEntityId(), root: workspace, grant: decided.grant };
    expect(
      await shell.run(
        { ...own, callId: 'workspace' },
        { script: 'mkdir .git && printf ok > .git/probe && cat .git/probe', waitMs: 5000 }
      )
    ).toMatchObject({ status: 'completed', stdout: { text: 'ok' } });
    // Seatbelt matches names, so it also refuses creating one; bubblewrap covers existing entries.
    if (process.platform === 'darwin') {
      expect(
        await shell.run(
          { ...own, callId: 'workspace-credential' },
          { script: 'printf secret > .env || exit 21', waitMs: 5000 }
        )
      ).toMatchObject({ exitCode: 21 });
      expect(
        await shell.run(
          { ...scope, callId: 'project-git' },
          { script: 'mkdir .git || exit 22', waitMs: 5000 }
        )
      ).toMatchObject({ exitCode: 22 });
    }
  });

  it('lets Node start child processes and runs nothing without a grant', async () => {
    expect(
      await shell.run(scope, {
        script: `node -e "process.stdout.write(require('child_process').execSync('printf child'))"`,
        waitMs: 10_000
      })
    ).toMatchObject({ status: 'completed', stdout: { text: 'child' } });
    const { grant: _grant, ...ungranted } = scope;
    expect(
      await shell.run(
        { ...ungranted, callId: 'ungranted' },
        { script: 'printf no > ungranted', waitMs: 5000 }
      )
    ).toMatchObject({ status: 'failed', error: 'shell_grant_missing' });
    await expect(readFile(join(root, 'ungranted'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('runs installed toolchains and ends every process of the sandbox, also one in a new session', async () => {
    const decided = executionPolicy.decide({
      scope: { kind: 'project', root, directories: [] },
      toolchains: await installedToolchains(),
      host
    });
    if (decided.kind !== 'grant') throw Error('grant expected');
    const own = { ...scope, grant: decided.grant };
    const escape = [
      'import os',
      "os.posix_spawn('/bin/sh', ['sh', '-c', 'sleep 1.5; echo leaked > escaped'], os.environ, setsid=True)",
      "print('spawned')"
    ].join('; ');
    expect(
      await shell.run(own, {
        script: 'git --version >/dev/null && python3 -c "' + escape + '"',
        waitMs: 10_000
      })
    ).toMatchObject({ status: 'completed', stdout: { text: 'spawned\n' } });
    await new Promise((done) => setTimeout(done, 1700));
    await expect(readFile(join(root, 'escaped'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('opens granted directories with their access and keeps credential names closed in them', async () => {
    const reading = join(directory, 'reading'),
      writing = join(directory, 'writing');
    await mkdir(reading);
    await mkdir(writing);
    await writeFile(join(reading, 'data.csv'), 'a,b');
    await writeFile(join(writing, '.env'), 'secret');
    const decided = executionPolicy.decide({
      scope: {
        kind: 'project',
        root,
        directories: [
          { path: reading, access: 'read' },
          { path: writing, access: 'write' }
        ]
      },
      toolchains: [],
      host
    });
    if (decided.kind !== 'grant') throw Error('grant expected');
    const own = { ...scope, grant: decided.grant };
    const run = (callId: string, script: string) =>
      shell.run({ ...own, callId }, { script, waitMs: 5000 });
    expect(await run('read', `cat "${reading}/data.csv"`)).toMatchObject({
      status: 'completed',
      stdout: { text: 'a,b' }
    });
    expect(await run('read-only', `printf x > "${reading}/new" || exit 23`)).toMatchObject({
      exitCode: 23
    });
    expect(
      await run(
        'write',
        `cp "${reading}/data.csv" "${writing}/copy.csv" && cat "${writing}/copy.csv"`
      )
    ).toMatchObject({ status: 'completed', stdout: { text: 'a,b' } });
    expect(await run('credential', `cat "${writing}/.env" || exit 24`)).toMatchObject({
      exitCode: 24,
      stdout: { text: '' }
    });
    expect(
      await run(
        'directory',
        `rmdir "${writing}" 2>/dev/null; mv "${writing}" "${writing}2" || exit 25`
      )
    ).toMatchObject({
      exitCode: 25
    });
    expect(
      executionPolicy.decide({
        scope: { kind: 'project', root, directories: [{ path: host.home, access: 'read' }] },
        toolchains: [],
        host
      })
    ).toMatchObject({ kind: 'refuse' });
  });

  it('holds a run to the process, memory and priority limits of its grant', async () => {
    const limited = (limits: Partial<ExecutionGrant['limits']>) => ({
      ...scope,
      grant: { ...scope.grant!, limits: { ...scope.grant!.limits, ...limits } }
    });
    const forked = await shell.run(
      { ...limited({ processes: 4 }), callId: 'processes' },
      {
        script: 'i=0; while [ $i -lt 60 ]; do sleep 2 & i=$((i + 1)); done; wait',
        waitMs: 10_000
      }
    );
    if (!('stderr' in forked)) throw new Error(forked.error);
    expect(forked.stderr?.text).toMatch(/fork|Resource temporarily unavailable/);
    expect(
      await shell.run(
        { ...limited({ memoryBytes: 96 * 2 ** 20 }), callId: 'memory' },
        {
          script: `node -e "const a = []; setInterval(() => a.push(Buffer.alloc(32e6, 1)), 50)"`,
          waitMs: 10_000
        }
      )
    ).toMatchObject({ status: 'limit_exceeded', exceeded: 'memory' });
    expect(
      await shell.run(
        { ...scope, callId: 'priority' },
        {
          script: `node -e "process.stdout.write(String(require('os').getPriority()))"`,
          waitMs: 5000
        }
      )
    ).toMatchObject({ stdout: { text: '10' } });
  });

  it('stops descendants at cancellation, deadline and authorization loss', async () => {
    const script = '(sleep 1.5; echo leaked >> leak) & echo started; wait';
    const started = await shell.run(scope, { script, waitMs: 200 });
    expect(started).toMatchObject({ status: 'running', stdout: { text: 'started\n' } });
    expect(await shell.stop(scope, started.executionId)).toMatchObject({ status: 'interrupted' });
    const deadline = await shell.run(
      { ...scope, callId: 'timer' },
      { script, timeoutMs: 1000, waitMs: 5000 }
    );
    expect(deadline).toMatchObject({ status: 'timed_out', timedOut: true });
    let authorized = true;
    const grant = {
      ...scope,
      callId: 'revoked',
      validate: async () => {
        if (!authorized) throw Error('revoked');
      }
    };
    const revoke = await shell.run(grant, { script, waitMs: 200 });
    authorized = false;
    const final = await shell.wait(scope, revoke.executionId, 5000);
    expect(final).toMatchObject({ status: 'interrupted' });
    await new Promise((done) => setTimeout(done, 1600));
    await expect(readFile(join(root, 'leak'))).rejects.toMatchObject({ code: 'ENOENT' });
  });
});

it('returns incremental output at stable offsets across split Unicode and truncation', async () => {
  const { ShellOutput, shellOutputAfter } =
    await import('../packages/execution-plane/src/shell-output.js');
  const output = new ShellOutput();
  const bytes = Buffer.from('A🙂B');
  output.push(bytes.subarray(0, 3));
  const first = output.snapshot();
  expect(first.text).toBe('A');
  output.push(bytes.subarray(3));
  expect(shellOutputAfter(output.snapshot(), first.nextOffset)).toMatchObject({
    text: '🙂B',
    truncated: false
  });
  output.push(Buffer.alloc(40_000, 65));
  expect(shellOutputAfter(output.finish(), 0)).toMatchObject({
    text: 'A'.repeat(32_768),
    truncated: true
  });
});

it('refuses one call when the scope of a run has changed and repeats the decision on replay', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'keeco-execution-grants-'));
  const db = await SqliteDatabase.open(join(directory, 'test.sqlite'));
  try {
    const grants = await openSqliteExecutionGrants(db);
    const runId = newEntityId();
    const issue = (callId: string, current: string) =>
      grants.issue({ runId, callId, scope: current }, (previous) =>
        executionPolicy.decide({
          scope: { kind: 'project', root: directory, directories: [] },
          httpsHosts: ['example.com'],
          continuity: { previous, current },
          toolchains: [],
          host
        })
      );
    expect(await issue('first', 'a')).toMatchObject({
      kind: 'grant',
      grant: { root: directory, repositoryMetadata: 'protected', httpsHosts: ['example.com'] }
    });
    expect(await issue('moved', 'b')).toMatchObject({ kind: 'refuse' });
    expect(await issue('moved', 'b')).toMatchObject({ kind: 'refuse' });
    expect(await issue('again', 'b')).toMatchObject({ kind: 'grant' });
    expect(await issue('first', 'a')).toMatchObject({ kind: 'grant' });
    expect(await issue('first', 'b')).toMatchObject({ kind: 'refuse' });
    expect(await issue('moved', 'a')).toMatchObject({ kind: 'refuse' });
  } finally {
    await db.close();
    await rm(directory, { recursive: true, force: true });
  }
});

it('refuses private IP literals and case/trailing-dot internal hosts before tunneling through an upstream proxy', async () => {
  const { createServer } = await import('node:http');
  const { openShellTunnel } = await import('../packages/execution-plane/src/shell-network.js');
  const received: string[] = [];
  const upstream = createServer();
  upstream.on('connect', (req, clientSocket) => {
    received.push(req.url ?? '');
    clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
    clientSocket.end();
  });
  await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  const address = upstream.address();
  if (!address || typeof address === 'string') throw new Error('unexpected_address');
  const proxyUrl = `http://127.0.0.1:${address.port}`;
  const controller = new AbortController();
  try {
    for (const host of [
      '127.0.0.1',
      '10.0.0.1',
      '192.168.1.1',
      '127.1',
      '::1',
      '[::1]',
      '[::ffff:127.0.0.1]',
      'LOCALHOST',
      'localhost.',
      'api.INTERNAL',
      'svc.local.'
    ]) {
      await expect(openShellTunnel(host, { proxyUrl }, controller.signal)).rejects.toThrow(
        'internal_address_refused'
      );
    }
    expect(received).toEqual([]);

    const socket = await openShellTunnel('registry.npmjs.org', { proxyUrl }, controller.signal);
    socket.destroy();
    expect(received).toEqual(['registry.npmjs.org:443']);
  } finally {
    controller.abort();
    upstream.closeAllConnections?.();
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
  }
});

it('maps worktree .git files and symlinked protected entries safely in bubblewrap arguments', async () => {
  const { bubblewrapArguments } =
    await import('../packages/execution-plane/src/shell-sandbox-linux.js');
  const base = await realpath(await mkdtemp(join(tmpdir(), 'keeco-bwrap-args-')));
  try {
    const root = join(base, 'project');
    const scratch = join(base, 'scratch');
    const owner = join(base, 'owner');
    const outside = join(base, 'outside-secret');
    await mkdir(join(root, 'real-keys'), { recursive: true });
    await mkdir(join(root, 'config'), { recursive: true });
    await mkdir(scratch, { recursive: true });
    await mkdir(owner, { recursive: true });
    await writeFile(outside, 'outside');
    await writeFile(join(root, '.git'), 'gitdir: /tmp/main/.git/worktrees/wt1\n');
    await writeFile(join(root, 'real-keys', 'id_rsa'), 'key');
    await writeFile(join(root, 'config', 'secret.txt'), 'secret');
    await symlink(join(root, 'real-keys'), join(root, '.ssh'));
    await symlink(join(root, 'config', 'secret.txt'), join(root, '.env'));
    await symlink('/nonexistent/secret', join(root, '.env.dangling'));
    await symlink(outside, join(root, '.env.outside'));
    await symlink(root, join(root, '.aws'));

    const grant = executionPolicy.isolated(root, memory);
    const { args } = await bubblewrapArguments({
      grant,
      scratch,
      owner,
      node: process.execPath,
      cwd: root,
      argv: ['/bin/sh', '-c', 'echo ok'],
      proxyPort: undefined,
      env: {}
    });

    const binds: Array<[string, string]> = [];
    for (let i = 0; i < args.length; i += 1) {
      if (args[i] === '--ro-bind') binds.push([args[i + 1]!, args[i + 2]!]);
    }
    const deniedFile = join(owner, 'denied', 'file');
    const deniedDir = join(owner, 'denied', 'directory');

    expect(binds).toContainEqual([deniedFile, join(root, '.git')]);
    expect(binds).toContainEqual([deniedDir, join(root, 'real-keys')]);
    expect(binds).toContainEqual([deniedFile, join(root, 'config', 'secret.txt')]);
    // Nested protected files inside an already-masked directory must not emit conflicting sub-binds.
    expect(binds).not.toContainEqual([deniedFile, join(root, 'real-keys', 'id_rsa')]);
    // Symlink paths themselves, dangling/outside targets, and root self-symlinks must not be bound.
    for (const unexpected of [
      join(root, '.ssh'),
      join(root, '.env'),
      join(root, '.env.dangling'),
      join(root, '.env.outside'),
      outside,
      root
    ]) {
      expect(binds.some(([, dst]) => dst === unexpected)).toBe(false);
    }
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

it('refuses scope.root or normalized paths that expose host.home and filters home-exposing toolchains', () => {
  const fakeHome = '/Users/alice';
  const testHost = { home: fakeHome, memoryBytes: memory };
  const project = '/Users/alice/workspace/app';

  for (const badRoot of [
    fakeHome,
    `${fakeHome}/`,
    `${fakeHome}/.`,
    `${project}/../..`,
    '/Users',
    '/',
    'relative/path'
  ]) {
    expect(
      executionPolicy.decide({
        scope: { kind: 'project', root: badRoot, directories: [] },
        toolchains: [],
        host: testHost
      })
    ).toMatchObject({ kind: 'refuse' });
  }

  for (const badDir of [`${fakeHome}/`, `${fakeHome}/.`, `${project}/../..`, '/Users/', '/']) {
    expect(
      executionPolicy.decide({
        scope: { kind: 'project', root: project, directories: [{ path: badDir, access: 'read' }] },
        toolchains: [],
        host: testHost
      })
    ).toMatchObject({ kind: 'refuse' });
  }

  const withToolchains = executionPolicy.decide({
    scope: { kind: 'project', root: project, directories: [] },
    toolchains: [
      { kind: 'local', directories: [`${fakeHome}/`], bin: [], env: {} },
      { kind: 'go', directories: [`${project}/../..`], bin: [], env: {} },
      { kind: 'uv', directories: ['/Users/alice/.local/bin'], bin: [], env: {} }
    ],
    host: testHost
  });
  expect(withToolchains).toMatchObject({ kind: 'grant' });
  if (withToolchains.kind === 'grant') {
    expect(withToolchains.grant.toolchains.map((t) => t.kind)).toEqual(['uv']);
  }

  // Sibling path sharing a string prefix with host.home must remain allowed.
  expect(
    executionPolicy.decide({
      scope: {
        kind: 'project',
        root: '/Users/alice2/app',
        directories: [{ path: '/Users/alice2/shared', access: 'read' }]
      },
      toolchains: [],
      host: testHost
    })
  ).toMatchObject({ kind: 'grant' });
});
