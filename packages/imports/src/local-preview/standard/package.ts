import { contentDigest } from '../formats/bytes.js';
import { parseStandardManifest } from './manifest.js';
import { parseAgentSkill } from './skill.js';
import { parseAgentPluginMcp, unavailableMcpPath } from './mcp.js';
import { diagnostic, packageLimits, validPackagePath } from './types.js';
import type {
  AgentPluginBundle,
  PackageLimits,
  StandardDiagnostic,
  StandardPluginResult,
  StandardSkill
} from './types.js';

export function parseAgentPluginPackage(
  bundle: AgentPluginBundle,
  overrides: Partial<PackageLimits> = {}
): StandardPluginResult {
  return parseAgentPluginInventory(bundle, overrides);
}

/** Internal reader bridge: resolved entries come from bounded realpath checks. */
export function parseAgentPluginInventory(
  bundle: AgentPluginBundle,
  overrides: Partial<PackageLimits> = {},
  resolvedPaths?: ReadonlyMap<string, string | null>
): StandardPluginResult {
  const limits = packageLimits(overrides);
  const diagnostics: StandardDiagnostic[] = [];
  const fail = (code: string, message: string): StandardPluginResult => ({
    ok: false,
    error: message,
    diagnostics: [...diagnostics, diagnostic('resource', code, '', message)]
  });
  if (bundle.files.length > limits.maxFiles) return fail('file_count_limit', '文件数量超出上限');
  const files = new Map<string, Uint8Array>();
  let total = 0;
  for (const file of bundle.files) {
    if (typeof file.path !== 'string' || !(file.content instanceof Uint8Array))
      return fail('invalid_file', '包文件内容无效');
    if (!validPackagePath(file.path) || file.path.split('/').length > limits.maxDepth)
      return fail('invalid_path', '包内路径无效');
    if (files.has(file.path)) return fail('duplicate_path', '包内路径重复');
    if (file.content.byteLength > limits.maxFileBytes)
      return fail('file_size_limit', '单个文件大小超出上限');
    total += file.content.byteLength;
    if (total > limits.maxTotalBytes) return fail('total_size_limit', '包总大小超出上限');
    files.set(file.path, Uint8Array.from(file.content));
  }
  const directories = new Set<string>(bundle.directories ?? []);
  if (directories.size !== (bundle.directories ?? []).length)
    return fail('duplicate_path', '包内目录重复');
  if (directories.size > limits.maxFiles) return fail('file_count_limit', '目录数量超出上限');
  for (const path of directories)
    if (
      typeof path !== 'string' ||
      !validPackagePath(path) ||
      path.split('/').length > limits.maxDepth ||
      files.has(path)
    )
      return fail('invalid_path', '目录清单无效');
  for (const path of files.keys()) {
    const segments = path.split('/');
    while (segments.length > 1) {
      segments.pop();
      const parent = segments.join('/');
      if (files.has(parent)) return fail('invalid_path', '文件不能同时是目录');
      directories.add(parent);
    }
  }
  const denied = new Map((bundle.pathErrors ?? []).map((item) => [item.path, item.code]));
  if (denied.has('plugin.json') || !files.has('plugin.json'))
    return fail('missing_manifest', '根目录缺少可读取的 plugin.json');
  let parsed: ReturnType<typeof parseStandardManifest>;
  try {
    parsed = parseStandardManifest(files.get('plugin.json')!);
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : '清单无效',
      diagnostics: [diagnostic('format', 'invalid_manifest', 'plugin.json', '清单未通过校验')]
    };
  }
  diagnostics.push(...parsed.diagnostics);
  for (const [path, code] of denied)
    diagnostics.push(diagnostic('component', code, path, '包内路径被拒绝或不可用'));
  const skills: StandardSkill[] = [];
  if (files.has('skills') || denied.has('skills'))
    diagnostics.push(
      diagnostic('component', 'invalid_skills_location', 'skills', '技能目录位置无效，未读取技能')
    );
  else {
    for (const path of [...files.keys()].sort()) {
      const match = /^skills\/([^/]+)\/SKILL\.md$/.exec(path);
      if (!match || denied.has(path) || denied.has(`skills/${match[1]!}`)) continue;
      try {
        skills.push(parseAgentSkill(files.get(path)!, match[1]!, path));
      } catch (error) {
        diagnostics.push(
          diagnostic(
            'component',
            'invalid_skill',
            path,
            error instanceof Error ? error.message : '技能无效'
          )
        );
      }
    }
  }
  const mcp = files.get('mcp.json');
  const result =
    mcp && !denied.has('mcp.json')
      ? parseAgentPluginMcp(mcp)
      : { servers: [], diagnostics: [], valid: true };
  diagnostics.push(...result.diagnostics);
  if (directories.has('mcp.json') || denied.has('mcp.json'))
    diagnostics.push(
      diagnostic(
        'component',
        'invalid_mcp_location',
        'mcp.json',
        'mcp.json 位置无效，未读取 MCP 服务'
      )
    );
  const servers = result.servers.filter((server) => {
    if (resolvedPaths) {
      for (const item of server.paths) {
        const resolved = resolvedPaths.get(
          JSON.stringify([server.name, item.kind, item.declaredPath])
        );
        if (resolved === null || resolved === undefined) {
          diagnostics.push(
            diagnostic(
              'component',
              'mcp_path_denied',
              'mcp.json/' + server.name,
              '声明的路径未通过文件系统包含性或类型校验'
            )
          );
          return false;
        }
        item.path = resolved;
      }
    }
    const unavailable = unavailableMcpPath(server, files, directories, denied);
    if (unavailable) {
      diagnostics.push(
        diagnostic(
          'component',
          'unavailable_mcp_path',
          `mcp.json/${server.name}`,
          '声明的命令或工作目录缺失、被拒绝或类型不符'
        )
      );
      return false;
    }
    return true;
  });
  const ordered = [...files]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([path, content]) => ({ path, content }));
  const digest = contentDigest(
    JSON.stringify({
      files: ordered.map((file) => [file.path, contentDigest(file.content)]),
      directories: [...directories].sort()
    })
  );
  const version =
    typeof parsed.manifest['version'] === 'string' ? parsed.manifest['version'] : null;
  const reasons = [
    'platform_installation_not_connected',
    'mcp_runtime_not_connected',
    'filesystem_containment_unverified'
  ];
  diagnostics.push(
    ...reasons.map((code) => diagnostic('admission', code, '', '静态格式导入不授予安装或执行权限'))
  );
  return {
    ok: true,
    pkg: {
      format: 'agent-plugins',
      specVersion: '1.0.0',
      name: parsed.manifest['name'] as string,
      originalVersion: version,
      originalManifest: parsed.raw,
      manifest: parsed.manifest,
      sourceDigest: digest,
      files: ordered,
      directories: [...directories].sort(),
      skills,
      servers,
      diagnostics,
      schemaConformant: parsed.schemaConformant,
      provenance: 'supplied-bytes',
      containment: 'unverified',
      trust: 'untrusted',
      executable: false,
      admission: { installable: false, reasons }
    }
  };
}
