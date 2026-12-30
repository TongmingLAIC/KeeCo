import { parseAgentPluginPackage } from './local-preview/standard/package.js';
import { inspectAgentPluginPackage } from './standard/adapt.js';
import type { StandardInspection } from './standard/adapt.js';
import type { AgentPluginBundle, StandardPluginResult } from './local-preview/standard/types.js';
import { inspectImport } from './index.js';
import { hasBlock } from './formats/util.js';
import { parseDshRelease } from './formats/dsh.js';
import { parseMcpServer } from './formats/mcp.js';
import { parseSkillBundle } from './formats/skill.js';
import type { ImportManifest, ImportReport } from './index.js';
import type {
  EcosystemParseResult,
  ImportFinding,
  ParsedEcosystemPackage,
  RawEcosystemBundle
} from './local-preview/formats/types.js';

/**
 * Ecosystem adaptation bridge: parse one raw market bundle with
 * the matching static format parser, then fold the result into the ledger's
 * manifest/report model so per-source per-version verdicts AND their reasons
 * stay queryable through the existing import records.
 *
 * Verdict decision (fail-closed):
 * - any `block` finding                       → rejected
 * - no block, but dropped capabilities/warns  → partial
 * - clean                                     → importable (never executable)
 */
function parseLegacyEcosystemBundle(bundle: RawEcosystemBundle): EcosystemParseResult {
  switch (bundle.market) {
    case 'dsh':
      return parseDshRelease(bundle);
    case 'mcp':
      return parseMcpServer(bundle);
    case 'skillhub':
    case 'clawhub':
    case 'skillssh':
    case 'skillsmp':
    case 'url':
      return parseSkillBundle(bundle);
  }
}

function inspectLegacyEcosystemBundle(
  bundle: RawEcosystemBundle
):
  | { manifest: ImportManifest; report: ImportReport; pkg: ParsedEcosystemPackage }
  | { error: string; findings: ImportFinding[] } {
  const parsed = parseLegacyEcosystemBundle(bundle);
  if (!parsed.ok) {
    return { error: parsed.error, findings: parsed.findings };
  }
  const { pkg } = parsed;

  const base = inspectImport({
    source: pkg.source,
    name: pkg.name,
    version: pkg.version,
    ...(pkg.entry !== undefined ? { entry: pkg.entry } : {}),
    declaresCapabilities: pkg.capabilities.map((capability) => ({
      id: capability.id,
      version: capability.version,
      sideEffect: capability.sideEffect
    }))
  });
  if ('error' in base) {
    return { error: `适配后的清单被拒绝：${base.error}`, findings: [] };
  }

  const findings: ImportFinding[] = [...pkg.findings];
  const blocked = hasBlock(findings);
  const warned = findings.some((item) => item.severity === 'warn');

  let verdict = base.report.verdict;
  if (blocked) {
    verdict = 'rejected';
    // A blocked package imports nothing: every capability is withheld with reasons.
    for (const capability of base.report.capabilities) {
      if (capability.accepted) {
        capability.accepted = false;
        const reason = findings.find((item) => item.severity === 'block')?.message;
        if (reason !== undefined) capability.reason = reason;
      }
    }
  } else if (verdict === 'importable' && warned) {
    verdict = 'partial';
  }

  const blockSummary = findings
    .filter((item) => item.severity === 'block')
    .map((item) => item.code)
    .join(', ');
  const summary = blocked
    ? `${pkg.market} 包记录为已拒绝：${blockSummary}。未导入任何内容；原始字节从未执行。`
    : `${pkg.market} 包已静态检查：映射了 ${pkg.capabilities.length} 条能力声明，${findings.length} 条发现。执行需要隔离宿主，当前拒绝执行。`;

  return {
    manifest: base.manifest,
    pkg,
    report: {
      verdict,
      executable: false,
      summary,
      capabilities: base.report.capabilities,
      findings,
      ecosystem: {
        market: pkg.market,
        license: pkg.license,
        sourceDigest: pkg.sourceDigest,
        assets: pkg.assets,
        skippedFiles: pkg.skippedFiles
      }
    }
  };
}

export function parseEcosystemBundle(bundle: AgentPluginBundle): StandardPluginResult;
export function parseEcosystemBundle(bundle: RawEcosystemBundle): EcosystemParseResult;
export function parseEcosystemBundle(
  bundle: AgentPluginBundle | RawEcosystemBundle
): StandardPluginResult | EcosystemParseResult {
  return bundle.market === 'agent-plugins'
    ? parseAgentPluginPackage(bundle)
    : parseLegacyEcosystemBundle(bundle);
}
export function inspectEcosystemBundle(bundle: AgentPluginBundle): StandardInspection;
export function inspectEcosystemBundle(
  bundle: RawEcosystemBundle
): ReturnType<typeof inspectLegacyEcosystemBundle>;
export function inspectEcosystemBundle(
  bundle: AgentPluginBundle | RawEcosystemBundle
): StandardInspection | ReturnType<typeof inspectLegacyEcosystemBundle> {
  return bundle.market === 'agent-plugins'
    ? inspectAgentPluginPackage(bundle)
    : inspectLegacyEcosystemBundle(bundle);
}
