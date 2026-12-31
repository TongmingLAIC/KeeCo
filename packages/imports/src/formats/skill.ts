import { parse as parseYaml } from 'yaml';
import { assetEntry, decodeUtf8, finding, sanitizeSegment, sourceFingerprint } from './util.js';
import type {
  EcosystemParseResult,
  ImportFinding,
  ParsedAsset,
  ParsedCapability,
  RawEcosystemBundle
} from '../local-preview/formats/types.js';

/**
 * SKILL.md bundle parser for open skill markets (SkillHub / ClawHub /
 * skills.sh / SkillsMP / arbitrary URL). Mirrors the legacy openmarket
 * normalize + review essentials: YAML frontmatter (name/description/license/
 * tags/operations/compatibility), 64KiB instruction cap, companion-file
 * classification, and a fail-closed static review (secrets markers, path
 * traversal, sensitive filenames, oversized assets). Static only — companion
 * code is indexed as metadata, never run.
 */

export const SKILL_ENTRY_PATH = 'SKILL.md';
const MAX_INSTRUCTION_BYTES = 64 * 1024;
const MAX_ASSET_BYTES = 512 * 1024;
const MAX_ASSET_COUNT = 64;

const SECRET_MARKERS = [
  'bearer ',
  'api_key=',
  'apikey=',
  'password=',
  'secret=',
  'private_key',
  'begin rsa private key'
] as const;

const CODE_EXTENSIONS = ['.js', '.mjs', '.cjs', '.ts', '.py', '.sh', '.rb', '.go'] as const;

interface SkillFrontmatter {
  name?: unknown;
  description?: unknown;
  license?: unknown;
  tags?: unknown;
  operations?: unknown;
  compatibility?: unknown;
  metadata?: unknown;
}

function splitFrontmatter(text: string): { frontmatter: string | null; body: string } | null {
  const open = /^---\r?\n/.exec(text);
  if (!open) return { frontmatter: null, body: text };
  const rest = text.slice(open[0].length);
  const empty = /^---(?:\r?\n([\s\S]*)|[ \t]*)$/.exec(rest);
  if (empty) return { frontmatter: '', body: empty[1] ?? '' };
  const close = /\r?\n---(?:\r?\n|[ \t]*$)/.exec(rest);
  if (!close) return null; // unterminated frontmatter
  return {
    frontmatter: rest.slice(0, close.index),
    body: rest.slice(close.index + close[0].length)
  };
}

function asStringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === 'string');
}

function classifyCompanion(path: string): ParsedAsset['kind'] {
  const lower = path.toLowerCase();
  return (CODE_EXTENSIONS as readonly string[]).some((ext) => lower.endsWith(ext))
    ? 'code'
    : 'reference';
}

