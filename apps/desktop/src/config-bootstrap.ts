/**
 * Desktop startup inputs: argument parsing, data-root resolution, directory
 * permissions, a loopback port, and the first-run config template.
 *
 * Electron-free so the whole bootstrap is testable under plain Node. The main
 * process supplies Electron-specific paths (`app.getPath('home')`,
 * `app.getPath('userData')`, `app.getPath('temp')`, `process.resourcesPath`).
 *
 * The template is deliberately *infrastructure only*: model providers,
 * credentials and catalogs stay in the local database, never in YAML.
 */

import { createHash, randomBytes } from 'node:crypto';
import { chmod, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { basename, dirname, isAbsolute, join, sep } from 'node:path';

export interface DesktopArgs {
  dataRoot: string | null;
  backendEntry: string | null;
  nodeBinary: string | null;
  startupTimeoutMs: number | null;
  drainTimeoutMs: number | null;
  noTray: boolean;
  devBrowser?: 'open' | 'resume';
  withDesktopWindow?: boolean;
  acceptance: boolean;
}

export class DesktopBootstrapError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'DesktopBootstrapError';
    this.code = code;
  }
}

/** Parses only the flags this app owns; other argv entries are left to Electron. */
export function parseDesktopArgs(argv: readonly string[]): DesktopArgs {
  const parsed: DesktopArgs = {
    dataRoot: null,
    backendEntry: null,
    nodeBinary: null,
    startupTimeoutMs: null,
    drainTimeoutMs: null,
    noTray: false,
    acceptance: false
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === undefined) continue;
    const [flag, inlineValue] = splitFlag(arg);
    switch (flag) {
      case '--desktop-data-root':
      case '--data-root':
        parsed.dataRoot = readValue(argv, index, flag, inlineValue);
        if (inlineValue === null) index += 1;
        break;
      case '--backend-entry':
        parsed.backendEntry = readValue(argv, index, flag, inlineValue);
        if (inlineValue === null) index += 1;
        break;
      case '--node-binary':
        parsed.nodeBinary = readValue(argv, index, flag, inlineValue);
        if (inlineValue === null) index += 1;
        break;
      case '--startup-timeout-ms':
        parsed.startupTimeoutMs = readPositiveInt(readValue(argv, index, flag, inlineValue), flag);
        if (inlineValue === null) index += 1;
        break;
      case '--drain-timeout-ms':
        parsed.drainTimeoutMs = readPositiveInt(readValue(argv, index, flag, inlineValue), flag);
        if (inlineValue === null) index += 1;
        break;
      case '--no-tray':
        parsed.noTray = true;
        break;
      case '--dev-browser':
        if (inlineValue !== 'open' && inlineValue !== 'resume')
          throw new DesktopBootstrapError('desktop_arg_invalid', 'Invalid browser launch option.');
        parsed.devBrowser = inlineValue;
        break;
      case '--with-desktop-window':
        parsed.withDesktopWindow = true;
        break;
      case '--acceptance':
        parsed.acceptance = true;
        break;
      default:
        break;
    }
  }
  return parsed;
}

export interface DataRootResolution {
  path: string;
  /** True when the user chose a root other than the default. */
  custom: boolean;
}

export function resolveDataRoot(input: {
  argvValue: string | null;
  settingsValue: string | null;
  defaultRoot: string;
}): DataRootResolution {
  const chosen = input.argvValue ?? input.settingsValue ?? input.defaultRoot;
  if (!isAbsolute(chosen)) {
    throw new DesktopBootstrapError(
      'desktop_data_root_not_absolute',
      'The data root must be an absolute path.'
    );
  }
  return { path: chosen, custom: chosen !== input.defaultRoot };
}

/** Display label: never an absolute host path in the renderer. */
export function dataRootLabel(path: string, homeDir: string): string {
  if (path === homeDir) return '~';
  if (path.startsWith(`${homeDir}${sep}`)) {
    return `~/${path
      .slice(homeDir.length + 1)
      .split(sep)
      .join('/')}`;
  }
  return `…/${basename(path) || path}`;
}

export interface DesktopLayout {
  root: string;
  data: string;
  artifacts: string;
  work: string;
  cache: string;
  backups: string;
  logs: string;
  run: string;
  vault: string;
  tmp: string;
  configPath: string;
  statusPath: string;
  logPath: string;
  socketPath: string;
  noncePath: string;
}

/**
 * Unix socket paths are capped near 104 bytes; a deeply nested custom data root
 * falls back to a per-root directory under the OS temp root.
 */
