/**
 * Cross-platform executable discovery used by the desktop external-agent scan.
 *
 * Security contract (unchanged from discovery.ts): a scan is read-only — it
 * stats and reads candidate files, and NEVER executes a discovered candidate
 * binary (no `--version` probes). The only processes a scan may start are the
 * host's own toolchain and OS locator utilities, both fixed commands:
 *
 * - `npm config get prefix --json` — npm is part of the Node runtime the host
 *   itself runs on (host toolchain, not an arbitrary candidate). Arguments are
 *   compile-time constants, so the cmd.exe relay on Windows cannot be
 *   injected into.
 * - `where <name>` (Windows, System32 locator) and `which -a <name>` (POSIX) —
 *   OS locator utilities shipped with the system.
 * - `reg query HKCU\Environment /v Path` (Windows, System32 registry utility)
 *   — fixed key, fixed value name, no candidate input; installers update the
 *   registry without notifying long-lived processes, so the inherited process
 *   PATH alone misses directories added after the host started.
 * - `reg query <Uninstall hive> /s /f <app>` (Windows, System32 registry
 *   utility) — fixed uninstall hives and a fixed app-name filter, no candidate
 *   input; desktop-app installers register per-user/per-machine entries the
 *   filesystem conventions alone never cover.
 *
 * Everything user-specific (PATH entries, PATHEXT, homedir, cwd, npm prefix)
 * arrives through the injected {@link DiscoveryPlatform} and {@link DiscoveryIo}
 * interfaces, so tests construct scenarios in temporary directories without
 * touching the real machine.
 */
import { runtimeHostPlatform } from '@keeco/agent-runtime';
import { spawn } from 'node:child_process';
import { constants } from 'node:fs';
import { access, open, stat } from 'node:fs/promises';
import { userInfo } from 'node:os';
import { dirname, isAbsolute, join, resolve, win32 } from 'node:path';
import { meetsMinimumVersion } from './compatibility.js';

/** Windows creates these extensions via PATHEXT; npm shims are .cmd files. */
export const WIN32_PATHEXT_DEFAULT = ['.com', '.exe', '.cmd', '.bat'];
/** Upper bound per probe; a PATH with hundreds of directories stays bounded. */
export const CANDIDATE_LIMIT = 512;
/** Soft budget for one probe (locator spawns and stat walks). */
export const SCAN_BUDGET_MS = 3_000;
/** Timeout for each host toolchain / OS locator invocation. */
export const TOOL_TIMEOUT_MS = 5_000;
/** Head window read from a .cmd/.bat/.sh shim to find its script target. */
export const SHIM_PROBE_BYTES = 2048;

function pathFor(platform: NodeJS.Platform) {
  return platform === 'win32' ? win32 : { dirname, isAbsolute, join, resolve };
}

/** Everything environment-shaped a probe needs; injected, never read live in tests. */
export interface DiscoveryPlatform {
  platform: NodeJS.Platform;
  env: Record<string, string | undefined>;
  homedir: string;
  cwd: string;
}

export interface DiscoveryIo {
  /** Regular file that is executable for this platform (POSIX checks X_OK). */
  isExecutableFile(path: string): Promise<boolean>;
  /** Regular file that exists and is readable — used for explicit overrides only. */
  isReadableFile(path: string): Promise<boolean>;
  isDirectory(path: string): Promise<boolean>;
  /** Reads up to `bytes` from the file head; null when unreadable. */
  readHead(path: string, bytes: number): Promise<string | null>;
  /**
   * Runs ONE of the fixed host toolchain / OS locator commands documented at
   * the top of this file. Returns stdout text or null; never runs a candidate.
   */
  runTool(command: string, args: string[], timeoutMs: number): Promise<string | null>;
  now(): number;
}

/** The live Node implementation; tests inject fakes instead. */
export function nodeDiscoverySystem(): DiscoveryPlatform {
  return {
    platform: runtimeHostPlatform(),
    env: process.env,
    homedir: userInfo().homedir,
    cwd: process.cwd()
  };
}

/** The live Node implementation; tests inject fakes instead.
 * `platform` matches the executable-bit semantics to the probed platform so
 * matrix tests can exercise POSIX rules on any host. */
