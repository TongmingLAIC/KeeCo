import type { BuiltinToolContribution } from '../types.js';
import {
  shellRunSchema,
  shellStopSchema,
  shellWaitSchema,
  type Shell
} from '../../libraries/workspace/shell.js';
export * from '../../libraries/workspace/shell.js';

const definitions = [
  {
    id: 'shell.run',
    sideEffect: 'external-unknown',
    activity: 'command',
    effects: { network: 'httpsHosts' },
    description:
      '在当前会话的工作范围内执行命令或脚本，改动直接保存。Execute a POSIX shell script (terminal, bash, git clone, build, test) in the scope of this session. The host chooses the scope: the local folder of the session project, the local folder selected for the session, or otherwise the working directory KeeCo keeps for this session. The receipt names the scope that was used, and for the session working directory its path. Paths are relative to its root. Besides it, only folders the user granted to the session are reachable, by their absolute paths, and only as granted; installed toolchains (Xcode tools, Homebrew, rustup, Go, Python, Java and others found on the host) run read-only. HOME is a fresh temporary directory, so caches and user configuration start empty. For a requested public HTTPS clone or package download, pass the exact hostnames in httpsHosts. Use POSIX shell commands and pipelines. In a project or selected folder the root .git is protected; use the Git tools for its metadata. Output, memory and the number of processes are bounded; a run that exceeds its memory ends with status limit_exceeded. The call returns when the command ends or waitMs has passed (1 second by default, 120000 at most); set a long waitMs for an install, build or test. If running, use shell.wait with executionId until a terminal status and inspect exitCode. Do not launch a second copy.',
    schema: shellRunSchema
  },
  {
    id: 'shell.wait',
    readResult: { observation: false },
    sideEffect: 'none',
    parallelRead: false,
    description:
      'Read bounded stdout/stderr and current exit status of a shell execution in this session. It returns when the command ends or waitMs has passed (1 second by default, 120000 at most), so one long wait replaces many short ones. Pass the previous nextCursor as after to receive only new output. Omit after to read retained output.',
    schema: shellWaitSchema
  },
  {
    id: 'shell.stop',
    sideEffect: 'idempotent',
    description:
      'Stop an existing shell execution in this session and return its final status. Files already written remain in the scope.',
    schema: shellStopSchema
  }
] as const;

export function shellTools(shell: Shell): BuiltinToolContribution[] {
  return definitions.map((definition) => ({
    ...definition,
    async run(_input, run, signal, dispatch) {
      const native = dispatch?.native;
      if (!native || native.runId !== run.id || native.callId !== 'tool:' + dispatch?.callId)
        throw Error('shell_dispatch_invalid');
      return { ...(await shell.invoke(definition.id, native, signal)) };
    }
  }));
}
