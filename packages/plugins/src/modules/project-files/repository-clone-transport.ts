import { repositoryProtocol } from '../../composition/repository-protocols.js';
import { writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { repositorySegmentSchema, type RemoteRepositoryView } from '@keeco/contracts';
import { ProjectError } from '../sessions/index.js';
import { resolveRepositoryAddress } from './repository-address.js';

/** Shared fixed-origin clone policy. Authentication belongs only to the download command. */
export async function prepareRepositoryCloneTransport(input: {
  repository: RemoteRepositoryView;
  login: string;
  token: string;
  control: string;
  signal: AbortSignal;
}) {
  // Origins come only from trusted application declarations, never from a stored URL.
  let origin: URL;
  try {
    origin = new URL(repositoryProtocol(input.repository.provider).web);
  } catch {
    throw new ProjectError('project_denied', '仓库提供方不受支持。');
  }
  if (
    origin.protocol !== 'https:' ||
    origin.port ||
    origin.username ||
    origin.password ||
    origin.pathname !== '/'
  )
    throw new ProjectError('project_denied', '仓库提供方地址无效。');
  const host = origin.hostname;
  const owner = repositorySegmentSchema.parse(input.repository.owner);
  const name = repositorySegmentSchema.parse(input.repository.name);
  const remote = `https://${host}/${encodeURIComponent(owner)}/${encodeURIComponent(name)}.git`;
  if (input.repository.cloneUrl !== remote)
    throw new ProjectError('project_denied', '仓库地址与提供方不一致。');
  if (!input.token || /[\0\r\n]/.test(input.token) || !input.login || /[\0\r\n:]/.test(input.login))
    throw new ProjectError('project_denied', '仓库连接凭据无效。');
  input.signal.throwIfAborted();
  const address = await resolveRepositoryAddress(host, input.signal);
  input.signal.throwIfAborted();
  const config = join(input.control, 'global-config');
  await writeFile(config, '', { mode: 0o600, flag: 'wx' });
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    SystemRoot: process.env.SystemRoot,
    HOME: homedir(),
    TMPDIR: process.env.TMPDIR,
    TEMP: process.env.TEMP,
    TMP: process.env.TMP,
    XDG_CONFIG_HOME: input.control,
    GIT_CONFIG_GLOBAL: config,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_TERMINAL_PROMPT: '0',
    GCM_INTERACTIVE: 'never',
    GIT_ATTR_NOSYSTEM: '1',
    GIT_NO_LAZY_FETCH: '1',
    GIT_NO_REPLACE_OBJECTS: '1',
    LC_ALL: 'C',
    LANG: 'C'
  };
  return {
    remote,
    env,
    downloadEnv: {
      ...env,
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: `http.https://${host}/.extraHeader`,
      GIT_CONFIG_VALUE_0: `Authorization: Basic ${Buffer.from(`${input.login}:${input.token}`).toString('base64')}`
    },
    flags: [
      '--no-replace-objects',
      '-c',
      'protocol.allow=never',
      '-c',
      'protocol.https.allow=always',
      '-c',
      'http.followRedirects=false',
      '-c',
      `http.curloptResolve=${host}:443:${address.includes(':') ? `[${address}]` : address}`,
      '-c',
      'credential.helper=',
      '-c',
      `core.hooksPath=${input.control}`,
      '-c',
      'core.fsmonitor=false',
      '-c',
      `core.attributesFile=${config}`,
      '-c',
      'gc.auto=0',
      '-c',
      'maintenance.auto=false',
      '-c',
      'submodule.recurse=false',
      '-c',
      'http.sslVerify=true',
      '-c',
      'http.proxy=',
      '-c',
      'http.lowSpeedLimit=1',
      '-c',
      'http.lowSpeedTime=60'
    ]
  };
}