export function nodeDiscoveryIo(platform: NodeJS.Platform = runtimeHostPlatform()): DiscoveryIo {
  return {
    async isExecutableFile(path) {
      try {
        if (!(await stat(path)).isFile()) return false;
        // Windows has no executable bit; existence of the file is the check.
        if (platform === 'win32') return true;
        await access(path, constants.X_OK);
        return true;
      } catch {
        return false;
      }
    },
    async isReadableFile(path) {
      try {
        if (!(await stat(path)).isFile()) return false;
        await access(path, constants.R_OK);
        return true;
      } catch {
        return false;
      }
    },
    async isDirectory(path) {
      try {
        return (await stat(path)).isDirectory();
      } catch {
        return false;
      }
    },
    async readHead(path, bytes) {
      try {
        const file = await open(path, 'r');
        try {
          const buffer = Buffer.alloc(bytes);
          const { bytesRead } = await file.read(buffer, 0, bytes, 0);
          return buffer.toString('utf8', 0, bytesRead);
        } finally {
          await file.close();
        }
      } catch {
        return null;
      }
    },
    async runTool(command, args, timeoutMs) {
      return runLocatorOrToolchain(command, args, timeoutMs, platform);
    },
    now: () => Date.now()
  };
}

/**
 * Fixed-command runner. On Windows .cmd/.bat targets (npm is npm.cmd) must go
 * through the shell; every command and argument reaching this function is a
 * compile-time constant from this module, never user or candidate input.
 */
async function runLocatorOrToolchain(
  command: string,
  args: string[],
  timeoutMs: number,
  platform: NodeJS.Platform
): Promise<string | null> {
  try {
    const windows = platform === 'win32';
    const child = windows
      ? spawn(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', command, ...args], {
          windowsHide: true
        })
      : spawn(command, args);
    let stdout = '';
    const timer = setTimeout(() => child.kill(), timeoutMs);
    try {
      child.stdout?.setEncoding('utf8');
      child.stdout?.on('data', (chunk: string) => {
        if (stdout.length < 65536) stdout += chunk;
      });
      await new Promise<void>((fulfil) => {
        child.once('error', () => fulfil());
        child.once('close', () => fulfil());
      });
    } finally {
      clearTimeout(timer);
    }
    return stdout.trim() ? stdout : null;
  } catch {
    return null;
  }
}

/**
 * PATH resolution: win32 splits on `;`, POSIX on `:`. Empty items are dropped,
 * surrounding quotes stripped, a leading `~` expands to the injected home, and
 * relative items resolve against the injected cwd. Order is preserved; the
 * result is deduplicated.
 */
export function parsePathDirectories(
  raw: string,
  system: Pick<DiscoveryPlatform, 'platform' | 'homedir' | 'cwd'>
): string[] {
  if (!raw) return [];
  // Literal separators, not node:path delimiter: matrix tests inject a
  // platform that may differ from the host's.
  const separator = system.platform === 'win32' ? ';' : ':';
  const paths = pathFor(system.platform);
  const seen = new Set<string>();
  const directories: string[] = [];
  for (const piece of raw.split(separator)) {
    // Quotes are never part of a PATH directory name; shell quoting wraps the
    // whole entry or cmd-style segments (`C:\"Program Files"\app`).
    let entry = piece.trim().replaceAll('"', '').trim();
    if (!entry) continue;
    if (entry === '~' || entry.startsWith(`~${system.platform === 'win32' ? '\\' : '/'}`))
      entry = system.homedir + entry.slice(1);
    if (!paths.isAbsolute(entry)) {
      if (!system.cwd) continue;
      entry = paths.resolve(system.cwd, entry);
    }
    if (seen.has(entry)) continue;
    seen.add(entry);
    directories.push(entry);
  }
  return directories;
}

/** One parsed `reg query` value line; REG_EXPAND_SZ carries %VAR% references. */
export interface RegistryPathValue {
  value: string;
  expandable: boolean;
}

/**
 * Extract the Path value from `reg query HKCU\Environment /v Path` output:
 * a line of `    Path    REG_SZ|REG_EXPAND_SZ    <value>` where the value may
 * contain whitespace. Null when the value is absent or the query output is
 * unrecognized — callers degrade to the inherited process PATH.
 */
