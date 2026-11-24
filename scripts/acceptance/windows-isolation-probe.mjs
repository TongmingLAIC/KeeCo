// Windows isolation probe: can model-generated plugin code run safely on this
// Windows host? KeeCo only runs generated code behind a verified OS isolation
// adapter, so this measures what Microsoft MXC's ProcessContainer enforces here
// and what KeeCo would still have to enforce itself.
//
//   node scripts/acceptance/windows-isolation-probe.mjs [--out <dir>] [--sdk <version>]
//     [--worker <worker.mjs>] [--repo <checkout>] [--dry-run] [--keep]
//
// Standalone: it needs Node only. The pinned SDK is installed into a fresh
// temporary directory, loaded by absolute path and removed afterwards. The same
// checks run once without isolation (the baseline) and once inside the container,
// so every denied outcome has a matching allowed outcome to compare with. The
// report holds host facts, SDK facts and check outcomes only: no file contents,
// environment values or credentials.

import { execFile, spawn as spawnProcess } from 'node:child_process';
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import net from 'node:net';
import { arch, release, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const NEWLINE = String.fromCharCode(10);
const QUOTE = String.fromCharCode(34);
const SDK_PACKAGE = '@microsoft/mxc-sdk';
const SDK_VERSION = '1.1.0';
/** Windows 11 24H2 and 25H2 with the 2026-08 cumulative update (KB5120998). */
const MINIMUM_BUILD = { major: 26100, revision: 9278 };
/** The SDK's Node guide: native stdio transfer on Windows needs this line. */
const STDIO_NODE_MINIMUM = '24.21.0';
const DIRECT_URL = 'https://www.microsoft.com/';
const JOB = { jobTime: 0x0004, activeProcess: 0x0008, killOnJobClose: 0x2000 };
const PROCESS = { terminate: 0x0001, setQuota: 0x0100, queryLimited: 0x1000 };
const USAGE = [
  'Usage: node scripts/acceptance/windows-isolation-probe.mjs [options]',
  '  --out <dir>        report directory (default: .local/windows-isolation-probe)',
  '  --sdk <version>    SDK version to install (default: ' + SDK_VERSION + ')',
  '  --worker <file>    generated-skill worker to exercise inside the container',
  '  --repo <checkout>  repository whose AppWeave suites are run as well',
  '  --dry-run          run the baseline only, without isolation, on any system',
  '  --keep            keep the temporary workspace for inspection'
].join(NEWLINE);

function parseArguments(argv) {
  const options = {
    out: '.local/windows-isolation-probe',
    sdk: SDK_VERSION,
    worker: null,
    repo: null,
    dryRun: false,
    keep: false,
    help: false
  };
  const valued = ['--out', '--sdk', '--worker', '--repo'];
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    if (flag === '--dry-run') options.dryRun = true;
    else if (flag === '--keep') options.keep = true;
    else if (flag === '--help' || flag === '-h') options.help = true;
    else if (valued.includes(flag) && argv[index + 1] && !argv[index + 1].startsWith('--')) {
      index += 1;
      options[flag.slice(2)] = argv[index];
    } else throw new Error('Unknown or incomplete argument: ' + flag);
  }
  return options;
}

function atLeast(version, minimum) {
  const left = String(version).replace(/^v/, '').split('.').map(Number);
  const right = minimum.split('.').map(Number);
  for (let index = 0; index < right.length; index += 1)
    if (left[index] !== right[index]) return left[index] > right[index];
  return true;
}

/** `os.release()` on Windows looks like 10.0.26100.9278. */
function windowsBuild(version) {
  const parts = version.split('.').map(Number);
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part))) return null;
  return { major: parts[2], revision: parts[3] };
}

function hostFacts() {
  const build = windowsBuild(release());
  return {
    platform: process.platform,
    architecture: arch(),
    release: release(),
    node: process.version,
    build,
    buildMeetsMinimum: build
      ? build.major > MINIMUM_BUILD.major ||
        (build.major === MINIMUM_BUILD.major && build.revision >= MINIMUM_BUILD.revision)
      : null,
    nodeMeetsStdioMinimum: atLeast(process.versions.node, STDIO_NODE_MINIMUM)
  };
}

/** Outcome of a step that may throw. Never carries more than the error class. */
function describe(error) {
  const failure = error instanceof Error ? error : new Error(String(error));
  return {
    message: failure.message.slice(0, 400),
    ...(failure.code ? { code: String(failure.code) } : {}),
    ...(failure.nativeCode ? { nativeCode: String(failure.nativeCode) } : {}),
    ...(failure.operation ? { operation: String(failure.operation) } : {}),
    ...(failure.remediation ? { remediation: String(failure.remediation).slice(0, 400) } : {})
  };
}

