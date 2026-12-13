import { execFile } from 'node:child_process';
import { constants } from 'node:fs';
import { access, readFile, realpath } from 'node:fs/promises';
import { userInfo } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { newEntityId } from '@keeco/ids';
import { CatalogError, type CatalogActor } from '@keeco/model-gateway';
import type {
  ArkAuthorizationState,
  ArkConnectionPreset,
  ArkConnectionProfile
} from '../contracts.js';

const execute = promisify(execFile);
const authorizationMs = 10 * 60_000;

type RunArkCli = (args: string[], signal: AbortSignal) => Promise<string>;

interface Profile extends ArkConnectionProfile {
  type: 'platform' | 'coding-plan';
  owner: string;
}

interface Authorization {
  owner: string;
  preset: ArkConnectionPreset;
  signal: AbortController;
  expiresAt: number;
  state: ArkAuthorizationState;
  profiles: Profile[];
  busy: boolean;
}

function object(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' ? (value as Record<string, unknown>) : {};
}

function connectionOwner(actor: CatalogActor) {
  if (!actor.userId || actor.managementScope !== 'own')
    throw new CatalogError('modelhub_unauthorized', 403, '只有当前 KeeCo 账号可以导入方舟连接。');
  return JSON.stringify([actor.tenantId, actor.userId]);
}

async function executable(path: string) {
  try {
    await access(path, constants.X_OK);
    return await realpath(path);
  } catch {
    return undefined;
  }
}

async function arkExecutable() {
  const windows = process.platform === 'win32';
  const nodeBin = dirname(process.execPath);
  const npmRoot = windows ? join(userInfo().homedir, 'AppData', 'Roaming', 'npm') : undefined;
  const bins = npmRoot
    ? [nodeBin, npmRoot]
    : [nodeBin, '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin'];
  const npmDirectories = bins.map((bin) =>
    windows ? join(bin, 'node_modules') : join(bin, '..', 'lib', 'node_modules')
  );
  const packageName = '@volcengine/ark-cli';
  const platformPackage = `${packageName}-${process.platform}-${process.arch}`;
  const artifact = `arkcli-${windows ? 'windows' : process.platform}-${process.arch === 'x64' ? 'amd64' : process.arch}${windows ? '.exe' : ''}`;
  for (const directory of npmDirectories) {
    const root = join(directory, packageName);
    const platform = join(root, 'node_modules', platformPackage);
    const binary = await executable(join(platform, 'bin', artifact));
    if (binary) {
      try {
        const parent = object(JSON.parse(await readFile(join(root, 'package.json'), 'utf8')));
        const child = object(JSON.parse(await readFile(join(platform, 'package.json'), 'utf8')));
        if (
          parent.name === packageName &&
          child.name === platformPackage &&
          typeof parent.version === 'string' &&
          child.version === parent.version
        )
          return binary;
      } catch {
        // An incomplete optional package is not an installed executable.
      }
    }
    const legacy = await executable(join(root, 'bin', artifact));
    if (legacy) return legacy;
  }
  for (const bin of bins) {
    const binary = await executable(join(bin, windows ? 'arkcli.exe' : 'arkcli'));
    if (binary && !binary.endsWith('.js')) return binary;
  }
  throw Object.assign(new Error('arkcli_missing'), { code: 'ENOENT' });
}

async function runArkCli(args: string[], signal: AbortSignal) {
  // Invoke the native CLI so cancellation also reaches the browser login process.
  const binary = await arkExecutable();
  signal.throwIfAborted();
  const { stdout } = await execute(binary, args, {
    encoding: 'utf8',
    maxBuffer: 256 * 1024,
    windowsHide: true,
    signal
  });
  return stdout;
}

function parseProfiles(stdout: string, preset: ArkConnectionPreset): Profile[] {
  const raw: unknown = JSON.parse(stdout);
  const list = Array.isArray(raw) ? raw : object(raw).profiles;
  if (!Array.isArray(list)) throw new Error('invalid_ark_profile_list');
  const expected = preset === 'volcengine-ark' ? 'platform' : 'coding-plan';
  const profiles = new Map<string, Profile>();
  for (const entry of list) {
    const { name, type, region, project, owner_trn } = object(entry);
    if (
      typeof name !== 'string' ||
      !/^[\p{L}\p{N}][\p{L}\p{N}_.-]{0,127}$/u.test(name) ||
      type !== expected ||
      region !== 'cn-beijing' ||
      (project !== undefined && typeof project !== 'string')
    )
      continue;
    if (profiles.has(name)) throw new Error('ambiguous_ark_profile');
    profiles.set(name, {
      name,
      type: expected,
      region,
      project: project ?? '',
      owner: typeof owner_trn === 'string' ? owner_trn : ''
    });
  }
  return [...profiles.values()];
}

function cliMissing(error: unknown) {
  return object(error).code === 'ENOENT';
}

function attemptNotFound(): never {
  throw new CatalogError('modelhub_not_found', 404, '方舟授权已失效，请重新登录。');
}

export class ArkModelConnection {
  private attempt: Authorization | undefined;