export function parseRegistryPathValue(stdout: string): RegistryPathValue | null {
  for (const line of stdout.split(/\r?\n/)) {
    const matched = line.match(/^\s*Path\s+(REG_SZ|REG_EXPAND_SZ)\s+(.+?)\s*$/i);
    const type = matched?.[1];
    const value = matched?.[2];
    if (type && value) return { value, expandable: type.toUpperCase() === 'REG_EXPAND_SZ' };
  }
  return null;
}

/**
 * REG_EXPAND_SZ expansion (Windows Environment strings): `%NAME%` resolves
 * against the injected environment, case-insensitively as cmd does. An
 * unknown reference stays literal — the resulting directory will not exist
 * and is skipped by the ordinary candidate probing, never an error.
 */
export function expandRegistryEnvStrings(
  raw: string,
  env: Record<string, string | undefined>
): string {
  const lowered = new Map<string, string>();
  for (const [name, value] of Object.entries(env)) {
    if (value !== undefined) lowered.set(name.toLowerCase(), value);
  }
  return raw.replace(
    /%([^%]+)%/g,
    (whole, name: string) => lowered.get(name.toLowerCase()) ?? whole
  );
}

/**
 * Windows registry user PATH (HKCU\Environment), read through the injected
 * {@link DiscoveryIo} `reg query` fixed command. Returns [] when the value is
 * missing, empty or unreadable: the search degrades to the inherited process
 * PATH and probing continues.
 */
async function registryUserPathDirectories(
  system: DiscoveryPlatform,
  io: DiscoveryIo
): Promise<string[]> {
  const stdout = await io.runTool(
    'reg',
    ['query', 'HKCU\\Environment', '/v', 'Path'],
    TOOL_TIMEOUT_MS
  );
  if (!stdout) return [];
  const value = parseRegistryPathValue(stdout);
  if (!value?.value) return [];
  const expanded = value.expandable
    ? expandRegistryEnvStrings(value.value, system.env)
    : value.value;
  return parsePathDirectories(expanded, system);
}

/** PATHEXT candidates for one command name; POSIX resolves the bare name only. */
export function candidateNames(
  name: string,
  platform: NodeJS.Platform,
  pathExt?: string | undefined
): string[] {
  if (platform !== 'win32') return [name];
  const extensions = parsePathExt(pathExt);
  // The bare name comes last: extensionless files are sh scripts (evidence of
  // an installation) but Windows cannot spawn them directly.
  return [...extensions.map((extension) => name + extension), name];
}

/**
 * Parse the PATHEXT environment value (`.com;.exe;...`), falling back to the
 * documented default when unset or malformed. Dot prefix enforced, case
 * preserved, duplicates dropped, order preserved.
 */
export function parsePathExt(raw?: string | undefined): string[] {
  const fallback = [...WIN32_PATHEXT_DEFAULT];
  if (!raw) return fallback;
  const extensions: string[] = [];
  for (const piece of raw.split(';')) {
    let extension = piece.trim();
    if (!extension) continue;
    if (!extension.startsWith('.')) extension = '.' + extension;
    if (extensions.includes(extension)) continue;
    extensions.push(extension);
  }
  return extensions.length ? extensions : fallback;
}

/**
 * All absolute candidate files for one command across the given directories,
 * capped at {@link CANDIDATE_LIMIT}. Within a directory the PATHEXT sequence
 * is tried in order, then the bare name.
 */
export function enumerateCandidates(
  name: string,
  directories: readonly string[],
  platform: NodeJS.Platform,
  pathExt?: string | undefined,
  limit = CANDIDATE_LIMIT
): string[] {
  const candidates: string[] = [];
  const seen = new Set<string>();
  const paths = pathFor(platform);
  for (const directory of directories) {
    for (const candidateName of candidateNames(name, platform, pathExt)) {
      const candidate = paths.join(directory, candidateName);
      if (seen.has(candidate)) continue;
      seen.add(candidate);
      candidates.push(candidate);
      if (candidates.length >= limit) return candidates;
    }
  }
  return candidates;
}

/**
 * Extract the script target from an npm-style Windows .cmd/.bat shim head.
 * Matches `node "...\xxx.js"` or `"%~dp0\...\xxx.js"` lines; `%~dp0` and
 * `%dp0%` are resolved against the shim's own directory. Null when the head
 * names no .js target — the shim itself remains the installation evidence.
 */
