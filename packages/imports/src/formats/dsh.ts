import { z } from 'zod';
import { compareVersions, decodeUtf8, finding, sourceFingerprint } from './util.js';
import type {
  EcosystemParseResult,
  ImportFinding,
  ParsedAsset,
  ParsedCapability,
  RawEcosystemBundle
} from '../local-preview/formats/types.js';

/**
 * DSH release document parser (`tlaic.plugin.release/v1`) — the immutable
 * published payload of the legacy plugin distribution spec. Static decode and
 * classification only: artifact bytes are referenced by digest, never fetched.
 *
 * Fail-closed rules (worklist P11 acceptance): unknown permissionSummary
 * tokens, unsupported artifact platforms and a host baseline above this
 * build's supported host version are NEVER auto-allowed — they block.
 */

const RELEASE_SCHEMA_VERSION = 'tlaic.plugin.release/v1';
/** Host baseline this build can statically vouch for; revisited with P07. */
export const DSH_HOST_BASELINE = '1.0.0';
/** Permission tokens observed in the legacy distribution examples. */
export const DSH_KNOWN_PERMISSIONS = ['memory_read', 'memory_add'] as const;
export const SUPPORTED_PLATFORMS = [
  'linux/amd64',
  'linux/arm64',
  'darwin/amd64',
  'darwin/arm64'
] as const;

const digestSchema = z.string().regex(/^sha256:[0-9a-f]{64}$/);
const tokenSchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/);
const semverSchema = z.string().regex(/^\d+\.\d+\.\d+(?:[-+][A-Za-z0-9.-]+)?$/);

const releaseSchema = z.strictObject({
  schemaVersion: z.literal(RELEASE_SCHEMA_VERSION),
  packageRef: z.strictObject({
    sourceNamespace: tokenSchema,
    publisher: tokenSchema,
    packageKey: tokenSchema
  }),
  version: semverSchema,
  manifestDigest: digestSchema,
  descriptorClosureDigest: digestSchema,
  artifacts: z
    .array(
      z.strictObject({
        purpose: tokenSchema,
        mediaType: z.string().min(1).max(200),
        bytes: z.number().int().positive(),
        digest: digestSchema,
        os: z.string().max(40).optional(),
        arch: z.string().max(40).optional()
      })
    )
    .min(1)
    .max(32),
  contracts: z.array(tokenSchema).min(1).max(18),
  compatibility: z.strictObject({
    hostMin: semverSchema.optional(),
    sdkMin: semverSchema.optional(),
    platforms: z.array(z.string().max(40)).max(16).optional()
  }),
  configurationSchemaRef: digestSchema.nullable(),
  dependencies: z
    .array(
      z.strictObject({
        kind: tokenSchema,
        sourceNamespace: tokenSchema,
        key: tokenSchema,
        version: semverSchema.optional(),
        optional: z.boolean().optional()
      })
    )
    .max(64),
  license: z.strictObject({
    spdx: z.string().min(1).max(120),
    url: z.string().max(500).optional()
  }),
  publishedAt: z.string().min(1).max(64),
  delivery: z.string().max(40).optional(),
  protocol: z.string().max(40).optional(),
  permissionSummary: z.array(z.string().max(120)).max(64).optional()
});

const contractPattern = /^harness\.([a-z0-9][a-z0-9-]{0,38})\.v(\d+)$/;

function parseContract(contract: string): ParsedCapability | ImportFinding {
  const match = contractPattern.exec(contract);
  if (!match) {
    return finding(
      'unknown_contract',
      'block',
      `契约 "${contract}" 不符合当前版本可映射的 harness.<name>.v<n> 格式。`
    );
  }
  return {
    id: `dsh.${match[1]}`,
    version: `${match[2]}.0.0`,
    // Contracts declare no effect; classify conservatively until P07 execution semantics exist.
    sideEffect: 'external-unknown',
    origin: `dsh.contract:${contract}`
  };
}

