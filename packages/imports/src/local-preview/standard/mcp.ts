import { decodeUtf8 } from '../formats/bytes.js';
import {
  MCP_SCHEMA,
  diagnostic,
  isObject,
  validPackagePath,
  hasControlCharacters
} from './types.js';
import type { StandardDiagnostic, StandardMcpServer, StandardServer } from './types.js';

function strings(value: unknown): value is Record<string, string> {
  return isObject(value) && Object.values(value).every((v) => typeof v === 'string');
}
function closed(value: Record<string, unknown>, keys: string[]): void {
  if (Object.keys(value).some((key) => !keys.includes(key)))
    throw new Error('MCP 服务包含未知字段');
}
/** Normalize only fields defined as paths, never args/env. */
function relativePath(value: string): string {
  if (!value.startsWith('./') || value.includes('\\') || hasControlCharacters(value))
    throw new Error('插件相对路径无效');
  const parts: string[] = [];
  for (const part of value.split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') {
      if (!parts.length) throw new Error('包内路径超出根目录');
      parts.pop();
    } else parts.push(part);
  }
  const normalized = parts.join('/') || '.';
  if (normalized !== '.' && !validPackagePath(normalized)) throw new Error('包内路径无效');
  return normalized;
}
function server(name: string, raw: unknown): StandardServer {
  if (!isObject(raw)) throw new Error('MCP 服务必须是对象');
  const paths: StandardServer['paths'] = [];
  if (raw['type'] === 'stdio') {
    closed(raw, ['type', 'command', 'args', 'env', 'cwd']);
    const command = raw['command'];
    if (
      typeof command !== 'string' ||
      !command ||
      /\s/u.test(command) ||
      hasControlCharacters(command)
    )
      throw new Error('command 必须是单个可执行名称');
    if (command.startsWith('./')) {
      const path = relativePath(command);
      if (path === '.') throw new Error('command 必须指向文件');
      paths.push({ path, declaredPath: command, kind: 'file' });
    } else if (/[\\/:]/.test(command) || command === '.' || command === '..') {
      throw new Error('command 必须是裸名称或插件相对路径');
    }
    if (
      'args' in raw &&
      (!Array.isArray(raw['args']) || !raw['args'].every((v) => typeof v === 'string'))
    )
      throw new Error('args 无效');
    if (
      'env' in raw &&
      (!strings(raw['env']) ||
        Object.keys(raw['env']).some((k) => ['PLUGIN_ROOT', 'PLUGIN_DATA'].includes(k)))
    )
      throw new Error('环境变量项无效或使用了保留名称');
    if ('cwd' in raw) {
      const cwd = raw['cwd'];
      if (typeof cwd !== 'string') throw new Error('cwd 无效');
      if (cwd.startsWith('./'))
        paths.push({ path: relativePath(cwd), declaredPath: cwd, kind: 'directory' });
      else if (cwd === '${PLUGIN_ROOT}' || cwd.startsWith('${PLUGIN_ROOT}/'))
        paths.push({
          path: relativePath(`.${cwd.slice('${PLUGIN_ROOT}'.length) || '/'}`),
          declaredPath: `.${cwd.slice('${PLUGIN_ROOT}'.length) || '/'}`,
          kind: 'directory'
        });
      else if (cwd === '${PLUGIN_DATA}' || cwd.startsWith('${PLUGIN_DATA}/'))
        relativePath(`.${cwd.slice('${PLUGIN_DATA}'.length) || '/'}`);
      else throw new Error('cwd 基准目录无效');
    }
  } else if (raw['type'] === 'streamable-http' || raw['type'] === 'sse') {
    closed(raw, ['type', 'url', 'headers']);
    if (typeof raw['url'] !== 'string' || !/^https?:\/\//.test(raw['url']))
      throw new Error('MCP URL 无效');
    let url: URL;
    try {
      url = new URL(raw['url']);
    } catch {
      throw new Error('MCP URL 无效');
    }
    if (url.username || url.password || url.hash || raw['url'].includes('#'))
      throw new Error('MCP URL 不能包含凭据或片段');
    const host = url.hostname.replace(/^\[|\]$/g, '');
    const loopback =
      host === 'localhost' || host === '::1' || /^127(?:\.[0-9]{1,3}){3}$/.test(host);
    if (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback))
      throw new Error('非本机 MCP 必须使用 HTTPS');
    if ('headers' in raw) {
      if (!strings(raw['headers'])) throw new Error('headers 无效');
      const seen = new Set<string>();
      for (const [key, value] of Object.entries(raw['headers'])) {
        if (seen.has(key.toLowerCase())) throw new Error('存在仅大小写不同的重复请求头');
        seen.add(key.toLowerCase());
        // HTTP field-name tokens and field values (HTAB, visible ASCII, or obs-text).
        if (!/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(key) || /[^\t\x20-\x7e\x80-\xff]/.test(value))
          throw new Error('HTTP 请求头无效');
      }
    }
  } else throw new Error('不支持的 MCP 传输类型');
  return { kind: 'mcp-server', name, config: structuredClone(raw) as StandardMcpServer, paths };
}

export function unavailableMcpPath(
  server: StandardServer,
  files: ReadonlyMap<string, Uint8Array>,
  directories: ReadonlySet<string>,
  denied?: ReadonlyMap<string, string>
) {
  return server.paths.find(
    (item) =>
      denied?.has(item.path) ||
      (item.path !== '.' &&
        (item.kind === 'file' ? !files.has(item.path) : !directories.has(item.path)))
  );
}

export function parseAgentPluginMcp(bytes: Uint8Array): {
  servers: StandardServer[];
  diagnostics: StandardDiagnostic[];
  valid: boolean;
} {
  const diagnostics: StandardDiagnostic[] = [];
  let raw: unknown;
  try {
    const text = decodeUtf8(bytes);
    if (text === null) throw new Error();
    raw = JSON.parse(text);
  } catch {
    return {
      servers: [],
      valid: false,
      diagnostics: [
        diagnostic('component', 'invalid_mcp', 'mcp.json', 'MCP 配置必须使用 UTF-8 JSON')
      ]
    };
  }
  if (
    !isObject(raw) ||
    raw['$schema'] !== MCP_SCHEMA ||
    !isObject(raw['mcpServers']) ||
    Object.keys(raw).some((k) => !['$schema', 'mcpServers'].includes(k))
  ) {
    return {
      servers: [],
      valid: false,
      diagnostics: [
        diagnostic('component', 'invalid_mcp', 'mcp.json', 'MCP 根配置无效，已停用 MCP')
      ]
    };
  }
  const servers: StandardServer[] = [];
  for (const [name, value] of Object.entries(raw['mcpServers'])) {
    try {
      servers.push(server(name, value));
    } catch (error) {
      diagnostics.push(
        diagnostic(
          'component',
          'invalid_mcp_server',
          `mcp.json/${name}`,
          error instanceof Error ? error.message : 'MCP 服务无效'
        )
      );
    }
  }
  return { servers, diagnostics, valid: diagnostics.length === 0 };
}