export function parseWindowsShimTarget(head: string, shimDirectory: string): string | null {
  for (const line of head.split(/\r?\n/)) {
    const quoted = line.match(/"([^"]*?\.js)"/i)?.[1];
    const target = quoted ?? line.trim().match(/(\S*?\.js)(?:\s|$)/i)?.[1];
    if (!target) continue;
    const withSlash = shimDirectory.endsWith('\\') ? shimDirectory : shimDirectory + '\\';
    const expanded = target.replace(/%~dp0\\?/gi, withSlash).replace(/%dp0%\\?/gi, withSlash);
    return win32.isAbsolute(expanded) ? expanded : win32.resolve(shimDirectory, expanded);
  }
  return null;
}

/**
 * POSIX shim head: the first line's shebang. Returns the referenced script
 * when the form is `#!/path/interp /path/script.js`; `env`-style launchers
 * carry no script path and yield null (the shim itself is the evidence).
 */
export function parseUnixShebangTarget(head: string): string | null {
  const first = head.split('\n')[0] ?? '';
  if (!first.startsWith('#!')) return null;
  const [, second] = first.slice(2).trim().split(/\s+/);
  if (!second) return null;
  const script = second.trim().replace(/^"(.*)"$/, '$1');
  return script.startsWith('/') ? script : null;
}

export interface ExecutableProbe {
  name: string;
  /** Parsed search directories (PATH + conventions). */
  directories: readonly string[];
  /** Absolute candidate files outside any directory (e.g. macOS bundles). */
  extraCandidates?: readonly string[];
  /** Explicitly configured executable (personal config escape hatch). */
  override?: string | undefined;
  /** PATHEXT for win32 probes. */
  pathExt?: string | undefined;
  /** Soft budget in milliseconds. */
  budgetMs?: number;
}

export interface ExecutableProbeResult {
  found: boolean;
  /** Best spawnable candidate path; launch decisions stay in the delegation layer. */
  executable: string | null;
  /** Script entry parsed from a shim head; null when none was detected. */
  resolvedTarget: string | null;
  source: 'override' | 'directory' | 'locator' | null;
}

/**
 * Read-only probe for one command. Ordered sources:
 * 1. `override` — explicit configuration; validated as existing + readable,
 *    never exec-bit-gated and never executed.
 * 2. directory candidates (PATHEXT sequence on win32, bare name on POSIX).
 * 3. `where`/`which -a` locator output merged into the candidate set.
 */
export async function probeExecutable(
  probe: ExecutableProbe,
  io: DiscoveryIo,
  system: DiscoveryPlatform
): Promise<ExecutableProbeResult> {
  const deadline = io.now() + (probe.budgetMs ?? SCAN_BUDGET_MS);
  const notFound: ExecutableProbeResult = {
    found: false,
    executable: null,
    resolvedTarget: null,
    source: null
  };
  if (probe.override) {
    // Explicit host configuration: existence + readability, no execution.
    if (await io.isReadableFile(probe.override))
      return {
        found: true,
        executable: probe.override,
        resolvedTarget: await shimTarget(probe.override, io, system),
        source: 'override'
      };
  }
  const locatorLines = await probeLocator(probe, io, system, deadline);
  const candidates = [
    ...enumerateCandidates(probe.name, probe.directories, system.platform, probe.pathExt),
    ...(probe.extraCandidates ?? []),
    ...locatorLines
  ];
  for (const candidate of candidates) {
    if (io.now() > deadline) break;
    if (!(await io.isExecutableFile(candidate))) continue;
    return {
      found: true,
      executable: candidate,
      resolvedTarget: await shimTarget(candidate, io, system),
      source: locatorLines.includes(candidate) ? 'locator' : 'directory'
    };
  }
  return notFound;
}

/** Detects a shim (.cmd/.bat on win32, shebang script on POSIX) and parses its target. */
async function shimTarget(
  candidate: string,
  io: DiscoveryIo,
  system: DiscoveryPlatform
): Promise<string | null> {
  const head = await io.readHead(candidate, SHIM_PROBE_BYTES);
  if (!head) return null;
  if (system.platform === 'win32') {
    const extension = candidate.slice(candidate.lastIndexOf('.')).toLowerCase();
    if (extension === '.cmd' || extension === '.bat')
      return parseWindowsShimTarget(head, candidate.slice(0, candidate.lastIndexOf('\\')));
    // npm's extensionless sh shim and git-bash launchers carry a shebang.
    return parseUnixShebangTarget(head);
  }
  return parseUnixShebangTarget(head);
}