export function parseDshRelease(bundle: RawEcosystemBundle): EcosystemParseResult {
  const file = bundle.files.find((candidate) => candidate.path.endsWith('.json'));
  if (!file) {
    return {
      ok: false,
      error: '包内缺少发布文档',
      findings: [finding('missing_release_document', 'block', '包内没有 JSON 发布文档。')]
    };
  }
  const text = decodeUtf8(file.content);
  if (text === null) {
    return {
      ok: false,
      error: '发布文档不是有效的 UTF-8',
      findings: [finding('invalid_utf8', 'block', '发布文档不是有效的 UTF-8。')]
    };
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return {
      ok: false,
      error: '发布文档不是有效的 JSON',
      findings: [finding('invalid_json', 'block', '发布文档不是有效的 JSON。')]
    };
  }
  const parsed = releaseSchema.safeParse(raw);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((issue) => `${issue.path.join('.') || 'root'}: ${issue.message}`)
      .join('; ');
    return {
      ok: false,
      error: `发布文档被拒绝：${issues}`,
      findings: [finding('schema_violation', 'block', `发布文档被拒绝：${issues}`)]
    };
  }
  const release = parsed.data;
  const findings: ImportFinding[] = [];
  const capabilities: ParsedCapability[] = [];

  for (const contract of release.contracts) {
    const mapped = parseContract(contract);
    if ('severity' in mapped) findings.push(mapped);
    else capabilities.push(mapped);
  }

  const seenArtifacts = new Set<string>();
  const assets: ParsedAsset[] = [];
  for (const artifact of release.artifacts) {
    const dedupeKey = `${artifact.purpose}\0${artifact.digest}`;
    if (seenArtifacts.has(dedupeKey)) {
      findings.push(finding('duplicate_artifact', 'block', `产物重复：${artifact.purpose}。`));
      continue;
    }
    seenArtifacts.add(dedupeKey);
    if (artifact.os !== undefined || artifact.arch !== undefined) {
      const platform = `${artifact.os ?? 'any'}/${artifact.arch ?? 'any'}`;
      if (!(SUPPORTED_PLATFORMS as readonly string[]).includes(platform)) {
        findings.push(
          finding('unsupported_platform', 'block', `产物目标平台不受支持：${platform}。`)
        );
      }
    }
    // Artifact bytes stay remote; the digest reference is all we record (P13 owns bytes).
    assets.push({
      path: `artifacts/${artifact.purpose}`,
      kind: 'reference',
      mediaType: artifact.mediaType,
      contentDigest: artifact.digest,
      sizeBytes: artifact.bytes
    });
  }

  for (const platform of release.compatibility.platforms ?? []) {
    if (!(SUPPORTED_PLATFORMS as readonly string[]).includes(platform)) {
      findings.push(finding('unsupported_platform', 'block', `兼容平台不受支持：${platform}。`));
    }
  }
  if (
    release.compatibility.hostMin !== undefined &&
    compareVersions(release.compatibility.hostMin, DSH_HOST_BASELINE) > 0
  ) {
    findings.push(
      finding(
        'unsupported_host',
        'block',
        `需要宿主 >= ${release.compatibility.hostMin}，当前版本支持到 ${DSH_HOST_BASELINE}。`
      )
    );
  }

  const knownPermissions: readonly string[] = DSH_KNOWN_PERMISSIONS;
  for (const permission of release.permissionSummary ?? []) {
    if (!knownPermissions.includes(permission)) {
      findings.push(
        finding(
          'unknown_permission',
          'block',
          `权限 "${permission}" 不在已知权限注册表中，不会自动允许。`
        )
      );
    }
  }

  if (release.dependencies.length > 0) {
    findings.push(
      finding(
        'dependencies_declared',
        'info',
        `已记录 ${release.dependencies.length} 条依赖声明，将在安装准入阶段解析。`
      )
    );
  }

  const sourceDigest = sourceFingerprint(
    [
      'dsh',
      release.packageRef.sourceNamespace,
      release.packageRef.publisher,
      release.packageRef.packageKey,
      release.version
    ],
    bundle.files
  );

  return {
    ok: true,
    pkg: {
      market: 'dsh',
      source: 'dsh',
      name: release.packageRef.packageKey,
      version: release.version,
      license: release.license.spdx,
      capabilities,
      findings,
      assets,
      dependencies: release.dependencies.map((dependency) => ({
        kind: dependency.kind,
        sourceNamespace: dependency.sourceNamespace,
        packageKey: dependency.key,
        ...(dependency.version !== undefined ? { version: dependency.version } : {}),
        ...(dependency.optional !== undefined ? { optional: dependency.optional } : {})
      })),
      skippedFiles: [],
      sourceDigest
    }
  };
}