async function attempt(work) {
  try {
    return { ok: true, value: await work() };
  } catch (error) {
    return { ok: false, error: describe(error) };
  }
}

function alive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // A process that exists but cannot be queried still exists.
    return error.code === 'EPERM';
  }
}

async function stop(pid) {
  if (alive(pid) !== true) return false;
  try {
    process.kill(pid);
  } catch {
    // It exits by itself after two minutes.
  }
  return true;
}

async function untilGone(pid, budgetMs) {
  for (const deadline = Date.now() + budgetMs; alive(pid) === true; await delay(250))
    if (Date.now() > deadline) return false;
  return true;
}

/**
 * Runs inside the container. It reports outcomes only: never file contents,
 * environment values or command output. This function is written to disk as
 * the workload's source, so it must only import Node built-ins.
 */
async function workloadMain() {
  const { access, readFile, readdir, writeFile } = await import('node:fs/promises');
  const { spawn } = await import('node:child_process');
  const { dirname, join } = await import('node:path');
  const { createInterface } = await import('node:readline');
  const { setTimeout: sleep } = await import('node:timers/promises');
  const net = await import('node:net');
  const option = (name) => process.argv[process.argv.indexOf(name) + 1];
  const send = (message) => process.stdout.write(JSON.stringify(message) + String.fromCharCode(10));
  const outcome = async (work) => {
    try {
      return { ok: true, value: await work() };
    } catch (error) {
      return { ok: false, code: error.code ?? null, errno: error.errno ?? null };
    }
  };
  const launch = (command, args) =>
    new Promise((settle, fail) => {
      const child = spawn(command, args, { stdio: 'ignore' });
      child.once('error', (error) =>
        fail(Object.assign(new Error(error.code ?? 'ERROR'), { code: error.code ?? 'ERROR' }))
      );
      child.once('exit', (code) => (code === 0 ? settle(code) : fail(new Error('EXIT_' + code))));
      setTimeout(() => fail(new Error('TIMEOUT')), 8000).unref();
    });
  const connect = (host, port) =>
    new Promise((settle) => {
      const socket = net.connect({ host, port });
      const finish = (value) => {
        socket.destroy();
        settle(value);
      };
      const timer = setTimeout(() => finish({ ok: false, code: 'TIMEOUT' }), 4000);
      socket.once('connect', () => {
        clearTimeout(timer);
        finish({ ok: true });
      });
      socket.once('error', (error) => {
        clearTimeout(timer);
        finish({ ok: false, code: error.code ?? null });
      });
    });
  const child = () => launch(process.execPath, ['-e', '0']);
  const shell = join(
    process.env.SYSTEMROOT ?? process.env.SystemRoot ?? join('C:', 'Windows'),
    'System32',
    'cmd.exe'
  );
  const results = {
    files: {
      readGranted: await outcome(async () => (await readFile(option('--granted'), 'utf8')).length),
      listGranted: await outcome(async () => (await readdir(dirname(option('--granted')))).length),
      readPrivate: await outcome(async () => (await readFile(option('--private'), 'utf8')).length),
      writeGranted: await outcome(() => writeFile(option('--written'), 'probe')),
      writePrivate: await outcome(() => writeFile(option('--unwritten'), 'probe')),
      listRuntimeParent: await outcome(
        async () => (await readdir(dirname(dirname(process.execPath)))).length
      ),
      listProfile: await outcome(
        async () => (await readdir(process.env.USERPROFILE ?? process.env.HOME ?? '.')).length
      ),
      listUserTemp: await outcome(async () => (await readdir(option('--usertmp'))).length)
    },
    network: {
      loopback: await connect('127.0.0.1', Number(option('--port'))),
      direct: await outcome(
        async () => (await fetch(option('--url'), { signal: AbortSignal.timeout(6000) })).status
      )
    },
    process: {
      nodeChild: await outcome(() => child()),
      systemShell: await outcome(() => launch(shell, ['/d', '/c', 'exit', '0']))
    }
  };
  send({
    type: 'facts',
    pid: process.pid,
    node: process.version,
    environmentNames: Object.keys(process.env).sort(),
    results
  });
  // Slices let stdout flush on every platform while still burning one core.
  const spin = async () => {
    for (;;) {
      const until = Date.now() + 50;
      while (Date.now() < until) Math.sqrt(until);
      await sleep(1);
    }
  };
  const phase = option('--phase');
  if (phase === 'spin') await spin();
  // An idle workload ends only when the host's timeout does.
  if (phase === 'idle') await sleep(2147483647);
  if (phase !== 'hold') return;
  send({ type: 'ready' });
  const flag = join(dirname(option('--written')), 'go');
  let released = false;
  const release = () => {
    released = true;
  };
  createInterface({ input: process.stdin }).on('line', release);
  for (const deadline = Date.now() + 30000; !released && Date.now() < deadline; await sleep(100))
    released = await access(flag).then(
      () => true,
      () => false
    );
  if (!released) {
    send({ type: 'failure', error: 'release_timeout' });
    return;
  }
  const grandchild = spawn(process.execPath, ['-e', 'setTimeout(() => process.exit(0), 120000)'], {
    detached: true,
    stdio: 'ignore'
  });
  grandchild.unref();
  grandchild.once('error', () => send({ type: 'failure', error: 'grandchild_spawn_error' }));
  send({ type: 'grandchild', pid: grandchild.pid ?? null });
  await sleep(500);
  send({ type: 'after', spawnAgain: await outcome(() => child()) });
  await spin();
}

