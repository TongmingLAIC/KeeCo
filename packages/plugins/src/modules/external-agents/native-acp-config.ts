import { constants } from 'node:fs';
import { access, open, realpath, stat } from 'node:fs/promises';
import { dirname, isAbsolute, join } from 'node:path';
import { userInfo } from 'node:os';
import {
  enumerateCandidates,
  nodeDiscoveryIo,
  nodeDiscoverySystem,
  parsePathDirectories
} from './executable-discovery.js';
import type { DesktopAgentConnectionConfig } from './desktop-connection.js';

export const nativeAcpProviders = [
  'deepseek-harness',
  'openclaw',
  'hermes-agent',
  'cursor'
] as const;
export type NativeAcpProvider = (typeof nativeAcpProviders)[number];
export const isNativeAcpProvider = (value: string): value is NativeAcpProvider =>
  nativeAcpProviders.some((provider) => provider === value);
export const nativeAcpCommands = {
  cursor: {
    command: 'cursor-agent',
    args: ['acp'],
    state: '.cursor'
  },
  'deepseek-harness': {
    command: 'dsh',
    args: ['--profile', 'acp'],
    state: '.dsh'
  },
  openclaw: {
    command: 'openclaw',
    args: ['acp'],
    state: '.openclaw'
  },
  'hermes-agent': {
    command: 'hermes',
    args: ['acp'],
    state: '.hermes'
  }
} as const;

/** Trusted host launch description; never supplied by chat, tool arguments or the browser. */
export interface NativeAcpLaunch {
  args: string[];
  /** Explicit trusted launcher may exec this interpreter inside the same sandbox. */
  runtimeExecutable?: string | undefined;
  execEntrypoints?: string[] | undefined;
  readRoots: string[];
  stateRoots: string[];
  /** Official runtime directory selectors only; never credentials or model overrides. */
  environment?:
    | Partial<
        Record<
          'DSH_HOME' | 'HERMES_HOME' | 'OPENCLAW_STATE_DIR' | 'OPENCLAW_CONFIG_PATH',
          string | undefined
        >
      >
    | undefined;
}

/** Recognize native/Node/Python entrypoints, never interpret arbitrary shell launchers. */
export async function discoverNativeAcp(provider: NativeAcpProvider, root: string, path: string) {
  const definition = nativeAcpCommands[provider];
  const home = userInfo().homedir;
  const system = nodeDiscoverySystem();
  const io = nodeDiscoveryIo();
  const candidates = enumerateCandidates(
    definition.command,
    [...parsePathDirectories(path, system), join(home, '.local/bin')],
    system.platform,
    system.env.PATHEXT
  );
  for (const candidate of candidates) {
    if (!isAbsolute(candidate)) continue;
    // Detection reports any platform's installation; delegation support is a
    // separate gate (darwin ACP) evaluated by the caller's supported check.
    if (!(await io.isExecutableFile(candidate))) continue;
    let entrypoint: string;
    const buffer = Buffer.alloc(512);
    try {
      entrypoint = await realpath(candidate);
      if (!(await stat(entrypoint)).isFile()) continue;
      const file = await open(entrypoint, 'r');
      try {
        await file.read(buffer, 0, buffer.length, 0);
      } finally {
        await file.close();
      }
    } catch (error) {
      // An executable found by the initial probe can disappear before inspection.
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw error;
    }
    const shebang = buffer.toString('utf8').split('\n')[0] ?? '';
    let executable = entrypoint;
    let args: string[] = [...definition.args];
    if (system.platform === 'win32' && /\.(cmd|bat)$/i.test(candidate) && !/^#!/.test(shebang)) {
      // A Windows .cmd/.bat launcher is an arbitrary shell script; the shim is
      // installation evidence, but its interpretation stays out of scope here.
      return { installed: true, config: null };
    }
    if (provider === 'cursor' && /^#!.*\bbash\s*$/.test(shebang)) {
      // The official distribution ships a shell launcher, Node and index.js
      // together. Launch that fixed entrypoint directly, never interpret an
      // arbitrary shell script or grant a shell inside the project sandbox.
      const runtime = dirname(entrypoint);
      executable = join(runtime, 'node');
      entrypoint = join(runtime, 'index.js');
      if (
        !(await access(executable, constants.X_OK).then(
          () => true,
          () => false
        )) ||
        !(await stat(entrypoint).then(
          (file) => file.isFile(),
          () => false
        ))
      )
        return { installed: true, config: null };
      args = ['--use-system-ca', entrypoint, ...args];
    } else if (/^#!.*\bnode(?:\s|$)/.test(shebang)) {
      executable = process.execPath;
      args = [entrypoint, ...args];
    } else if (/^#!\/[^\s]+\/python[\d.]*\s*$/.test(shebang)) {
      executable = shebang.slice(2).trim();
      if (
        !(await access(executable, constants.X_OK).then(
          () => true,
          () => false
        ))
      )
        return { installed: true, config: null };
      args = [entrypoint, ...args];
    } else if (shebang.startsWith('#!')) {
      return { installed: true, config: null };
    }
    // Runtime owns its credentials. No reading, copying, or translating auth files.
    const state = join(home, definition.state);
    const stateRoots: string[] = await access(state).then(
      () => [state],
      () => []
    );
    if (provider === 'cursor') {
      const config = join(home, '.config/cursor');
      if (
        await access(config).then(
          () => true,
          () => false
        )
      )
        stateRoots.push(config);
    }
    let packageRoot = dirname(entrypoint);
    for (
      let parent = packageRoot, depth = 0;
      depth < 5 && parent !== dirname(parent);
      parent = dirname(parent), depth++
    ) {
      if (
        await access(join(parent, 'package.json')).then(
          () => true,
          () => false
        )
      ) {
        packageRoot = parent;
        break;
      }
    }
    const interpreterRoot = dirname(dirname(await realpath(executable)));
    const modules = entrypoint.indexOf('/node_modules/');
    const windowsModules = entrypoint.indexOf('\\node_modules\\');
    if (modules >= 0) packageRoot = entrypoint.slice(0, modules + '/node_modules'.length);
    else if (windowsModules >= 0)
      packageRoot = entrypoint.slice(0, windowsModules + '\\node_modules'.length);
    const config: DesktopAgentConnectionConfig = {
      provider,
      executable,
      entrypoint,
      resourceRoot: dirname(entrypoint),
      home: join(root, 'external-agents', provider, 'profile'),
      workspaceRoot: join(root, 'external-agents', provider, 'workspaces'),
      nativeConfiguration: true,
      nativeAcp: {
        args,
        readRoots: [packageRoot, dirname(executable), interpreterRoot],
        stateRoots
      },
      writable: true,
      timeoutMs: 180_000,
      egressHosts: []
    };
    return { installed: true, config };
  }
  return { installed: false, config: null };
}