  constructor(private readonly run: RunArkCli = runArkCli) {}

  start(actor: CatalogActor, preset: ArkConnectionPreset): ArkAuthorizationState {
    const owner = connectionOwner(actor);
    if (this.attempt?.busy) {
      if (
        !this.attempt.signal.signal.aborted &&
        this.attempt.owner === owner &&
        this.attempt.preset === preset
      )
        return this.attempt.state;
      throw new CatalogError('modelhub_conflict', 409, '方舟授权正在处理，请稍后重试。');
    }
    const current = this.attempt;
    if (
      current &&
      current.owner !== owner &&
      current.state.status === 'ready' &&
      !current.signal.signal.aborted &&
      current.expiresAt > Date.now()
    )
      throw new CatalogError(
        'modelhub_conflict',
        409,
        '另一个账号的方舟授权尚未完成，请稍后重试。'
      );
    current?.signal.abort();
    const attempt: Authorization = {
      owner,
      preset,
      signal: new AbortController(),
      expiresAt: Date.now() + authorizationMs,
      state: { id: newEntityId(), status: 'authorizing' },
      profiles: [],
      busy: true
    };
    this.attempt = attempt;
    void this.authorize(attempt);
    return attempt.state;
  }

  view(actor: CatalogActor, id: string): ArkAuthorizationState {
    return this.requireAttempt(actor, id).state;
  }

  cancel(actor: CatalogActor, id: string) {
    const attempt = this.requireAttempt(actor, id);
    attempt.signal.abort();
    if (!attempt.busy) this.attempt = undefined;
  }

  close() {
    this.attempt?.signal.abort();
  }

  async importProfile<T>(
    actor: CatalogActor,
    id: string,
    profileName: string,
    save: (preset: ArkConnectionPreset, profile: ArkConnectionProfile, apiKey: string) => Promise<T>
  ): Promise<T> {
    const attempt = this.requireAttempt(actor, id);
    const selected = attempt.profiles.find(({ name }) => name === profileName);
    if (attempt.busy || attempt.state.status !== 'ready' || !selected)
      throw new CatalogError('modelhub_conflict', 409, '请选择已确认的方舟配置。');
    attempt.busy = true;
    try {
      const signal = AbortSignal.any([attempt.signal.signal, AbortSignal.timeout(15_000)]);
      const current = (await this.profiles(attempt.preset, signal)).find(
        ({ name }) => name === profileName
      );
      if (!current || current.owner !== selected.owner || current.project !== selected.project)
        attemptNotFound();
      let apiKey: string;
      try {
        apiKey = (
          await this.run(
            ['profile', 'apikey', 'get', '--profile', selected.name, '--plain'],
            signal
          )
        ).trim();
      } catch {
        throw new CatalogError(
          'modelhub_credential_unavailable',
          422,
          '方舟配置中没有可导入的 API Key。'
        );
      }
      if (!/^[!-~]{12,512}$/.test(apiKey))
        throw new CatalogError(
          'modelhub_credential_unavailable',
          422,
          '方舟配置中没有可导入的 API Key。'
        );
      this.requireAttempt(actor, id);
      const result = await save(attempt.preset, selected, apiKey);
      this.attempt = undefined;
      return result;
    } finally {
      attempt.busy = false;
      if (attempt.signal.signal.aborted) this.attempt = undefined;
    }
  }

  private requireAttempt(actor: CatalogActor, id: string) {
    const owner = connectionOwner(actor);
    const attempt = this.attempt;
    if (
      !attempt ||
      attempt.owner !== owner ||
      attempt.state.id !== id ||
      attempt.expiresAt <= Date.now() ||
      attempt.signal.signal.aborted
    )
      attemptNotFound();
    return attempt;
  }

  private async profiles(preset: ArkConnectionPreset, signal: AbortSignal) {
    try {
      return parseProfiles(await this.run(['profile', 'list', '--format', 'json'], signal), preset);
    } catch {
      throw new CatalogError('modelhub_unavailable', 502, '无法读取方舟配置，请重新登录后重试。');
    }
  }

  private async authorize(attempt: Authorization) {
    const id = attempt.state.id;
    try {
      const signal = AbortSignal.any([attempt.signal.signal, AbortSignal.timeout(authorizationMs)]);
      await this.run(
        ['auth', 'login', '--credential-store', 'keyring', '--format', 'json'],
        signal
      );
      attempt.profiles = await this.profiles(attempt.preset, signal);
      attempt.expiresAt = Date.now() + authorizationMs;
      attempt.state = attempt.profiles.length
        ? {
            id,
            status: 'ready',
            profiles: attempt.profiles.map(({ name, region, project }) => ({
              name,
              region,
              project
            }))
          }
        : { id, status: 'failed', reason: 'no-profiles' };
    } catch (error) {
      attempt.state = {
        id,
        status: 'failed',
        reason: cliMissing(error) ? 'cli-missing' : 'login-failed'
      };
    } finally {
      attempt.busy = false;
      if (attempt.signal.signal.aborted) this.attempt = undefined;
    }
  }
}