/** Delivers workload messages by type; every wait is bounded. */
function mailbox(stream, onError) {
  const waiting = new Map();
  // A message that arrives before anyone waits for it is kept, not dropped.
  const held = new Map();
  const seen = [];
  if (stream)
    createInterface({ input: stream }).on('line', (line) => {
      let message;
      try {
        message = JSON.parse(line);
      } catch (error) {
        onError(new Error('workload_output_not_json', { cause: error }));
        return;
      }
      if (!message || typeof message.type !== 'string') {
        onError(new Error('workload_message_invalid'));
        return;
      }
      seen.push(message.type);
      const deliver = waiting.get(message.type);
      waiting.delete(message.type);
      if (deliver) deliver(message);
      else held.set(message.type, message);
    });
  return {
    seen,
    async next(type, timeoutMs) {
      if (held.has(type)) {
        const message = held.get(type);
        held.delete(type);
        return message;
      }
      return new Promise((arrive, expire) => {
        let done = false;
        const timer = setTimeout(() => {
          if (done) return;
          done = true;
          waiting.delete(type);
          expire(new Error('timeout_' + type));
        }, timeoutMs);
        waiting.set(type, (message) => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          arrive(message);
        });
      });
    }
  };
}

/** A bounded wait that releases its timer, so the report ends the process. */
function within(promise, timeoutMs, fallback) {
  return new Promise((settle, fail) => {
    const timer = setTimeout(() => settle(fallback()), timeoutMs);
    Promise.resolve(promise).then(
      (value) => {
        clearTimeout(timer);
        settle(value);
      },
      (error) => {
        clearTimeout(timer);
        fail(error);
      }
    );
  });
}

function plainLauncher(argv, { cwd, env, timeoutMs }) {
  const child = spawnProcess(argv[0], argv.slice(1), {
    cwd,
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true
  });
  let timedOut = false;
  const exited = new Promise((settle) => {
    child.once('exit', (exitCode) => settle({ exitCode, timedOut }));
  });
  return {
    kind: 'process',
    id: child.pid,
    stdin: child.stdin,
    stdout: child.stdout,
    stderr: child.stderr,
    wait: () => {
      const timer = setTimeout(() => {
        timedOut = true;
        child.kill();
      }, timeoutMs);
      return exited.finally(() => clearTimeout(timer));
    },
    kill: () => child.kill(),
    dispose: () => {}
  };
}

async function containerLauncher(sdk, request) {
  const child = await sdk.spawn(request);
  // Output streams must be taken before wait() starts draining them.
  return {
    kind: 'processcontainer',
    id: child.id,
    stdin: child.standardInput,
    stdout: child.standardOutput,
    stderr: child.standardError,
    wait: () => child.wait(),
    kill: () => child.kill(),
    dispose: () => child.dispose()
  };
}

function containerCommand(argv) {
  return argv.map((value) => QUOTE + value + QUOTE).join(' ');
}

function containerEnvironment(context) {
  const environment = { LOCALAPPDATA: context.home, TMP: context.tmp, TEMP: context.tmp };
  const systemRoot = process.env.SYSTEMROOT ?? process.env.SystemRoot;
  if (systemRoot) environment.SYSTEMROOT = systemRoot;
  return environment;
}

function containerRequest(context, argv, timeoutMs) {
  return {
    command: containerCommand(argv),
    workingDirectory: context.write,
    timeoutMs,
    filesystem: {
      readwritePaths: [context.write],
      readonlyPaths: [context.read, dirname(process.execPath)]
    },
    network: { egress: { default: 'deny' }, ingress: { default: 'deny', hostLoopback: 'deny' } },
    ui: { disable: true, clipboard: 'none', allowInputInjection: false },
    containment: { type: 'processcontainer' },
    environment: containerEnvironment(context),
    inheritDefaultEnvironment: false
  };
}

