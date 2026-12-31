import type { toStandardPackageSupply } from '../local-preview/standard/supply.js';
import type { ImportManifest, ImportReport } from '../index.js';
import { parseAgentPluginPackage } from '../local-preview/standard/package.js';
import type {
  AgentPluginBundle,
  StandardPluginPackage,
  StandardPluginResult
} from '../local-preview/standard/types.js';

export type StandardInspection =
  | { manifest: ImportManifest; report: ImportReport; pkg: StandardPluginPackage }
  | { error: string; findings: { code: string; severity: 'block'; message: string }[] };

export function inspectAgentPluginPackage(bundle: AgentPluginBundle): StandardInspection {
  return inspectParsedAgentPlugin(parseAgentPluginPackage(bundle));
}
/** Accept the reader result to retain actual filesystem provenance. */
export function inspectParsedAgentPlugin(parsed: StandardPluginResult): StandardInspection {
  if (!parsed.ok)
    return {
      error: parsed.error,
      findings: parsed.diagnostics.map((item) => ({
        code: item.code,
        severity: 'block',
        message: item.message
      }))
    };
  const { pkg } = parsed;
  // Ledger deduplication identity ONLY. This is never an upstream/plugin version.
  const ledgerVersion = `0.0.0+sha256.${pkg.sourceDigest.slice('sha256:'.length)}`;
  return {
    pkg,
    manifest: {
      source: 'agent-plugins',
      name: pkg.name,
      version: ledgerVersion,
      declaresCapabilities: []
    },
    report: {
      verdict: 'partial',
      executable: false,
      summary: 'Agent Plugins 包已静态检查；持久化需要标准安装服务；执行需要经授权的外部所有者。',
      capabilities: [],
      findings: pkg.diagnostics.map((item) => ({
        code: item.code,
        severity: 'warn',
        message: item.message
      })),
      standard: {
        format: 'agent-plugins',
        specVersion: pkg.specVersion,
        originalManifest: pkg.originalManifest,
        originalVersion: pkg.originalVersion,
        ledgerIdentityVersion: ledgerVersion,
        sourceDigest: pkg.sourceDigest,
        components: [
          ...pkg.skills.map((skill) => ({
            kind: skill.kind,
            name: skill.name,
            path: skill.path,
            digest: skill.digest
          })),
          ...pkg.servers.map((server) => ({
            kind: server.kind,
            name: server.name,
            config: server.config
          }))
        ],
        diagnostics: pkg.diagnostics,
        admission: pkg.admission,
        provenance: pkg.provenance,
        containment: pkg.containment,
        trust: 'untrusted'
      }
    }
  };
}
export interface StandardPackageHandoff {
  kind: 'agent-plugins';
  tenantId: string;
  trust: 'untrusted';
  executable: false;
  /** Legacy registerPackage is intentionally incompatible; use standardSupply with StandardPluginService. */
  registration: null;
  standardSupply: ReturnType<typeof toStandardPackageSupply>;
  package: Omit<StandardPluginPackage, 'files'> & {
    assets: { path: string; digest: string; sizeBytes: number }[];
  };
}