export function desktopLayout(root: string, platform: string, tmpBase: string): DesktopLayout {
  const run = join(root, 'run');
  const candidate = join(run, 'host-control.sock');
  const socketPath =
    platform === 'win32'
      ? `\\\\.\\pipe\\keeco-desktop-${createHash('sha256').update(root).digest('hex').slice(0, 16)}`
      : Buffer.byteLength(candidate, 'utf8') <= 100
        ? candidate
        : join(
            tmpBase,
            `keeco-desktop-${createHash('sha256').update(root).digest('hex').slice(0, 12)}`,
            'host-control.sock'
          );
  return {
    root,
    data: join(root, 'data'),
    artifacts: join(root, 'artifacts'),
    work: join(root, 'work'),
    cache: join(root, 'cache'),
    backups: join(root, 'backups'),
    logs: join(root, 'logs'),
    run,
    vault: join(root, 'vault'),
    tmp: join(root, 'tmp'),
    configPath: join(root, 'config.yaml'),
    statusPath: join(run, 'desktop-status.json'),
    logPath: join(root, 'logs', 'backend.log'),
    socketPath,
    noncePath: join(run, 'host-control.nonce')
  };
}

export async function ensureDesktopDirectories(
  layout: DesktopLayout,
  platform: string
): Promise<void> {
  const directories = [
    layout.root,
    layout.data,
    layout.artifacts,
    layout.work,
    layout.cache,
    layout.backups,
    layout.logs,
    layout.run,
    layout.vault,
    layout.tmp
  ];
  if (platform !== 'win32') {
    directories.push(dirname(layout.socketPath));
  }
  for (const directory of directories) {
    await mkdir(directory, { recursive: true, mode: 0o700 });
    if (platform !== 'win32') {
      await chmod(directory, 0o700).catch(() => undefined);
    }
  }
}

export async function allocateLoopbackPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      server.close(() => {
        if (address === null || typeof address === 'string') {
          reject(
            new DesktopBootstrapError(
              'desktop_port_unavailable',
              'Could not allocate a loopback port.'
            )
          );
          return;
        }
        resolve(address.port);
      });
    });
  });
}

export interface DesktopConfigSummary {
  host: string;
  port: number;
  localOrigin: string;
}

/**
 * Narrow reader for the generated template. It understands exactly the
 * two-space `section:` / `  key: value` shape we write and refuses anything
 * else rather than guessing: a hand-edited config that cannot be read fails
 * closed with an actionable error.
 */
export function summarizeDesktopConfig(text: string): DesktopConfigSummary {
  let section: string | null = null;
  const values = new Map<string, string>();
  for (const rawLine of text.split(/\r?\n/u)) {
    if (rawLine.trim() === '' || rawLine.trimStart().startsWith('#')) continue;
    const topLevel = /^([A-Za-z][A-Za-z0-9]*):[ \t]*(.*)$/u.exec(rawLine);
    if (topLevel !== null) {
      // `section:` opens a block; `key: value` closes the previous one.
      section = (topLevel[2] ?? '') === '' ? (topLevel[1] ?? null) : null;
      continue;
    }
    const entry = /^ {2}([A-Za-z][A-Za-z0-9]*):[ \t]*(.*)$/u.exec(rawLine);
    if (entry === null || section === null) continue;
    const key = `${section}.${entry[1] ?? ''}`;
    values.set(key, unquoteYaml(entry[2] ?? ''));
  }
  const host = values.get('server.host');
  const portText = values.get('server.port');
  const localOrigin = values.get('identity.localOrigin');
  if (host === undefined || portText === undefined || localOrigin === undefined) {
    throw new DesktopBootstrapError(
      'desktop_config_invalid',
      'config.yaml must define server.host, server.port and identity.localOrigin in the generated shape.'
    );
  }
  if (host !== '127.0.0.1') {
    throw new DesktopBootstrapError(
      'desktop_config_invalid',
      'The desktop backend must bind 127.0.0.1 only.'
    );
  }
  const port = Number(portText);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new DesktopBootstrapError(
      'desktop_config_invalid',
      'server.port is not a valid TCP port.'
    );
  }
  const expectedOrigin = `http://127.0.0.1:${port}`;
  if (localOrigin !== expectedOrigin) {
    throw new DesktopBootstrapError(
      'desktop_config_mismatch',
      `identity.localOrigin must equal ${expectedOrigin}; edit or delete config.yaml, then restart.`
    );
  }
  return { host, port, localOrigin };
}

export interface PreparedDesktopConfig {
  configPath: string;
  port: number;
  origin: string;
  created: boolean;
}

/**
 * Uses an existing `<dataRoot>/config.yaml` untouched, or writes the template
 * with the allocated port and data root. The template path is provisional
 * until the local storage profile (SQLite keys) lands; see A05 handoff.
 */