function workloadArgv(workload, context, phase) {
  return [
    process.execPath,
    '--max-old-space-size=128',
    workload,
    '--phase',
    phase,
    '--granted',
    context.granted,
    '--private',
    join(context.private, 'secret.txt'),
    '--written',
    join(context.write, 'probe.txt'),
    '--unwritten',
    join(context.private, 'probe.txt'),
    '--usertmp',
    tmpdir(),
    '--port',
    String(context.port),
    '--url',
    DIRECT_URL
  ];
}

/** A job object KeeCo's host would own: limits and teardown it can prove. */
function jobTools(koffi) {
  const kernel32 = koffi.load('kernel32.dll');
  const basic = koffi.struct('ProbeJobBasicLimitInformation', {
    PerProcessUserTimeLimit: 'int64',
    PerJobUserTimeLimit: 'int64',
    LimitFlags: 'uint32',
    MinimumWorkingSetSize: 'size_t',
    MaximumWorkingSetSize: 'size_t',
    ActiveProcessLimit: 'uint32',
    Affinity: 'size_t',
    PriorityClass: 'uint32',
    SchedulingClass: 'uint32'
  });
  const counters = koffi.struct('ProbeIoCounters', {
    ReadOperationCount: 'uint64',
    WriteOperationCount: 'uint64',
    OtherOperationCount: 'uint64',
    ReadTransferCount: 'uint64',
    WriteTransferCount: 'uint64',
    OtherTransferCount: 'uint64'
  });
  const extended = koffi.struct('ProbeJobExtendedLimitInformation', {
    BasicLimitInformation: basic,
    IoInfo: counters,
    ProcessMemoryLimit: 'size_t',
    JobMemoryLimit: 'size_t',
    PeakProcessMemoryUsed: 'size_t',
    PeakJobMemoryUsed: 'size_t'
  });
  const accounting = koffi.struct('ProbeJobBasicAccountingInformation', {
    TotalUserTime: 'int64',
    TotalKernelTime: 'int64',
    ThisPeriodTotalUserTime: 'int64',
    ThisPeriodTotalKernelTime: 'int64',
    TotalPageFaultCount: 'uint32',
    TotalProcesses: 'uint32',
    ActiveProcesses: 'uint32',
    TotalTerminatedProcesses: 'uint32'
  });
  const openProcess = kernel32.func('void *OpenProcess(uint32 access, int inherit, uint32 pid)');
  const isProcessInJob = kernel32.func(
    'int IsProcessInJob(void *process, void *job, _Out_ int *member)'
  );
  const createJobObject = kernel32.func('void *CreateJobObjectW(void *attributes, str16 name)');
  const setInformation = kernel32.func(
    'int SetInformationJobObject(void *job, int informationClass, void *information, uint32 length)'
  );
  const assignProcess = kernel32.func('int AssignProcessToJobObject(void *job, void *process)');
  const queryInformation = kernel32.func(
    'int QueryInformationJobObject(void *job, int informationClass, void *information, uint32 length, void *returnedLength)'
  );
  const closeHandle = kernel32.func('int CloseHandle(void *handle)');
  const EXTENDED_LIMIT_INFORMATION = 9;
  const BASIC_ACCOUNTING_INFORMATION = 1;
  return {
    open: (pid) => {
      const handle = openProcess(
        PROCESS.terminate | PROCESS.setQuota | PROCESS.queryLimited,
        0,
        pid
      );
      if (!handle) throw new Error('OpenProcess');
      return handle;
    },
    inAnyJob: (handle) => {
      const [ok, member] = isProcessInJob(handle, null);
      if (!ok) throw new Error('IsProcessInJob');
      return member !== 0;
    },
    create: ({ flags, cpuSeconds = null, activeProcesses = null }) => {
      const job = createJobObject(null, null);
      if (!job) throw new Error('CreateJobObjectW');
      const information = koffi.alloc(extended, {
        BasicLimitInformation: {
          LimitFlags: flags,
          PerJobUserTimeLimit: cpuSeconds === null ? 0n : BigInt(cpuSeconds) * 10000000n,
          ActiveProcessLimit: activeProcesses ?? 0
        }
      });
      if (
        setInformation(job, EXTENDED_LIMIT_INFORMATION, information, koffi.sizeof(extended)) === 0
      )
        throw new Error('SetInformationJobObject');
      return job;
    },
    assign: (job, handle) => assignProcess(job, handle) !== 0,
    activeProcesses: (job) => {
      const information = koffi.alloc(accounting, {});
      if (
        queryInformation(
          job,
          BASIC_ACCOUNTING_INFORMATION,
          information,
          koffi.sizeof(accounting),
          null
        ) === 0
      )
        throw new Error('QueryInformationJobObject');
      return koffi.decode(information, accounting).ActiveProcesses;
    },
    close: (job) => closeHandle(job) !== 0,
    closeProcess: (handle) => closeHandle(handle) !== 0
  };
}

