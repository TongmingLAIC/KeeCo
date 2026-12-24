import type { McpFramework } from '@keeco/contracts';
import {
  IntegrationFailure,
  missing,
  realDirectory
} from '@keeco/plugins/composition/libraries/skills/snapshots';
import { applyEdits, modify } from 'jsonc-parser';
import { randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import { link, lstat, open, realpath, rename, rm } from 'node:fs/promises';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import {
  frameworkMcpConfigPath,
  frameworkMcpSection,
  parseFrameworkMcpConfig
} from './local-mcp-discovery.js';

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function connection(framework: McpFramework, url: string, token: string) {
  const headers = { Authorization: 'Bearer ' + token };
  switch (framework) {
    case 'codex':
      return { url, http_headers: headers };
    case 'opencode':
      return { type: 'remote', url, headers, oauth: false };
    case 'gemini-cli':
    case 'qwen-code':
      return { httpUrl: url, headers };
    case 'copilot-cli':
      return { type: 'http', url, headers, tools: ['*'] };
    case 'cursor':
      return { url, headers };
    case 'claude-code':
      return { type: 'http', url, headers };
    case 'claude-desktop':
      return {
        command: process.execPath,
        args: [fileURLToPath(new URL('../dist/mcp-desktop-stdio.js', import.meta.url)), url],
        env: { KEECO_MCP_TOKEN: token }
      };
  }
}

function credential(entry: Record<string, unknown>, framework: McpFramework) {
  if (framework === 'claude-desktop') {
    return record(entry.env) && typeof entry.env.KEECO_MCP_TOKEN === 'string'
      ? entry.env.KEECO_MCP_TOKEN
      : '';
  }
  const headers = framework === 'codex' ? entry.http_headers : entry.headers;
  return record(headers) &&
    typeof headers.Authorization === 'string' &&
    headers.Authorization.startsWith('Bearer ')
    ? headers.Authorization.slice(7)
    : '';
}

async function snapshot(file: string) {
  const handle = await open(
    file,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
  ).catch((e: unknown) => {
    if (missing(e)) return null;
    throw e;
  });
  if (!handle) return null;
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > 4_000_000) throw Error('invalid_config_file');
    const bytes = Buffer.alloc(stat.size + 1);
    let count = 0;
    while (count < bytes.length) {
      const { bytesRead } = await handle.read(bytes, count, bytes.length - count);
      if (!bytesRead) break;
      count += bytesRead;
    }
    if (count !== stat.size) throw Error('config_changed');
    return { body: bytes.toString('utf8', 0, count), stat };
  } finally {
    await handle.close();
  }
}

/** Only the host chooses the destination, server name, endpoint and credential. */
export async function installFrameworkMcp(
  home: string,
  codexProfile: string,
  framework: McpFramework,
  grant: {
    id: string;
    url: string;
    matches(token: string): boolean;
    reserve(token: string): Promise<void>;
  }
) {
  const destination = resolve(frameworkMcpConfigPath(home, codexProfile, framework));
  const directory = dirname(destination);
  const configuredOutsideHome = framework === 'codex' && !directory.startsWith(resolve(home) + sep);
  const base = configuredOutsideHome ? dirname(directory) : home;
  const parts = relative(base, directory).split(sep).filter(Boolean);
  const root = await realDirectory(base, ...parts);
  const primaryFile = join(root, basename(destination));
  const primary = await snapshot(primaryFile);
  const overlay = framework === 'opencode' ? await snapshot(primaryFile + 'c') : null;
  const file = overlay ? primaryFile + 'c' : primaryFile;
  const saved = overlay ?? primary;
  const isToml = framework === 'codex';
  const section = frameworkMcpSection(framework);
  const body = saved?.body ?? (isToml ? '' : '{}\n');
  const key = 'keeco-' + grant.id;
  // Check both OpenCode layers before adding a server or accepting an earlier installation.
  let present = false;
  for (const source of [primary, overlay]) {
    if (!source) continue;
    let servers: unknown;
    try {
      const config = parseFrameworkMcpConfig(framework, source.body);
      servers = Object.hasOwn(config, section) ? config[section] : {};
    } catch {
      throw new IntegrationFailure('客户端配置格式无效，请修复后重试。');
    }
    if (!record(servers)) throw new IntegrationFailure('客户端配置格式无效，请修复后重试。');
    if (!Object.hasOwn(servers, key)) continue;
    const entry = servers[key];
    const token = record(entry) ? credential(entry, framework) : '';
    if (
      !grant.matches(token) ||
      !isDeepStrictEqual(entry, connection(framework, grant.url, token), { skipPrototype: true })
    )
      throw new IntegrationFailure('客户端已有同名连接，请检查其配置后重试。');
    present = true;
  }
  if (present) return;
  const token = randomBytes(32).toString('base64url');
  const entry = connection(framework, grant.url, token);
  const eol = body.includes('\r\n') ? '\r\n' : '\n';
  let next: string;
  if (isToml) {
    // Append a new table so comments and formatting in the rest of the profile survive.
    next =
      body +
      [
        '',
        '[' + section + '.' + key + ']',
        'url = ' + JSON.stringify(grant.url),
        'http_headers = { Authorization = ' + JSON.stringify('Bearer ' + token) + ' }',
        ''
      ].join(eol);
  } else {
    next = applyEdits(
      body,
      modify(body, [section, key], entry, {
        formattingOptions: { insertSpaces: true, tabSize: 2, eol }
      })
    );
  }
  try {
    const entries = parseFrameworkMcpConfig(framework, next)[section];
    if (!record(entries) || !isDeepStrictEqual(entries[key], entry, { skipPrototype: true }))
      throw Error('invalid_edit');
  } catch {
    throw new IntegrationFailure('无法合并客户端配置，请检查 MCP 服务配置后重试。');
  }
  const staging = join(root, '.keeco-mcp-' + randomBytes(12).toString('hex') + '.tmp');
  const out = await open(staging, 'wx', 0o600);
  try {
    try {
      await out.writeFile(next);
      await out.sync();
    } finally {
      await out.close();
    }
    const now = await lstat(file).catch((e: unknown) => {
      if (missing(e)) return null;
      throw e;
    });
    if (
      (await realpath(directory)) !== root ||
      now?.ino !== saved?.stat.ino ||
      now?.dev !== saved?.stat.dev ||
      now?.ctimeMs !== saved?.stat.ctimeMs
    )
      throw new IntegrationFailure('客户端配置刚被修改，请重试。');
    // Register the digest before exposing the entry. A retry can recognize an already-published file.
    await grant.reserve(token);
    if (saved) await rename(staging, file);
    else await link(staging, file);
  } finally {
    await rm(staging, { force: true });
  }
}
