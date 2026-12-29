import { prepareLocalRepositoryPush } from './helpers/local-repository-push.js';
import { execFile, fork } from 'node:child_process';
import { promisify } from 'node:util';
import {
  mkdtemp,
  mkdir,
  rm,
  writeFile,
  readFile,
  realpath,
  lstat,
  symlink
} from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, expect, it, vi } from 'vitest';
import {
  RepositoryFetch,
  repositoryTrackingRef,
  RepositoryPush,
  RepositoryPushStore,
  NativeRepositoryPushTransport,
  repositoryPushOutcome
} from '@keeco/plugins/project-files';
import type { NativeRepositoryPushInput } from '@keeco/plugins/project-files';
import { SqliteDatabase } from '@keeco/storage/local';
import { newEntityId } from '@keeco/ids';
import { runRepositoryGit } from '../packages/plugins/dist/libraries/repository/repository-git-process-client.js';
const execute = promisify(execFile);
const dns = vi.hoisted(() => ({ address: '8.8.8.8', blocked: false, started: false }));
vi.mock('node:dns/promises', () => ({
  lookup: async () => {
    dns.started = true;
    if (dns.blocked) return new Promise<never>(() => {});
    return [{ address: dns.address }];
  }
}));
const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  dns.address = '8.8.8.8';
  dns.blocked = false;
  dns.started = false;
  for (const action of cleanup.splice(0).reverse()) await action();
});
async function fixture() {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'keeco-push-transport-test-')));
  cleanup.push(() => rm(root, { recursive: true, force: true }));
  const gitPath = (await execute('which', ['git'])).stdout.trim();
  const work = join(root, 'work'),
    remote = join(root, 'remote.git'),
    bin = join(root, 'bin');
  await mkdir(work);
  await mkdir(bin);
  const env = {
    PATH: process.env.PATH,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_AUTHOR_NAME: 'Test',
    GIT_AUTHOR_EMAIL: 'test@example.invalid',
    GIT_COMMITTER_NAME: 'Test',
    GIT_COMMITTER_EMAIL: 'test@example.invalid'
  };
  const git = async (args: string[]) => {
    try {
      const result = await execute(gitPath, args, { cwd: work, env, timeout: 10000 });
      return { exitCode: 0, text: result.stdout };
    } catch (error) {
      const failure = error as { code: number; stdout: string };
      return { exitCode: failure.code, text: failure.stdout ?? '' };
    }
  };
  await git(['init', '-b', 'main']);
  await git(['init', '--bare', remote]);
  await writeFile(join(work, 'file.txt'), 'initial');
  await git(['add', '.']);
  await git(['commit', '-qm', 'initial']);
  const commit = (await git(['rev-parse', 'HEAD'])).text.trim();
  const audit = join(root, 'commands.jsonl');
  const helperProgram = `process.on('SIGTERM', () => {}); require('node:fs').writeFileSync(${JSON.stringify(join(root, 'helper.pid'))}, String(process.pid)); setInterval(() => {}, 1000);`;
  cleanup.push(async () => {
    const pid = Number(await readFile(join(root, 'helper.pid'), 'utf8').catch(() => ''));
    if (pid > 0) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // The worker normally removed this helper before fixture cleanup.
      }
    }
  });
  // Explicit test-only executable: map the fixed HTTPS URL to an isolated bare
  // repository while retaining the real worker, Git process and porcelain output.
  await writeFile(
    join(bin, 'git'),
    `#!${process.execPath}
const fs = require('node:fs'); const cp = require('node:child_process');
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(audit)}, JSON.stringify({ args, cwd: process.cwd(), auth: process.env.GIT_CONFIG_VALUE_0, global: process.env.GIT_CONFIG_GLOBAL, proxy: process.env.HTTPS_PROXY, node: process.env.NODE_OPTIONS })+'\\n');
if (args.includes('sleep-test')) { cp.spawn(process.execPath, ['-e', ${JSON.stringify(helperProgram)}], { stdio: 'ignore' }); setInterval(() => {}, 1000); }
else if (args.includes('overflow-test')) { process.stdout.write('x'.repeat(3*1024*1024)); }
else { const mapped = args.map(arg => ['https://github.com/owner/app.git', 'https://gitee.com/owner/app.git'].includes(arg) ? ${JSON.stringify(remote)} : arg);
const result = cp.spawnSync(${JSON.stringify(gitPath)}, ['-c', 'protocol.file.allow=always', ...mapped], { env: process.env, stdio: 'inherit' }); process.exit(result.status ?? 1); }
`,
    { mode: 0o700 }
  );
  vi.stubEnv('PATH', bin + ':' + process.env.PATH);
  vi.stubEnv('HTTPS_PROXY', 'http://must-not-be-used.invalid');
  vi.stubEnv('NODE_OPTIONS', '--must-not-be-inherited');
  const input: NativeRepositoryPushInput = {
    repository: {
      provider: 'github',
      externalId: '42',
      owner: 'owner',
      name: 'app',
      fullName: 'owner/app',
      description: '',
      private: true,
      archived: false,
      defaultBranch: 'main',
      updatedAt: null,
      webUrl: 'https://github.com/owner/app',
      cloneUrl: 'https://github.com/owner/app.git'
    },
    source: {
      root: work,
      gitDir: join(work, '.git'),
      identity: 'fixture',
      run: git,
      validate: async () => {}
    },
    login: 'owner',
    token: 'test-secret-only',
    signal: new AbortController().signal,
    validate: vi.fn(async () => {})
  };
  const open = async () => {
    const transport = await NativeRepositoryPushTransport.open(input);
    cleanup.push(() => transport.close());
    return transport;
  };
  const commands = async (): Promise<
    { args: string[]; cwd: string; auth?: string; proxy?: string; node?: string }[]
  > =>
    (await readFile(audit, 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
  const waitForHelper = () =>
    vi.waitFor(
      async () => {
        const pid = Number(await readFile(join(root, 'helper.pid'), 'utf8'));
        expect(pid).toBeGreaterThan(0);
        return pid;
      },
      { timeout: 5000 }
    );
  return { root, work, remote, git, input, open, commit, commands, waitForHelper };
}

it('uses a clean Git context and real isolated remote while ignoring source URL rewrites, helpers and hooks', async () => {
  const f = await fixture();
  const marker = join(f.root, 'must-not-run');
  await f.git(['config', 'url.https://wrong.invalid/.insteadOf', 'https://github.com/']);
  await f.git(['config', 'credential.helper', `!touch ${marker}`]);
  await writeFile(join(f.work, '.git/hooks/pre-push'), `#!/bin/sh\ntouch '${marker}'\n`, {
    mode: 0o700
  });
  const configuration = await readFile(join(f.work, '.git/config'));
  const index = await readFile(join(f.work, '.git/index'));
  const transport = await f.open();
  expect(await transport.head('feature/中文')).toBeNull();
  const result = await transport.send({
    commit: f.commit,
    branch: 'feature/中文',
    expectedRemote: null
  });
  expect(repositoryPushOutcome(result, 'feature/中文', f.commit)).toBe('succeeded');
  expect(await transport.head('feature/中文')).toBe(f.commit);
  expect(await readFile(join(f.work, '.git/config'))).toEqual(configuration);
  expect(await readFile(join(f.work, '.git/index'))).toEqual(index);
  await expect(lstat(marker)).rejects.toMatchObject({ code: 'ENOENT' });
  const commands = await f.commands();
  const remoteCommands = commands.filter((command) =>
    command.args.some((arg) => arg === 'push' || arg === 'ls-remote')
  );
  expect(remoteCommands.length).toBeGreaterThan(0);
  for (const command of commands) {
    expect(JSON.stringify(command.args)).not.toContain(f.input.token);
    expect(command.args).toContain('http.followRedirects=false');
    expect(command.args).toContain('http.curloptResolve=github.com:443:8.8.8.8');
    expect(command.proxy).toBeUndefined();
    expect(command.node).toBeUndefined();
    expect(command.cwd).not.toBe(f.work);
  }
  for (const command of remoteCommands)
    expect(command.auth).toBe(
      `Authorization: Basic ${Buffer.from('owner:test-secret-only').toString('base64')}`
    );
  expect(
    commands
      .filter((command) => !command.args.includes('push') && !command.args.includes('ls-remote'))
      .every((command) => !command.auth)
  ).toBe(true);
  await transport.close();
  await expect(lstat(commands[0]!.cwd)).rejects.toMatchObject({ code: 'ENOENT' });
});

it('supports the second provider and rejects a non-fast-forward independently of the caller', async () => {
  const f = await fixture();
  f.input.repository = {
    ...f.input.repository,
    provider: 'gitee',
    cloneUrl: 'https://gitee.com/owner/app.git',
    webUrl: 'https://gitee.com/owner/app'
  };
  const transport = await f.open();
  await transport.send({ commit: f.commit, branch: 'main', expectedRemote: null });
  await writeFile(join(f.work, 'file.txt'), 'second');
  await f.git(['commit', '-am', 'second']);
  const next = (await f.git(['rev-parse', 'HEAD'])).text.trim();
  expect(
    repositoryPushOutcome(
      await transport.send({ commit: next, branch: 'main', expectedRemote: f.commit }),
      'main',
      next
    )
  ).toBe('succeeded');
  await expect(
    transport.send({ commit: f.commit, branch: 'main', expectedRemote: next })
  ).rejects.toThrow(/历史/);
  expect(await transport.head('main')).toBe(next);
});

it('refuses credentials for mismatched origins and private DNS before launching any credentialed Git', async () => {
  const f = await fixture();
  await expect(
    NativeRepositoryPushTransport.open({
      ...f.input,
      repository: { ...f.input.repository, cloneUrl: 'https://evil.invalid/app.git' }
    })
  ).rejects.toThrow(/不一致/);
  dns.address = '127.0.0.1';
  await expect(f.open()).rejects.toThrow('解析到非公网地址，连接器调用已拒绝。');
  await expect(f.commands()).rejects.toMatchObject({ code: 'ENOENT' });
});

it('does not follow object alternates or symbolic links outside the approved source', async () => {
  const f = await fixture(),
    transport = await f.open();
  await writeFile(join(f.work, '.git/objects/info/alternates'), f.remote + '/objects\n');
  await expect(
    transport.send({ commit: f.commit, branch: 'main', expectedRemote: null })
  ).rejects.toThrow(/对象/);
  await rm(join(f.work, '.git/objects/info/alternates'));
  await symlink(f.remote, join(f.work, '.git/objects/linked'));
  await expect(
    transport.send({ commit: f.commit, branch: 'main', expectedRemote: null })
  ).rejects.toThrow(/对象/);
  expect((await f.commands()).some((command) => command.args.includes('push'))).toBe(false);
});

it('stops the real process group on cancellation, times out and bounds captured output', async () => {
  const f = await fixture();
  const env = { PATH: process.env.PATH, LC_ALL: 'C' };
  const controller = new AbortController();
  const running = runRepositoryGit({
    args: ['sleep-test'],
    cwd: f.root,
    env,
    signal: controller.signal,
    timeoutMs: 10000
  });
  const settled = running.then(
    () => null,
    (error: unknown) => error
  );
  const helperPid = await f.waitForHelper();
  expect(await f.commands()).toHaveLength(1);
  controller.abort();
  expect(await settled).toMatchObject({ message: expect.stringMatching(/已停止/) });
  await vi.waitFor(() => expect(() => process.kill(helperPid, 0)).toThrow());
  await expect(
    runRepositoryGit({
      args: ['sleep-test'],
      cwd: f.root,
      env,
      signal: new AbortController().signal,
      timeoutMs: 50
    })
  ).rejects.toThrow(/超时/);
  await expect(
    runRepositoryGit({
      args: ['overflow-test'],
      cwd: f.root,
      env,
      signal: new AbortController().signal,
      timeoutMs: 5000
    })
  ).rejects.toThrow(/完整/);
});

it('stops transport helpers when the owning host disconnects', async () => {
  const f = await fixture();
  const worker = fork(
    new URL(
      '../packages/plugins/dist/libraries/repository/repository-clone-process.js',
      import.meta.url
    ),
    ['--keeco-git-worker'],
    {
      env: { PATH: process.env.PATH },
      execArgv: [],
      stdio: ['ignore', 'ignore', 'ignore', 'ipc']
    }
  );
  const closed = new Promise<void>((resolve) => worker.once('exit', () => resolve()));
  cleanup.push(async () => {
    if (worker.connected) worker.disconnect();
    await closed;
  });
  worker.send({
    argv: ['sleep-test'],
    cwd: f.root,
    env: { PATH: process.env.PATH },
    capture: true,
    timeoutMs: 10000
  });
  const helperPid = await f.waitForHelper();
  worker.disconnect();
  await closed;
  await vi.waitFor(() => expect(() => process.kill(helperPid, 0)).toThrow());
});

it('runs the durable push engine through the actual isolated process transport without repeating a completed command', async () => {
  const f = await fixture(),
    transport = await f.open();
  const db = await SqliteDatabase.open(join(f.root, 'push.sqlite'));
  cleanup.push(() => db.close());
  const { ownerId } = await prepareLocalRepositoryPush(db),
    projectId = newEntityId();
  const engine = new RepositoryPush(
    projectId,
    f.input.repository,
    { ownerId, connectionId: newEntityId(), validate: f.input.validate },
    f.input.source,
    transport,
    new RepositoryPushStore(db, 'sqlite')
  );
  const review = await engine.review('main');
  const request = {
    projectId,
    owner: 'owner',
    repo: 'app',
    branch: 'main',
    expectedRevision: review.revision,
    commandKey: 'push-through-native-worker'
  };
  const result = await engine.push(request);
  expect(result).toMatchObject({ status: 'succeeded', writeAttempt: 'reported' });
  expect(await engine.push(request)).toEqual(result);
  expect((await f.commands()).filter((command) => command.args.includes('push'))).toHaveLength(1);
  expect(await transport.head('main')).toBe(f.commit);
});

it('fetches remote-only history in a clean context without touching work files, index, HEAD, tags or config', async () => {
  const f = await fixture();
  await f.git(['push', f.remote, 'HEAD:refs/heads/feature/中文']);
  const tree = (await f.git(['rev-parse', 'HEAD^{tree}'])).text.trim();
  const remoteCommit = (
    await f.git([`--git-dir=${f.remote}`, 'commit-tree', tree, '-p', f.commit, '-m', 'Remote only'])
  ).text.trim();
  await f.git([`--git-dir=${f.remote}`, 'update-ref', 'refs/heads/feature/中文', remoteCommit]);
  expect((await f.git(['cat-file', '-t', remoteCommit])).exitCode).not.toBe(0);
  await writeFile(join(f.work, 'file.txt'), 'staged');
  await f.git(['add', 'file.txt']);
  await writeFile(join(f.work, 'file.txt'), 'working');
  const marker = join(f.root, 'must-not-run');
  await f.git(['config', 'url.https://wrong.invalid/.insteadOf', 'https://github.com/']);
  await f.git(['config', 'credential.helper', `!touch ${marker}`]);
  await writeFile(
    join(f.work, '.git/hooks/reference-transaction'),
    `#!/bin/sh\ntouch '${marker}'\n`,
    { mode: 0o700 }
  );
  // The real host port disables repository hooks for all local commands as well.
  f.input.source.run = (args) => f.git(['-c', 'core.hooksPath=/dev/null', ...args]);
  const index = await readFile(join(f.work, '.git/index')),
    config = await readFile(join(f.work, '.git/config'));
  f.input.readOnly = true;
  const remote = await f.open();
  const verify = vi.fn(async () => {});
  const engine = new RepositoryFetch(
    f.input.repository,
    f.input.source,
    remote,
    f.input.validate,
    verify
  );
  const request = {
    projectId: newEntityId(),
    expectedRepositoryId: '42',
    owner: 'owner',
    repo: 'app',
    branch: 'feature/中文'
  };
  const result = await engine.fetch(request);
  expect(result).toMatchObject({
    commit: remoteCommit,
    localCommit: f.commit,
    ahead: 0,
    behind: 1,
    related: true,
    previousCommit: null,
    commits: [{ commit: remoteCommit, subject: 'Remote only' }]
  });
  expect(verify).toHaveBeenCalledTimes(1);
  const ref = repositoryTrackingRef(f.input.repository, request.branch);
  expect((await f.git(['rev-parse', ref])).text.trim()).toBe(remoteCommit);
  expect((await f.git(['rev-parse', 'HEAD'])).text.trim()).toBe(f.commit);
  expect(await readFile(join(f.work, 'file.txt'), 'utf8')).toBe('working');
  expect(await readFile(join(f.work, '.git/index'))).toEqual(index);
  expect(await readFile(join(f.work, '.git/config'))).toEqual(config);
  expect((await f.git(['tag', '--list'])).text).toBe('');
  await expect(lstat(marker)).rejects.toMatchObject({ code: 'ENOENT' });
  const fetchCommand = (await f.commands()).find((command) => command.args.includes('fetch'))!;
  expect(fetchCommand.auth).toContain('Basic ');
  expect(fetchCommand.args.join(' ')).not.toContain(f.input.token);
  await expect(
    remote.send({ commit: f.commit, branch: 'main', expectedRemote: null })
  ).rejects.toMatchObject({ code: 'project_denied' });
  const rewritten = (
    await f.git([`--git-dir=${f.remote}`, 'commit-tree', tree, '-m', 'New history'])
  ).text.trim();
  await f.git([`--git-dir=${f.remote}`, 'update-ref', 'refs/heads/feature/中文', rewritten]);
  expect(await engine.fetch(request)).toMatchObject({
    commit: rewritten,
    previousCommit: remoteCommit,
    related: false
  });
  expect((await f.git(['rev-parse', 'HEAD'])).text.trim()).toBe(f.commit);
});

it('refuses symbolic observation targets, stale updates and provider identity changes while retaining local branches', async () => {
  const f = await fixture();
  await f.git(['push', f.remote, 'HEAD:refs/heads/main']);
  const remote = await f.open();
  const request = {
    projectId: newEntityId(),
    expectedRepositoryId: '42',
    owner: 'owner',
    repo: 'app',
    branch: 'main'
  };
  const ref = repositoryTrackingRef(f.input.repository, request.branch);
  await f.git(['symbolic-ref', ref, 'refs/heads/main']);
  const untouched = vi.fn((branch: string) => remote.fetch(branch));
  await expect(
    new RepositoryFetch(
      f.input.repository,
      f.input.source,
      { fetch: untouched },
      f.input.validate,
      async () => {}
    ).fetch(request)
  ).rejects.toThrow();
  expect(untouched).not.toHaveBeenCalled();
  await f.git(['symbolic-ref', '--delete', ref]);
  const tree = (await f.git(['rev-parse', 'HEAD^{tree}'])).text.trim();
  const competing = (
    await f.git(['commit-tree', tree, '-p', f.commit, '-m', 'Competing observation'])
  ).text.trim();
  const race = {
    fetch: async (branch: string) => {
      const commit = await remote.fetch(branch);
      await f.git(['update-ref', ref, competing]);
      return commit;
    }
  };
  await expect(
    new RepositoryFetch(
      f.input.repository,
      f.input.source,
      race,
      f.input.validate,
      async () => {}
    ).fetch(request)
  ).rejects.toMatchObject({ code: 'project_conflict' });
  expect((await f.git(['rev-parse', ref])).text.trim()).toBe(competing);
  await expect(
    new RepositoryFetch(f.input.repository, f.input.source, remote, f.input.validate, async () => {
      throw Error('identity changed');
    }).fetch(request)
  ).rejects.toThrow('identity changed');
  expect((await f.git(['rev-parse', ref])).text.trim()).toBe(competing);
  expect((await f.git(['rev-parse', 'HEAD'])).text.trim()).toBe(f.commit);
  await expect(remote.fetch('missing')).rejects.toMatchObject({ code: 'project_unavailable' });
});

it('imports fetch objects into the shared object directory of a linked worktree', async () => {
  const f = await fixture();
  await f.git(['push', f.remote, 'HEAD:refs/heads/main']);
  const linked = join(f.root, 'linked');
  await f.git(['worktree', 'add', '-b', 'topic', linked]);
  const gitDir = (await f.git(['-C', linked, 'rev-parse', '--absolute-git-dir'])).text.trim();
  f.input.source = {
    ...f.input.source,
    root: linked,
    gitDir,
    commonDir: join(f.work, '.git'),
    run: (args) => f.git(['-C', linked, ...args])
  };
  const tree = (await f.git(['rev-parse', 'HEAD^{tree}'])).text.trim();
  const commit = (
    await f.git([
      `--git-dir=${f.remote}`,
      'commit-tree',
      tree,
      '-p',
      f.commit,
      '-m',
      'Remote advance'
    ])
  ).text.trim();
  await f.git([`--git-dir=${f.remote}`, 'update-ref', 'refs/heads/main', commit]);
  const remote = await f.open();
  const result = await new RepositoryFetch(
    f.input.repository,
    f.input.source,
    remote,
    f.input.validate,
    async () => {}
  ).fetch({
    projectId: newEntityId(),
    expectedRepositoryId: '42',
    owner: 'owner',
    repo: 'app',
    branch: 'main'
  });
  expect(result).toMatchObject({ commit, behind: 1 });
  expect((await f.git(['-C', linked, 'rev-parse', 'HEAD'])).text.trim()).toBe(f.commit);
});

it('keeps branch aliases independent and refuses filesystem links in observation references', async () => {
  const f = await fixture();
  const first = repositoryTrackingRef(f.input.repository, 'topic'),
    nested = repositoryTrackingRef(f.input.repository, 'topic/sub');
  expect(nested.startsWith(first + '/')).toBe(false);
  expect(first).not.toBe(nested);
  const outside = join(f.root, 'outside');
  await mkdir(outside);
  await symlink(outside, join(f.work, '.git/refs/keeco'));
  const remote = { fetch: vi.fn(async () => f.commit) };
  await expect(
    new RepositoryFetch(
      f.input.repository,
      f.input.source,
      remote,
      f.input.validate,
      async () => {}
    ).fetch({
      projectId: newEntityId(),
      expectedRepositoryId: '42',
      owner: 'owner',
      repo: 'app',
      branch: 'main'
    })
  ).rejects.toMatchObject({ code: 'project_unavailable' });
  expect(remote.fetch).not.toHaveBeenCalled();
});

it('cancels address resolution before creating a credentialed Git worker', async () => {
  const f = await fixture();
  dns.blocked = true;
  const controller = new AbortController();
  f.input.signal = controller.signal;
  const opening = NativeRepositoryPushTransport.open(f.input);
  const rejected = expect(opening).rejects.toMatchObject({ code: 'project_unavailable' });
  await vi.waitFor(() => expect(dns.started).toBe(true));
  controller.abort();
  await rejected;
  await expect(readFile(join(f.root, 'commands.jsonl'))).rejects.toMatchObject({ code: 'ENOENT' });
});