function inferOperations(body: string): string[] {
  const matches = body.match(/^#{1,3}\s+(.+)$/gm) ?? [];
  const ops: string[] = [];
  for (const heading of matches.slice(0, 8)) {
    const op = sanitizeSegment(heading.replace(/^#{1,3}\s+/, ''));
    if (op === '' || op === 'skill' || op === 'overview' || op === 'description') continue;
    if (!/[a-z]/.test(op)) continue;
    if (!ops.includes(op)) ops.push(op);
    if (ops.length >= 5) break;
  }
  return ops;
}

export function parseSkillBundle(bundle: RawEcosystemBundle): EcosystemParseResult {
  const findings: ImportFinding[] = [];
  const market = bundle.market;

  const entry = bundle.files.find(
    (file) => file.path === SKILL_ENTRY_PATH || file.path.toLowerCase() === 'skill.md'
  );
  if (!entry) {
    return {
      ok: false,
      error: '缺少 SKILL.md',
      findings: [finding('missing_skill_md', 'block', '缺少 SKILL.md。')]
    };
  }
  const instruction = decodeUtf8(entry.content);
  if (instruction === null) {
    return {
      ok: false,
      error: 'SKILL.md 不是有效的 UTF-8',
      findings: [finding('invalid_utf8', 'block', 'SKILL.md 不是有效的 UTF-8。')]
    };
  }
  if (entry.content.byteLength > MAX_INSTRUCTION_BYTES) {
    return {
      ok: false,
      error: 'SKILL.md 超过 64KiB',
      findings: [finding('instruction_too_large', 'block', 'SKILL.md 超过 64KiB。')]
    };
  }

  const split = splitFrontmatter(instruction);
  if (split === null) {
    return {
      ok: false,
      error: 'YAML frontmatter 未闭合',
      findings: [finding('unterminated_frontmatter', 'block', 'SKILL.md 的 frontmatter 未闭合。')]
    };
  }
  let frontmatter: SkillFrontmatter = {};
  if (split.frontmatter !== null && split.frontmatter.trim() !== '') {
    try {
      const parsed = parseYaml(split.frontmatter) as unknown;
      if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
        frontmatter = parsed as SkillFrontmatter;
      }
    } catch (error) {
      return {
        ok: false,
        error: `SKILL.md frontmatter 无效：${error instanceof Error ? error.message : '解析错误'}`,
        findings: [
          finding('invalid_frontmatter', 'block', 'SKILL.md 的 frontmatter 不是有效的 YAML。')
        ]
      };
    }
  }

  // Review gate: secret-looking content never enters the ledger as importable.
  const lowerInstruction = instruction.toLowerCase();
  for (const marker of SECRET_MARKERS) {
    if (lowerInstruction.includes(marker)) {
      findings.push(finding('secret_like_content', 'block', 'SKILL.md 疑似包含凭据或密钥。'));
      break;
    }
  }

  // Fail-closed: any compatibility/host/OS declaration we cannot verify keeps
  // the package out of the fully-importable verdict.
  if (frontmatter.compatibility !== undefined) {
    findings.push(
      finding(
        'compatibility_not_verified',
        'warn',
        'frontmatter 声明了当前版本无法验证的兼容性/宿主/操作系统要求，不会自动允许。'
      )
    );
  }

  const skippedFiles: string[] = [];
  const assets: ParsedAsset[] = [];
  for (const file of bundle.files) {
    if (file === entry) continue;
    const path = file.path;
    const base = path.split('/').pop()?.toLowerCase() ?? '';
    if (path.includes('..') || path.startsWith('/') || path.includes('\\')) {
      findings.push(finding('path_traversal', 'block', `资源路径不安全：${path}`));
      continue;
    }
    if (
      base === '.env' ||
      base.endsWith('.pem') ||
      base.endsWith('.key') ||
      base === 'id_rsa' ||
      base.includes('secret')
    ) {
      findings.push(finding('sensitive_filename', 'block', `拒绝敏感文件名：${path}`));
      continue;
    }
    if (file.content.byteLength === 0 || file.content.byteLength > MAX_ASSET_BYTES) {
      if (file.content.byteLength > MAX_ASSET_BYTES) {
        findings.push(finding('asset_too_large', 'block', `资源超过 512KiB：${path}`));
      }
      skippedFiles.push(path);
      continue;
    }
    const segments = path.split('/').map((segment) => sanitizeSegment(segment, 62));
    const sanitizedPath = segments.join('/');
    if (
      segments.some((segment) => segment === '') ||
      sanitizedPath.length > 128 ||
      sanitizedPath.includes('//')
    ) {
      skippedFiles.push(path);
      findings.push(finding('skipped_file', 'info', `未导入附属文件：${path}`));
      continue;
    }
    const kind = classifyCompanion(path);
    if (kind === 'code') {
      findings.push(finding('executable_code', 'warn', `包含附属代码文件：${path}`));
    }
    assets.push(
      assetEntry(sanitizedPath, kind, file.mediaType ?? 'application/octet-stream', file.content)
    );
  }
  if (bundle.files.length > MAX_ASSET_COUNT) {
    findings.push(finding('too_many_assets', 'block', `资源数量超过 ${MAX_ASSET_COUNT}。`));
  }

  const name =
    (typeof frontmatter.name === 'string' && frontmatter.name.trim() !== ''
      ? frontmatter.name.trim()
      : bundle.slug) ?? 'unnamed-skill';
  const license =
    (typeof frontmatter.license === 'string' && frontmatter.license.trim() !== ''
      ? frontmatter.license.trim()
      : bundle.license) ?? null;

  const declaredOps = asStringList(frontmatter.operations)
    .map((op) => sanitizeSegment(op))
    .filter((op) => op !== '');
  const operations = [...new Set(declaredOps)];
  if (operations.length === 0) operations.push(...inferOperations(split.body));
  if (operations.length === 0) operations.push('execute');

  const version = bundle.version ?? '0.0.0';
  if (!bundle.version) {
    findings.push(finding('version_unspecified', 'info', '市场未提供版本，记录为 0.0.0。'));
  }

  const slug = sanitizeSegment(bundle.slug ?? name);
  const capabilities: ParsedCapability[] = operations.map((op) => ({
    id: `skill.${slug === '' ? 'unnamed' : slug}.${op}`,
    version,
    // Instructions drive tools whose effects are unknown at import time.
    sideEffect: 'external-unknown' as const,
    origin: `${market}.operation:${op}`
  }));

  const sourceDigest = sourceFingerprint(
    [market, bundle.owner ?? '', bundle.slug ?? '', version],
    bundle.files
  );

  return {
    ok: true,
    pkg: {
      market,
      source: 'skill',
      name: `oss.${market}.${sanitizeSegment(bundle.owner ?? 'unknown')}.${slug === '' ? 'unnamed' : slug}`,
      version,
      license,
      entry: SKILL_ENTRY_PATH,
      capabilities,
      findings,
      assets,
      dependencies: [],
      skippedFiles,
      sourceDigest
    }
  };
}