export async function prepareDesktopConfig(input: {
  layout: DesktopLayout;
  templateText: string;
  platform: string;
}): Promise<PreparedDesktopConfig> {
  const existing = await readFile(input.layout.configPath, 'utf8').catch(
    (error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return null;
      throw new DesktopBootstrapError(
        'desktop_config_invalid',
        'The existing configuration cannot be read.'
      );
    }
  );
  if (existing !== null) {
    const summary = summarizeDesktopConfig(existing);
    return {
      configPath: input.layout.configPath,
      port: summary.port,
      origin: summary.localOrigin,
      created: false
    };
  }

  const port = await allocateLoopbackPort();
  const origin = `http://127.0.0.1:${port}`;
  const rendered = input.templateText
    .replaceAll('{{port}}', String(port))
    .replaceAll('{{dataRoot}}', yamlQuote(input.layout.root));
  // Validate before writing so a broken template never becomes a stored config.
  summarizeDesktopConfig(rendered);
  await writeFileAtomically(input.layout.configPath, rendered, input.platform);
  return { configPath: input.layout.configPath, port, origin, created: true };
}

export interface DesktopSettings {
  v: 1;
  trustedLocalFolders?: string[];
  language?: 'zh-CN' | 'en-US';
  dataRoot: string | null;
  startupPromotion?: { id: string; shownAt: number };
  startupDark?: boolean;
}

export async function readDesktopSettings(path: string): Promise<DesktopSettings> {
  const text = await readFile(path, 'utf8').catch(() => null);
  if (text === null) return { v: 1, dataRoot: null };
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { v: 1, dataRoot: null };
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { v: 1, dataRoot: null };
  }
  const record = parsed as Record<string, unknown>;
  // A retired companion preferences object is ignored so an existing file still loads.
  const dataRoot = record['dataRoot'];
  const promotion = record.startupPromotion;
  return {
    v: 1,
    ...(record.startupDark === true ? { startupDark: true } : {}),
    ...(promotion &&
    typeof promotion === 'object' &&
    'id' in promotion &&
    typeof promotion.id === 'string' &&
    'shownAt' in promotion &&
    typeof promotion.shownAt === 'number' &&
    Number.isSafeInteger(promotion.shownAt) &&
    promotion.shownAt > 0
      ? { startupPromotion: { id: promotion.id, shownAt: promotion.shownAt } }
      : {}),
    ...(Array.isArray(record.trustedLocalFolders)
      ? {
          trustedLocalFolders: record.trustedLocalFolders.filter(
            (key): key is string => typeof key === 'string' && /^[a-f0-9]{64}$/.test(key)
          )
        }
      : {}),
    dataRoot: typeof dataRoot === 'string' && isAbsolute(dataRoot) ? dataRoot : null,
    ...(record.language === 'zh-CN' || record.language === 'en-US'
      ? { language: record.language }
      : {})
  };
}

export async function writeDesktopSettings(
  path: string,
  settings: DesktopSettings,
  platform: string
): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  await writeFileAtomically(path, `${JSON.stringify(settings, null, 2)}\n`, platform);
}

/** Atomic, mode-0600 JSON write used for status and settings files. */
export async function writeJsonAtomically(
  path: string,
  value: unknown,
  platform: string
): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  await writeFileAtomically(path, `${JSON.stringify(value, null, 2)}\n`, platform);
}

async function writeFileAtomically(
  path: string,
  contents: string,
  platform: string
): Promise<void> {
  const temporary = join(dirname(path), `.${basename(path)}.${randomBytes(6).toString('hex')}.tmp`);
  await writeFile(temporary, contents, { mode: 0o600, flag: 'wx' });
  if (platform !== 'win32') {
    await chmod(temporary, 0o600).catch(() => undefined);
  }
  await rename(temporary, path);
}

function splitFlag(arg: string): [string, string | null] {
  const equals = arg.indexOf('=');
  if (equals === -1) return [arg, null];
  return [arg.slice(0, equals), arg.slice(equals + 1)];
}

function readValue(
  argv: readonly string[],
  index: number,
  flag: string,
  inlineValue: string | null
): string {
  if (inlineValue !== null) {
    if (inlineValue === '') {
      throw new DesktopBootstrapError('desktop_arg_invalid', `${flag} requires a value.`);
    }
    return inlineValue;
  }
  const next = argv[index + 1];
  if (next === undefined || next.startsWith('--')) {
    throw new DesktopBootstrapError('desktop_arg_invalid', `${flag} requires a value.`);
  }
  return next;
}

function readPositiveInt(value: string, flag: string): number {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new DesktopBootstrapError('desktop_arg_invalid', `${flag} must be a positive integer.`);
  }
  return parsed;
}

function unquoteYaml(value: string): string {
  const trimmed = value.trim();
  if (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2) {
    return trimmed.slice(1, -1).replaceAll("''", "'");
  }
  return trimmed;
}

/** Single-quoted YAML scalar; safe for paths with `#`, `:` and spaces. */
function yamlQuote(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}