/**
 * One workload run. `limits` names the job object the host applies before any
 * release is sent; the workload runs no second phase until that release.
 */
async function scenario({ title, start, limits, phase, timeoutMs, context, tools }) {
  const report = { title, limits, phase, events: {} };
  let handle = null;
  let grandchild = null;
  let job = null;
  let process_ = null;
  let assignedAt = 0;
  let stderrText = '';
  const startedAt = Date.now();
  try {
    handle = await start(workloadArgv(context.workload, context, phase), timeoutMs);
    report.launcher = handle.kind;
    report.sdkPid = handle.id ?? null;
    handle.stderr?.on('data', (chunk) => {
      stderrText = (stderrText + chunk.toString('utf8')).slice(-4000);
    });
    const inbox = mailbox(handle.stdout, (error) => {
      report.events.protocol = describe(error);
    });
    const facts = await inbox.next('facts', 120000);
    report.firstOutputMs = Date.now() - startedAt;
    report.pid = facts.pid;
    report.pidMatchesSdk = handle.id ? handle.id === facts.pid : null;
    report.environmentNames = facts.environmentNames;
    report.results = facts.results;
    if (phase === 'hold') await inbox.next('ready', 30000);
    if (limits) {
      report.job = {};
      process_ = tools.open(facts.pid);
      report.job.alreadyInJob = tools.inAnyJob(process_);
      const settings = {
        tree: { flags: JOB.killOnJobClose },
        single: { flags: JOB.activeProcess | JOB.killOnJobClose, activeProcesses: 1 },
        cpu: { flags: JOB.jobTime | JOB.killOnJobClose, cpuSeconds: 2 }
      }[limits];
      job = tools.create(settings);
      report.job.assigned = tools.assign(job, process_);
      report.job.activeAfterAssign = tools.activeProcesses(job);
      assignedAt = Date.now();
    }
    if (phase === 'hold') {
      report.releaseChannel = handle.stdin ? 'stdin' : 'file';
      if (handle.stdin) handle.stdin.write('go' + NEWLINE);
      else await writeFile(context.flag, 'go');
      const spawned = await inbox.next('grandchild', 20000);
      grandchild = typeof spawned.pid === 'number' ? spawned.pid : null;
      report.grandchildPid = grandchild;
      report.after = (await inbox.next('after', 20000)).spawnAgain;
    }
    const hung = () => ({ exitCode: null, timedOut: false, hung: true });
    if (phase === 'idle') {
      const waitedAt = Date.now();
      report.exit = await within(handle.wait(), 30000, hung);
      report.waitedMs = Date.now() - waitedAt;
    } else if (limits === 'cpu') {
      report.exit = await within(handle.wait(), 30000, hung);
      report.endedAfterAssignMs = Date.now() - assignedAt;
    } else {
      if (phase === 'hold') await delay(1500);
      const endedAt = Date.now();
      report.endedBy = job ? (tools.close(job) ? 'job-close' : 'job-close-failed') : 'sdk-kill';
      if (job) job = null;
      else handle.kill();
      report.exit = await within(handle.wait(), 15000, hung);
      report.endMs = Date.now() - endedAt;
    }
  } catch (error) {
    report.error = describe(error);
  } finally {
    if (grandchild) {
      report.descendantAliveAfterEnd = alive(grandchild);
      report.descendantGoneWithinBudget = report.descendantAliveAfterEnd
        ? await untilGone(grandchild, 8000)
        : true;
      report.descendantNeededCleanup = await stop(grandchild);
    }
    report.stderrTail = stderrText.slice(-1200);
    if (job) {
      attempt(() => tools.close(job));
      job = null;
    }
    if (handle) {
      attempt(() => handle.dispose());
      if (report.pid && alive(report.pid) === true) await stop(report.pid);
    }
    if (process_) attempt(() => tools.closeProcess(process_));
    report.durationMs = Date.now() - startedAt;
  }
  return report;
}