/** `where <name>` (win32) / `which -a <name>` (unix); absolute output lines only. */
async function probeLocator(
  probe: ExecutableProbe,
  io: DiscoveryIo,
  system: DiscoveryPlatform,
  deadline: number
): Promise<string[]> {
  if (io.now() > deadline) return [];
  const windows = system.platform === 'win32';
  const stdout = await io.runTool(
    windows ? 'where' : 'which',
    windows ? [probe.name] : ['-a', probe.name],
    TOOL_TIMEOUT_MS
  );
  if (!stdout) return [];
  const lines: string[] = [];
  const paths = pathFor(system.platform);
  for (const line of stdout.split(/\r?\n/)) {
    const candidate = line.trim().replace(/^"(.*)"$/, '$1');
    if (!paths.isAbsolute(candidate)) continue;
    lines.push(candidate);
    if (lines.length >= CANDIDATE_LIMIT) break;
  }
  return lines;
}

export interface SearchPathOptions {
  system: DiscoveryPlatform;
  io: DiscoveryIo;
  /** Installed program directory (dirname(process.execPath)) — kept first. */
  programDir?: string | undefined;
  /** Set false to skip the npm prefix toolchain probe. */
  probePackageManager?: boolean | undefined;
}

/**
 * Directory list behind the desktop external-agent search path. Sources, per
 * platform (all system conventions — no user-specific paths are hardcoded):
 *
 * | Source               | win32                       | unix                            |
 * |----------------------|-----------------------------|---------------------------------|
 * | program directory    | dirname(process.execPath)   | dirname(process.execPath)       |
 * | PATH                 | process.env.PATH (`;`)      | process.env.PATH (`:`)          |
 * | registry user PATH   | HKCU\Environment Path       | (none)                          |
 * | standard system dirs | (none — PATH covers them)   | /usr/local/bin, /opt/homebrew/bin, /usr/bin, /bin, /usr/sbin, /sbin |
 * | home conventions     | %APPDATA%\npm               | ~/.local/bin, ~/.npm-global/bin |
 * | npm prefix (probed)  | `<npm prefix>`              | `<npm prefix>/bin`              |
 * | pnpm home (existence)| %LOCALAPPDATA%\pnpm         | ~/.local/share/pnpm             |
 * | yarn home (existence)| %LOCALAPPDATA%\Yarn\bin     | ~/.yarn/bin                     |
 */
export async function desktopSearchDirectories(options: SearchPathOptions): Promise<string[]> {
  const { system, io } = options;
  const home = system.homedir;
  const windows = system.platform === 'win32';
  const paths = pathFor(system.platform);
  const standard = windows
    ? []
    : ['/usr/local/bin', '/opt/homebrew/bin', '/usr/bin', '/bin', '/usr/sbin', '/sbin'];
  const homeConventions = windows
    ? [paths.join(system.env.APPDATA || paths.join(home, 'AppData', 'Roaming'), 'npm')]
    : [paths.join(home, '.local', 'bin'), paths.join(home, '.npm-global', 'bin')];
  const pnpmHome = windows
    ? paths.join(system.env.LOCALAPPDATA || paths.join(home, 'AppData', 'Local'), 'pnpm')
    : paths.join(home, '.local', 'share', 'pnpm');
  const yarnHome = windows
    ? paths.join(system.env.LOCALAPPDATA || paths.join(home, 'AppData', 'Local'), 'Yarn', 'bin')
    : paths.join(home, '.yarn', 'bin');

  const directories = [
    ...(options.programDir && paths.isAbsolute(options.programDir) ? [options.programDir] : []),
    ...parsePathDirectories(system.env.PATH ?? '', system),
    // Registry user PATH complements the inherited process PATH (installers
    // update the registry without notifying long-lived processes); the process
    // PATH keeps priority and the final filter deduplicates.
    ...(windows ? await registryUserPathDirectories(system, io) : []),
    ...standard,
    ...homeConventions
  ];
  if (options.probePackageManager !== false) {
    // npm is the host's own toolchain (see the security note at the top).
    const prefix = await npmPrefix(io, system.platform);
    if (prefix) directories.push(windows ? prefix : paths.join(prefix, 'bin'));
  }
  for (const convention of [pnpmHome, yarnHome]) {
    // Existence-probed: only real package-manager homes join the search.
    if (await io.isDirectory(convention)) directories.push(convention);
  }
  const seen = new Set<string>();
  return directories.filter((directory) => {
    if (!paths.isAbsolute(directory) || seen.has(directory)) return false;
    seen.add(directory);
    return true;
  });
}

