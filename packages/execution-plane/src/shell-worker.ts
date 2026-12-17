// Private supervisor. Host IPC closure (including a host crash) revokes the
// whole run. Only the trusted host constructs the sandbox arguments.
import { readFile, readdir, rm } from 'node:fs/promises';
import { execFile, spawn } from 'node:child_process';
import { release, setPriority } from 'node:os';
import { promisify } from 'node:util';
import type { ExecutionLimits } from '@keeco/plugins/shell';

type Row = { uid: number; pid: number; ppid: number; pgid: number; rss: number };

async function linuxProcesses(): Promise<Row[]> {
  const rows: Row[] = [];
  for (const name of await readdir('/proc')) {
    if (!/^\d+$/.test(name)) continue;
    try {
      const status = await readFile('/proc/' + name + '/status', 'utf8');
      const field = (key: string) =>
        Number(status.match(new RegExp('^' + key + ':\\s+(\\d+)', 'm'))?.[1] ?? 0);
      rows.push({
        uid: field('Uid'),
        pid: Number(name),
        ppid: field('PPid'),
        pgid: -1,
        rss: field('VmRSS') * 1024
      });
    } catch {
      // The process ended while the table was read.
    }
  }
  return rows;
}

const linux = process.platform === 'linux';
const processes = async (): Promise<Row[]> =>
  linux
    ? linuxProcesses()
    : (await promisify(execFile)('/bin/ps', ['axo', 'uid=,pid=,ppid=,pgid=,rss='])).stdout
        .trim()
        .split('\n')
        .map((line) => line.trim().split(/\s+/).map(Number))
        .map(([uid, pid, ppid, pgid, rss]) => ({
          uid: uid!,
          pid: pid!,
          ppid: ppid!,
          pgid: pgid!,
          rss: rss! * 1024
        }));

// Since Linux 5.14 a new user namespace counts its own processes against RLIMIT_NPROC.
const ownCount =
  linux &&
  (([major, minor]) => major! > 5 || (major === 5 && minor! >= 14))(
    release().split('.').map(Number)
  );

/** Resident memory of the launcher's process group and every descendant still traceable. */
async function residentBytes(launcher: number) {
  const table = await processes();
  const members = new Set([
    launcher,
    ...table.filter((row) => row.pgid === launcher).map((row) => row.pid)
  ]);
  for (let grown = true; grown;) {
    grown = false;
    for (const row of table)
      if (!members.has(row.pid) && members.has(row.ppid)) {
        members.add(row.pid);
        grown = true;
      }
  }
  return table.reduce((sum, row) => sum + (members.has(row.pid) ? row.rss : 0), 0);
}

if (process.send && process.argv[2] === '--shell-worker') {
  process.once(
    'message',
    async (input: {
      executable: string;
      cleanup: string[];
      args: string[];
      env: NodeJS.ProcessEnv;
      cwd: string;
      timeoutMs: number;
      limits: ExecutionLimits;
    }) => {
      const uid = process.getuid!();
      const running = ownCount
        ? 0
        : (await processes().catch(() => [])).filter((row) => row.uid === uid).length;
      // Linux sets the niceness of one thread; the launcher forks the sandboxed
      // process at once, so the grant is inherited instead of raced for on its pid.
      setPriority(0, input.limits.niceness);
      const child = spawn(input.executable, input.args, {
        cwd: input.cwd,
        env: { ...input.env, KEECO_PROCESS_LIMIT: String(running + input.limits.processes) },
        detached: true,
        stdio: ['ignore', 'inherit', 'inherit', 'pipe']
      });
      let status = '';
      child.stdio[3]!.on('data', (chunk: Buffer) => (status += chunk.toString()));
      let timedOut = false;
      let exceeded: 'memory' | undefined;
      const kill = () => {
        if (!child.pid) return;
        try {
          process.kill(-child.pid, 'SIGKILL');
        } catch (error) {
          // Darwin answers EPERM for a group left with only exited members.
          if (!['ESRCH', 'EPERM'].includes((error as NodeJS.ErrnoException).code!)) throw error;
        }
      };
      // The launcher ends every process of its sandbox; the group kill backs it up.
      const stop = () => {
        child.kill('SIGTERM');
        setTimeout(kill, 2000).unref();
      };
      const timer = setTimeout(() => {
        timedOut = true;
        stop();
      }, input.timeoutMs);
      const watch = setInterval(() => {
        if (!child.pid || exceeded) return;
        void residentBytes(child.pid)
          .then((bytes) => {
            if (bytes <= input.limits.memoryBytes || exceeded) return;
            exceeded = 'memory';
            stop();
          })
          .catch(() => {});
      }, 1000);
      process.on('disconnect', stop);
      process.on('message', stop);
      child.once('error', (error) => process.stderr.write(error.message));
      child.once('exit', kill);
      child.once('close', async (exitCode, signal) => {
        kill();
        clearTimeout(timer);
        clearInterval(watch);
        await Promise.all(
          input.cleanup.map((directory) => rm(directory, { recursive: true, force: true }))
        );
        const reported = /^\d+\n?$/.test(status) ? Number(status) : undefined;
        const result = {
          exitCode: reported ?? exitCode,
          signal: reported === undefined ? signal : null,
          timedOut,
          ...(exceeded ? { exceeded } : {})
        };
        if (process.connected) process.send!(result, () => process.disconnect());
      });
    }
  );
}
