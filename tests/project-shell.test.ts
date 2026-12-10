import { mkdtemp, mkdir, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Context } from '@keeco/cordis';
import { SqliteDatabase } from '@keeco/storage/local';
import { LocalProjectShell, createProjectShellPlugin } from '@keeco/execution-plane';
import { newEntityId } from '@keeco/ids';
import type { ProjectShellScope } from '@keeco/plugins/project-files';

it.each(['projectId', 'folderRevision'] as const)(
  'refuses stale shell %s before execution and permits a corrected dispatch',
  async (field) => {
    const directory = await mkdtemp(join(tmpdir(), 'keeco-shell-dispatch-'));
    const db = await SqliteDatabase.open(join(directory, 'test.sqlite'));
    const ctx = new Context();
    const scope: ProjectShellScope = {
      actor: { tenantId: newEntityId(), userId: newEntityId() },
      projectId: newEntityId(),
      sessionId: newEntityId(),
      runId: newEntityId(),
      callId: 'shell-dispatch',
      root: directory,
      folderRevision: 1,
      validate: async () => {}
    };
    let args = { projectId: scope.projectId, folderRevision: 1, script: 'printf done' };
    args = { ...args, [field]: field === 'projectId' ? newEntityId() : 0 };
    const run = vi.spyOn(LocalProjectShell.prototype, 'run').mockResolvedValue({
      executionId: newEntityId(),
      status: 'completed',
      exitCode: 0
    } as never);
    try {
      await ctx.plugin(createProjectShellPlugin(db, {}, async () => ({ scope, args })));
      await expect(ctx.shell.invoke('project.shell.run', {} as never)).rejects.toMatchObject({
        code: 'DISPATCH_REFUSED',
        message: expect.stringContaining('命令尚未执行')
      });
      expect(run).not.toHaveBeenCalled();
      expect((await db.query('SELECT id FROM project_shell_executions')).rows).toEqual([]);
      args = { ...args, projectId: scope.projectId, folderRevision: 1 };
      await expect(ctx.shell.invoke('project.shell.run', {} as never)).resolves.toMatchObject({
        status: 'completed',
        exitCode: 0
      });
      expect(run).toHaveBeenCalledTimes(1);
    } finally {
      run.mockRestore();
      await ctx.fiber.dispose();
      await db.close();
      await rm(directory, { recursive: true, force: true });
    }
  }
);

describe.skipIf(process.platform !== 'darwin')('personal project shell', () => {
  let directory: string,
    root: string,
    db: SqliteDatabase,
    shell: LocalProjectShell,
    scope: ProjectShellScope;
  beforeEach(async () => {
    directory = await realpath(await mkdtemp(join(tmpdir(), 'keeco-project-shell-test-')));
    root = join(directory, 'project');
    await mkdir(root);
    db = await SqliteDatabase.open(join(directory, 'test.sqlite'));
    shell = new LocalProjectShell(db);
    await shell.initialize();
    scope = {
      actor: { tenantId: newEntityId(), userId: newEntityId() },
      projectId: newEntityId(),
      sessionId: newEntityId(),
      runId: newEntityId(),
      callId: 'start',
      root,
      folderRevision: 1,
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
      "SELECT json_extract(result,'$.sourceChanged') AS changed FROM project_shell_executions WHERE id=?",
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
    shell = new LocalProjectShell(db);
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
    await import('../packages/execution-plane/src/project-shell-output.js');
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

it('refuses private IP literals and case/trailing-dot internal hosts before tunneling through an upstream proxy', async () => {
  const { createServer } = await import('node:http');
  const { openShellTunnel } =
    await import('../packages/execution-plane/src/project-shell-network.js');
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