/** `npm config get prefix --json`; tolerant of JSON-quoted and bare output. */
async function npmPrefix(io: DiscoveryIo, platform: NodeJS.Platform): Promise<string | null> {
  const stdout = await io.runTool('npm', ['config', 'get', 'prefix', '--json'], TOOL_TIMEOUT_MS);
  if (!stdout) return null;
  const line = stdout
    .split(/\r?\n/)
    .find((entry) => entry.trim())
    ?.trim();
  if (!line) return null;
  let prefix: string;
  try {
    prefix = JSON.parse(line);
  } catch {
    prefix = line.replace(/^"(.*)"$/, '$1');
  }
  return typeof prefix === 'string' && prefix && pathFor(platform).isAbsolute(prefix)
    ? prefix
    : null;
}

/** One search path string shared by every consumer of the desktop conventions. */
export async function desktopSearchPath(options: SearchPathOptions): Promise<string> {
  const separator = options.system.platform === 'win32' ? ';' : ':';
  return (await desktopSearchDirectories(options)).join(separator);
}

/** Values of one uninstall registry entry parsed from `reg query /s /f` output. */
export interface WindowsUninstallEntry {
  displayName: string;
  version: string | null;
  icon: string | null;
}

/**
 * Parse the block format `reg query <hive> /s /f <name> /d` prints: a key line
 * followed by indented `Name    Type    Value` rows, blocks separated by blank
 * lines. Returns the first entry whose DisplayName begins with the app name;
 * rows never leak across key boundaries.
 */
export function parseWindowsUninstallEntry(
  stdout: string,
  name: string
): WindowsUninstallEntry | null {
  const entryFrom = (rows: Map<string, string>): WindowsUninstallEntry | null => {
    const displayName = rows.get('DisplayName');
    if (!displayName || !displayName.toLowerCase().startsWith(name.toLowerCase())) return null;
    const explicit = rows.get('DisplayVersion') ?? null;
    return {
      displayName,
      version: explicit ?? (displayName.slice(name.length).trim() || null),
      icon: rows.get('DisplayIcon')?.split(',')[0]?.trim().replaceAll('"', '') || null
    };
  };
  let rows = new Map<string, string>();
  for (const line of stdout.split(/\r?\n/)) {
    if (/^HKEY_/i.test(line.trim())) {
      const entry = entryFrom(rows);
      if (entry) return entry;
      rows = new Map();
      continue;
    }
    const matched = line.match(/^\s{4}(\S+)\s+REG_(?:SZ|EXPAND_SZ|BINARY|DWORD|QWORD)\s+(.*)$/i);
    if (matched) rows.set(matched[1]!, matched[2]!.trim());
  }
  return entryFrom(rows);
}

/**
 * Windows desktop-app installation probe through the uninstall registry
 * (per-user first, then per-machine). Read-only fixed commands; the exe path
 * comes from the installer's own DisplayIcon and is only stat-ed, never run.
 * Returns null when no entry matches — callers fall back to their own probe.
 */
export async function windowsDesktopAppInstallation(
  name: string,
  expected: string,
  io: DiscoveryIo = nodeDiscoveryIo(),
  system: DiscoveryPlatform = nodeDiscoverySystem()
): Promise<{
  installed: boolean;
  verified: boolean;
  version: string | null;
  expected: string;
  resourceRoot: string | null;
} | null> {
  if (system.platform !== 'win32') return null;
  const hives = [
    'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall',
    'HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall',
    'HKLM\\SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall'
  ];
  for (const hive of hives) {
    const stdout = await io.runTool(
      'reg',
      ['query', hive, '/s', '/f', name, '/d'],
      TOOL_TIMEOUT_MS
    );
    const entry = stdout ? parseWindowsUninstallEntry(stdout, name) : null;
    const executable = entry?.icon;
    if (!entry || !executable || !(await io.isReadableFile(executable))) continue;
    const version = entry.version;
    return {
      installed: true,
      verified: meetsMinimumVersion(version, expected),
      version,
      expected,
      resourceRoot: win32.dirname(executable)
    };
  }
  return null;
}