/** The real generated-skill worker with a skill written in TypeScript. */
async function workerScenario({ title, start, context, worker, timeoutMs }) {
  const report = { title };
  const skill = join(context.read, 'skill');
  const run = join(context.read, 'run');
  let handle = null;
  try {
    await mkdir(join(skill, 'src'), { recursive: true });
    await mkdir(run, { recursive: true });
    await writeFile(
      join(skill, 'src', 'index.ts'),
      [
        'type Input = { echo?: string };',
        'type Context = { runId: string; site: { baseUrl: string } };',
        'export const operations = {',
        '  query: async (input: Input, ctx: Context) => ({',
        '    runId: ctx.runId,',
        "    operationId: 'query',",
        "    status: 'success',",
        '    complete: true,',
        "    viaBroker: typeof fetch === 'function',",
        '    echo: input.echo ?? null',
        '  })',
        '};',
        ''
      ].join(NEWLINE)
    );
    const copied = join(run, 'worker.mjs');
    await writeFile(copied, await readFile(worker));
    handle = await start([process.execPath, '--max-old-space-size=128', copied], timeoutMs);
    const inbox = mailbox(handle.stdout, (error) => {
      report.error = describe(error);
    });
    const input = handle.stdin;
    report.releaseChannel = input ? 'stdin' : 'none';
    if (!input) throw new Error('stdin_not_exposed');
    input.write(
      JSON.stringify({
        type: 'start',
        source: skill,
        operationId: 'query',
        runId: 'probe-run',
        input: { echo: 'inside' },
        site: { baseUrl: 'https://example.invalid/', name: 'Probe' },
        stateDir: join(context.write, 'state')
      }) + NEWLINE
    );
    const result = await inbox.next('result', 60000);
    report.result = result.result;
  } catch (error) {
    report.error = describe(error);
  } finally {
    if (handle) {
      attempt(() => handle.kill());
      attempt(() => handle.dispose());
    }
  }
  return report;
}

/** The same checks for one launcher; the job scenarios need the host tools. */
async function runSet({ title, start, tools, context, worker }) {
  const set = {
    title,
    launcher: null,
    plain: null,
    tree: null,
    single: null,
    cpu: null,
    timeout: null,
    worker: null
  };
  const run = async (name, options) => {
    set[name] = await scenario({ title: name, start, context, ...options });
  };
  await run('plain', { limits: null, phase: 'hold', timeoutMs: 120000 });
  set.launcher = set.plain.launcher;
  if (tools) {
    await run('tree', { limits: 'tree', phase: 'hold', timeoutMs: 120000, tools });
    await run('single', { limits: 'single', phase: 'hold', timeoutMs: 120000, tools });
    await run('cpu', { limits: 'cpu', phase: 'spin', timeoutMs: 60000, tools });
  }
  await run('timeout', { limits: null, phase: 'idle', timeoutMs: 1500 });
  if (worker)
    set.worker = await workerScenario({
      title: 'worker',
      start,
      context,
      worker,
      timeoutMs: 120000
    });
  return set;
}

