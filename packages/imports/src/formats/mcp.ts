import { z } from 'zod';
import { decodeUtf8, finding, sanitizeSegment, sourceFingerprint } from './util.js';
import type {
  EcosystemParseResult,
  ImportFinding,
  ParsedCapability,
  RawEcosystemBundle
} from '../local-preview/formats/types.js';

/**
 * MCP server descriptor parser (legacy `pluginruntime` descriptor codec
 * shape). Static classification only. Fail-closed transport rule: a
 * `command`/stdio descriptor asks this process to spawn a local executable —
 * that is the isolated host's job, so it blocks here. Remote (`url`)
 * descriptors are classifiable; their tools map to capabilities, with any
 * effect token outside the contracts enum recorded as 'external-unknown'.
 * Environment values are NEVER recorded — only key names (secret hygiene).
 */

const componentKeySchema = z.string().regex(/^[a-z][a-z0-9_.-]{0,127}$/);

const mcpServerSchema = z.strictObject({
  protocol: z.literal('mcp'),
  type: z.string().max(40).optional(),
  command: z.string().max(500).optional(),
  args: z.array(z.string().max(500)).max(128).optional(),
  cwd: z.string().max(500).optional(),
  environment: z.record(z.string(), z.string()).optional(),
  url: z.string().max(1000).optional(),
  oauthResource: z.string().max(500).optional(),
  httpHeaders: z.record(z.string(), z.string()).optional(),
  connectionHeaders: z.record(z.string(), z.string()).optional(),
  connection: z.string().max(40).optional(),
  tools: z
    .array(
      z.strictObject({
        name: componentKeySchema,
        description: z.string().min(1).max(4096),
        inputSchema: z.record(z.string(), z.unknown()),
        outputSchema: z.record(z.string(), z.unknown()),
        effect: componentKeySchema
      })
    )
    .max(128)
    .optional(),
  startupTimeoutSeconds: z.number().int().positive().max(3600).optional(),
  toolTimeoutSeconds: z.number().int().positive().max(3600).optional()
});

function mapEffect(
  effect: string,
  toolName: string,
  findings: ImportFinding[]
): ParsedCapability['sideEffect'] {
  if (effect === 'none') return 'none';
  if (effect === 'idempotent') return 'idempotent';
  findings.push(
    finding(
      'unrecognized_effect',
      'warn',
      `工具 "${toolName}" 声明的副作用 "${effect}" 不在已知词表中，归类为 external-unknown。`
    )
  );
  return 'external-unknown';
}

export function parseMcpServer(bundle: RawEcosystemBundle): EcosystemParseResult {
  const file = bundle.files.find((candidate) => candidate.path.endsWith('.json'));
  if (!file) {
    return {
      ok: false,
      error: '包内缺少服务描述',
      findings: [finding('missing_descriptor', 'block', '包内没有 MCP 服务描述 JSON。')]
    };
  }
  const text = decodeUtf8(file.content);
  if (text === null) {
    return {
      ok: false,
      error: '描述不是有效的 UTF-8',
      findings: [finding('invalid_utf8', 'block', '描述不是有效的 UTF-8。')]
    };
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return {
      ok: false,
      error: '描述不是有效的 JSON',
      findings: [finding('invalid_json', 'block', '描述不是有效的 JSON。')]
    };
  }
  const parsed = mcpServerSchema.safeParse(raw);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((issue) => `${issue.path.join('.') || 'root'}: ${issue.message}`)
      .join('; ');
    return {
      ok: false,
      error: `描述被拒绝：${issues}`,
      findings: [finding('schema_violation', 'block', `描述被拒绝：${issues}`)]
    };
  }
  const server = parsed.data;
  const findings: ImportFinding[] = [];

  const url = server.url?.trim() ?? '';
  const command = server.command?.trim() ?? '';
  if (command !== '') {
    findings.push(
      finding(
        'local_process_transport',
        'block',
        `描述会启动本地进程 "${command}"；执行由隔离宿主负责，因此不会自动允许。`
      )
    );
  } else if (url === '') {
    findings.push(
      finding('missing_transport', 'block', '描述既未声明远程 url，也未声明 command。')
    );
  } else if (!/^https:\/\//.test(url)) {
    findings.push(finding('insecure_transport', 'block', `远程端点 "${url}" 不是 https。`));
  }

  const environmentKeys = Object.keys(server.environment ?? {});
  if (environmentKeys.length > 0) {
    findings.push(
      finding(
        'environment_declared',
        'info',
        `已记录环境变量名（${environmentKeys.join(', ')}），不保存变量值。`
      )
    );
  }

  const serverKey = sanitizeSegment(bundle.slug ?? 'server');
  const capabilities: ParsedCapability[] = [];
  const seenTools = new Set<string>();
  for (const tool of server.tools ?? []) {
    if (seenTools.has(tool.name)) {
      findings.push(finding('duplicate_tool', 'block', `工具名称重复："${tool.name}"。`));
      continue;
    }
    seenTools.add(tool.name);
    // Ledger capability segments allow only [a-z0-9-]; fold underscores/dots.
    const toolSegment = sanitizeSegment(tool.name).replace(/[_.]/g, '-');
    const capabilityId = `mcp.${serverKey === '' ? 'server' : serverKey}.${toolSegment}`;
    if (!/^[a-z][a-z0-9-]{0,7}(?:\.[a-z0-9][a-z0-9-]{0,39})+$/.test(capabilityId)) {
      findings.push(
        finding(
          'unmappable_tool',
          'warn',
          `工具 "${tool.name}" 无法映射为账本能力 id，已从索引中移除。`
        )
      );
      continue;
    }
    capabilities.push({
      id: capabilityId,
      version: bundle.version ?? '0.0.0',
      sideEffect: mapEffect(tool.effect, tool.name, findings),
      origin: `mcp.tool:${tool.name}`
    });
  }
  if ((server.tools ?? []).length === 0) {
    findings.push(finding('no_tools', 'warn', '描述未声明任何工具，无可索引内容。'));
  }

  const version = bundle.version ?? '0.0.0';
  if (!bundle.version) {
    findings.push(finding('version_unspecified', 'info', '市场未提供版本，记录为 0.0.0。'));
  }

  const sourceDigest = sourceFingerprint(['mcp', serverKey, version], bundle.files);
  return {
    ok: true,
    pkg: {
      market: 'mcp',
      source: 'mcp',
      name: serverKey === '' ? 'mcp-server' : `mcp-${serverKey}`,
      version,
      license: bundle.license ?? null,
      capabilities,
      findings,
      assets: [],
      dependencies: [],
      skippedFiles: [],
      sourceDigest
    }
  };
}