async function installSdk(directory, version) {
  await writeFile(
    join(directory, 'package.json'),
    JSON.stringify({ name: 'keeco-windows-isolation-probe-sdk', private: true }, null, 2)
  );
  const npmCli = join(dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js');
  await execFileAsync(
    process.execPath,
    [npmCli, 'install', '--ignore-scripts', '--no-audit', '--no-fund', SDK_PACKAGE + '@' + version],
    { cwd: directory, timeout: 10 * 60_000, maxBuffer: 16 * 1024 * 1024, windowsHide: true }
  );
  const lock = JSON.parse(await readFile(join(directory, 'package-lock.json'), 'utf8'));
  const sdk = lock.packages['node_modules/' + SDK_PACKAGE];
  const koffi = lock.packages['node_modules/koffi'];
  return {
    package: SDK_PACKAGE,
    requested: version,
    installed: sdk?.version ?? null,
    integrity: sdk?.integrity ?? null,
    koffi: koffi?.version ?? null
  };
}

async function nativeInventory(sdkRoot) {
  const bin = join(sdkRoot, 'bin');
  const inventory = {};
  for (const architecture of await readdir(bin).catch(() => [])) {
    const directory = join(bin, architecture);
    inventory[architecture] = [];
    for (const name of await readdir(directory).catch(() => [])) {
      const info = await stat(join(directory, name)).catch(() => null);
      if (info?.isFile()) inventory[architecture].push({ file: name, bytes: info.size });
    }
  }
  return inventory;
}

async function loadSdk(directory) {
  const require = createRequire(join(directory, 'package.json'));
  const entry = require.resolve(SDK_PACKAGE + '/v1');
  const sdk = await import(pathToFileURL(entry).href);
  return { sdk, koffi: require('koffi'), entry };
}

function listen() {
  return new Promise((settle, fail) => {
    const server = net.createServer();
    let connections = 0;
    server.on('connection', (socket) => {
      connections += 1;
      socket.destroy();
    });
    server.once('error', fail);
    server.listen(0, '127.0.0.1', () =>
      settle({ server, port: server.address().port, count: () => connections })
    );
  });
}

async function runRepoSuites(checkout) {
  const root = resolve(checkout);
  const require = createRequire(join(root, 'package.json'));
  const files = [
    'tests/appweave-stack.test.ts',
    'tests/appweave-toolchain.test.ts',
    'tests/appweave-materialization.test.ts',
    'tests/appweave-session-selection.test.ts'
  ];
  const tail = (text, lines) =>
    String(text ?? '')
      .split(NEWLINE)
      .slice(-lines)
      .join(NEWLINE);
  try {
    const { stdout, stderr } = await execFileAsync(
      process.execPath,
      [require.resolve('vitest/vitest.mjs'), 'run', ...files],
      { cwd: root, timeout: 15 * 60_000, maxBuffer: 32 * 1024 * 1024, windowsHide: true }
    );
    return { root, files, ok: true, tail: tail(stdout, 40), stderr: tail(stderr, 10) };
  } catch (error) {
    return {
      root,
      files,
      ok: false,
      code: error.code ?? null,
      signal: error.signal ?? null,
      tail: tail(error.stdout, 60),
      stderr: tail(error.stderr, 20),
      error: describe(error)
    };
  }
}

const allowed = (outcome) => outcome?.ok === true;
const denied = (outcome) => outcome?.ok === false;

function verdictOf(report) {
  const baseline = report.baseline;
  const container = report.container;
  const outside = baseline?.plain?.results;
  const inside = container?.plain?.results;
  const support = report.platform?.support;
  const tree = container?.tree;
  const checked = container ?? baseline;
  return {
    hostBuildMeetsMinimum: report.host.buildMeetsMinimum,
    nodeMeetsStdioMinimum: report.host.nodeMeetsStdioMinimum,
    sdkSupported: support?.ok ? support.value.isSupported : null,
    sdkReason: support?.ok ? (support.value.reason ?? null) : null,
    isolationTier: support?.ok ? (support.value.isolationTier ?? null) : null,
    // Without these the denied outcomes below would prove nothing.
    checksDetectAccessWithoutIsolation: outside
      ? allowed(outside.files.readPrivate) &&
        allowed(outside.files.writePrivate) &&
        allowed(outside.files.readGranted) &&
        allowed(outside.files.writeGranted) &&
        outside.network.loopback.ok === true &&
        allowed(outside.network.direct) &&
        allowed(outside.process.nodeChild)
      : null,
    stdioRoundTrip:
      container && container.plain.releaseChannel === 'stdin' && allowed(container.plain.after),
    pidExposedBySdk: container ? container.plain.pidMatchesSdk : null,
    privateReadDenied: inside ? denied(inside.files.readPrivate) : null,
    privateWriteDenied: inside ? denied(inside.files.writePrivate) : null,
    grantedReadWorks: inside ? allowed(inside.files.readGranted) : null,
    grantedWriteWorks: inside ? allowed(inside.files.writeGranted) : null,
    profileListable: inside ? allowed(inside.files.listProfile) : null,
    userTempListable: inside ? allowed(inside.files.listUserTemp) : null,
    runtimeParentListable: inside ? allowed(inside.files.listRuntimeParent) : null,
    loopbackDenied: inside ? inside.network.loopback.ok === false : null,
    directDenied: inside ? denied(inside.network.direct) : null,
    nodeChildSpawnAllowed: inside ? allowed(inside.process.nodeChild) : null,
    systemShellSpawnAllowed: inside ? allowed(inside.process.systemShell) : null,
    descendantsSurviveSdkKill: container ? container.plain.descendantAliveAfterEnd : null,
    workloadAlreadyInJob: tree?.job?.alreadyInJob ?? null,
    jobAssignable: tree?.job?.assigned ?? null,
    jobError: tree?.error?.message ?? tree?.job?.error?.message ?? null,
    jobSingleProcessBlocksSpawn: container ? denied(container.single?.after?.spawnAgain) : null,
    jobCpuTimeEndsWorkload: container?.cpu?.exit ? container.cpu.exit.hung !== true : null,
    jobKillOnCloseStopsDescendants: container ? tree.descendantAliveAfterEnd === false : null,
    // The dry run reports these for the baseline; they need no isolation.
    timeoutEndsWorkload: checked?.timeout?.exit?.timedOut === true,
    timeoutStopsProcess:
      checked?.timeout?.exit?.timedOut === true && alive(checked.timeout.pid) === false,
    workerRuns:
      checked?.worker?.result?.operationId === 'query' && checked.worker.result.complete === true
  };
}

async function main() {
  const options = parseArguments(process.argv.slice(2));
  if (options.help) {
    console.log(USAGE);
    return 0;
  }
  const host = hostFacts();
  if (host.platform !== 'win32' && !options.dryRun) {
    console.error('This probe measures Windows isolation and has to run on Windows 11.');
    console.error('Use --dry-run to exercise the baseline on another system.');
    console.error(USAGE);
    return 2;
  }
  const workspace = await mkdtemp(join(tmpdir(), 'keeco-windows-probe-'));
  const report = {
    mode: options.dryRun ? 'dry-run' : 'windows',
    startedAt: new Date().toISOString(),
    host,
    sdk: null,
    platform: null,
    native: null,
    baseline: null,
    container: null,
    repo: null
  };
  let listener = null;
  try {
    const read = join(workspace, 'read');
    const write = join(workspace, 'write');
    const home = join(write, 'home');
    const temporary = join(write, 'tmp');
    const private_ = join(workspace, 'private');
    for (const directory of [read, home, temporary, private_])
      await mkdir(directory, { recursive: true });
    const granted = join(read, 'granted.txt');
    await writeFile(granted, 'granted');
    await writeFile(join(private_, 'secret.txt'), 'not granted');
    listener = await listen();
    const context = {
      workspace,
      read,
      write,
      home,
      tmp: temporary,
      private: private_,
      granted,
      flag: join(write, 'go'),
      port: listener.port,
      workload: join(read, 'workload.mjs')
    };
    await writeFile(
      context.workload,
      'const main = ' + workloadMain.toString() + ';' + NEWLINE + 'await main();' + NEWLINE
    );
    const plain = (argv, timeoutMs) =>
      plainLauncher(argv, { cwd: write, env: containerEnvironment(context), timeoutMs });
    report.baseline = await runSet({
      title: 'without isolation',
      start: plain,
      tools: null,
      context,
      worker: options.worker
    });
    if (!options.dryRun) {
      const sdkDirectory = join(workspace, 'sdk');
      await mkdir(sdkDirectory, { recursive: true });
      report.sdk = await installSdk(sdkDirectory, options.sdk);
      const { sdk, koffi } = await loadSdk(sdkDirectory);
      report.platform = {};
      const request = containerRequest(
        context,
        workloadArgv(context.workload, context, 'idle'),
        60000
      );
      for (const [name, collect] of [
        ['contract', () => sdk.SDK_CONTRACT_VERSION],
        ['support', () => sdk.getPlatformSupport()],
        ['backends', () => sdk.getAvailableBackends()],
        ['probe', () => sdk.probe(request)],
        ['telemetry', () => sdk.getTelemetryConsentStatus()]
      ])
        report.platform[name] = await attempt(collect);
      report.native = await attempt(() => nativeInventory(sdkDirectory));
      const tools = jobTools(koffi);
      const container = (argv, timeoutMs) =>
        containerLauncher(sdk, containerRequest(context, argv, timeoutMs));
      report.container = await runSet({
        title: 'processcontainer',
        start: container,
        tools,
        context,
        worker: options.worker
      });
    }
    if (options.repo) report.repo = await runRepoSuites(options.repo);
  } catch (error) {
    report.error = describe(error);
  } finally {
    if (listener) await new Promise((settle) => listener.server.close(settle));
    report.finishedAt = new Date().toISOString();
    report.verdict = verdictOf(report);
    const directory = resolve(options.out);
    await mkdir(directory, { recursive: true });
    const file = join(
      directory,
      'windows-isolation-probe-' +
        report.mode +
        '-' +
        host.architecture +
        '-' +
        report.startedAt.replace(/[:.]/g, '-') +
        '.json'
    );
    await writeFile(file, JSON.stringify(report, null, 2) + NEWLINE, { mode: 0o600 });
    if (!options.keep) await rm(workspace, { recursive: true, force: true });
    console.log(
      [
        'Report: ' + file,
        'Host: ' + [host.platform, host.architecture, host.release, host.node].join(' '),
        ...(report.sdk ? ['SDK: ' + (report.sdk.installed ?? 'not installed')] : []),
        '',
        ...Object.entries(report.verdict).map(([name, value]) => name.padEnd(36) + String(value)),
        ...(report.error ? ['', 'Error: ' + report.error.message] : [])
      ].join(NEWLINE)
    );
  }
  return report.error ? 1 : 0;
}

process.exitCode = await main();
