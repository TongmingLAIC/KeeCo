import { createHash } from 'node:crypto';
import { newEntityId } from '@keeco/ids';
import type { Pool, QueryResultRow } from 'pg';
import { z } from 'zod';
import type { SideEffect } from '@keeco/contracts';
import { sideEffectSchema } from '@keeco/contracts';
import type { ImportFinding, ParsedAsset } from './local-preview/formats/types.js';

/**
 * Minimal ecosystem import pipeline (S1): STATIC INSPECTION ONLY.
 *
 * A manifest describes an ecosystem artifact (DSH / Skill / MCP server) from the
 * old-system inventory. Inspection classifies compatibility and records the
 * verdict in the ledger; it never loads, parses with plugin code, or executes
 * anything. Untrusted artifacts have no path into the Gateway process — the
 * 'executable' verdict stays unreachable until the isolated host exists.
 */

import { importSources, type ImportSource } from './local-preview/formats/types.js';
export { importSources, type ImportSource };

const capabilityIdPattern = /^[a-z][a-z0-9-]{0,7}(?:\.[a-z0-9][a-z0-9-]{0,39})+$/;
const versionPattern = /^\d+\.\d+\.\d+(?:[-+][A-Za-z0-9.-]+)?$/;

export const importManifestSchema = z.strictObject({
  source: z.enum(importSources),
  name: z.string().min(1).max(200),
  version: z.string().regex(versionPattern, 'version must be semver-like'),
  entry: z.string().min(1).max(500).optional(),
  declaresCapabilities: z
    .array(
      z.strictObject({
        id: z.string().min(1).max(120),
        version: z.string().min(1).max(40),
        sideEffect: sideEffectSchema
      })
    )
    .max(64)
    .default([])
});
export type ImportManifest = z.infer<typeof importManifestSchema>;

export type ImportVerdict = 'importable' | 'partial' | 'rejected';

export interface ImportReportCapability {
  id: string;
  version: string;
  sideEffect: SideEffect | null;
  accepted: boolean;
  reason?: string;
}

export interface ImportReport {
  /** Static standard provenance, distinct from the ledger identity/version. */
  standard?: Record<string, unknown>;
  verdict: ImportVerdict;
  /** Always false in S1: nothing imported is executable without the isolated host. */
  executable: false;
  summary: string;
  capabilities: ImportReportCapability[];
  /** Static-gate findings for ecosystem imports (P11); absent for raw manifests. */
  findings?: ImportFinding[];
  /** Ecosystem provenance when the record came from a raw market bundle. */
  ecosystem?: {
    market: string;
    license: string | null;
    sourceDigest: string;
    assets: ParsedAsset[];
    skippedFiles: string[];
  };
}

export interface ImportRecord {
  id: string;
  source: ImportSource;
  name: string;
  version: string;
  manifestDigest: string;
  status: ImportVerdict;
  report: ImportReport;
  createdAt: Date;
  updatedAt: Date;
}

export function manifestDigest(manifest: ImportManifest): string {
  return createHash('sha256').update(JSON.stringify(manifest)).digest('hex');
}

/** Pure static compatibility inspection — the only trust boundary S1 has. */
export function inspectImport(
  input: unknown
): { manifest: ImportManifest; report: ImportReport } | { error: string } {
  const parsed = importManifestSchema.safeParse(input);
  if (!parsed.success) {
    return {
      error: parsed.error.issues
        .map((issue) => `${issue.path.join('.') || 'root'}: ${issue.message}`)
        .join('; ')
    };
  }
  const manifest = parsed.data;
  if (manifest.entry && (manifest.entry.includes('..') || manifest.entry.startsWith('/'))) {
    return { error: 'entry must be a relative path without parent traversal' };
  }
  const capabilities: ImportReportCapability[] = [];
  let dropped = 0;
  const seen = new Set<string>();
  for (const declared of manifest.declaresCapabilities) {
    if (!capabilityIdPattern.test(declared.id)) {
      dropped += 1;
      capabilities.push({
        id: declared.id,
        version: declared.version,
        sideEffect: null,
        accepted: false,
        reason: 'capability id must be namespaced (e.g. dsh.memory.search)'
      });
      continue;
    }
    if (seen.has(declared.id)) {
      dropped += 1;
      capabilities.push({
        id: declared.id,
        version: declared.version,
        sideEffect: declared.sideEffect,
        accepted: false,
        reason: 'duplicate capability id'
      });
      continue;
    }
    seen.add(declared.id);
    capabilities.push({
      id: declared.id,
      version: declared.version,
      sideEffect: declared.sideEffect,
      accepted: true
    });
  }
  if (dropped === 0) {
    return {
      manifest,
      report: {
        verdict: 'importable',
        executable: false,
        summary: `Manifest recorded; ${capabilities.length} capability declaration(s) indexed. Execution requires the isolated host and is refused in S1.`,
        capabilities
      }
    };
  }
  if (capabilities.some((capability) => capability.accepted)) {
    return {
      manifest,
      report: {
        verdict: 'partial',
        executable: false,
        summary: `Manifest recorded with ${dropped} capability declaration(s) dropped as incompatible.`,
        capabilities
      }
    };
  }
  return {
    manifest,
    report: {
      verdict: 'rejected',
      executable: false,
      summary: `Every capability declaration was rejected as incompatible; nothing was indexed.`,
      capabilities
    }
  };
}

export interface ImportStore {
  /** Upserts by (source, name, version): re-inspection updates the verdict. */
  save(input: {
    id?: string;
    manifest: ImportManifest;
    digest: string;
    report: ImportReport;
    now: Date;
  }): Promise<ImportRecord>;
  list(options: { limit: number; source?: ImportSource }): Promise<ImportRecord[]>;
  get(idOrKey: {
    id?: string;
    source?: string;
    name?: string;
    version?: string;
  }): Promise<ImportRecord | null>;
}

export class InMemoryImportStore implements ImportStore {
  private records = new Map<string, ImportRecord>();

  async save(input: {
    id?: string;
    manifest: ImportManifest;
    digest: string;
    report: ImportReport;
    now: Date;
  }): Promise<ImportRecord> {
    const id = input.id ?? newEntityId();
    for (const existing of this.records.values()) {
      if (
        existing.source === input.manifest.source &&
        existing.name === input.manifest.name &&
        existing.version === input.manifest.version
      ) {
        existing.manifestDigest = input.digest;
        existing.status = input.report.verdict;
        existing.report = structuredClone(input.report);
        existing.updatedAt = input.now;
        return structuredClone(existing);
      }
    }
    const record: ImportRecord = {
      id,
      source: input.manifest.source,
      name: input.manifest.name,
      version: input.manifest.version,
      manifestDigest: input.digest,
      status: input.report.verdict,
      report: structuredClone(input.report),
      createdAt: input.now,
      updatedAt: input.now
    };
    this.records.set(record.id, record);
    return structuredClone(record);
  }

  async list(options: { limit: number; source?: ImportSource }): Promise<ImportRecord[]> {
    return [...this.records.values()]
      .filter((record) => !options.source || record.source === options.source)
      .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime() || a.id.localeCompare(b.id))
      .slice(0, options.limit)
      .map((record) => structuredClone(record));
  }

  async get(key: {
    id?: string;
    source?: string;
    name?: string;
    version?: string;
  }): Promise<ImportRecord | null> {
    for (const record of this.records.values()) {
      if (key.id && record.id === key.id) return structuredClone(record);
      if (
        key.source &&
        key.name &&
        key.version &&
        record.source === key.source &&
        record.name === key.name &&
        record.version === key.version
      )
        return structuredClone(record);
    }
    return null;
  }
}

interface ImportRow extends QueryResultRow {
  id: string;
  source: ImportSource;
  name: string;
  version: string;
  manifest_digest: string;
  status: ImportVerdict;
  report: ImportReport;
  created_at: Date;
  updated_at: Date;
}

const toRecord = (row: ImportRow): ImportRecord => ({
  id: row.id,
  source: row.source,
  name: row.name,
  version: row.version,
  manifestDigest: row.manifest_digest,
  status: row.status,
  report: row.report,
  createdAt: row.created_at,
  updatedAt: row.updated_at
});

export class PgImportStore implements ImportStore {
  constructor(private readonly pool: Pool) {}

  async save(input: {
    id?: string;
    manifest: ImportManifest;
    digest: string;
    report: ImportReport;
    now: Date;
  }): Promise<ImportRecord> {
    const id = input.id ?? newEntityId();
    const result = await this.pool.query<ImportRow>(
      `INSERT INTO agent_import_records (id, source, name, version, manifest_digest, status, report, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, $8)
       ON CONFLICT (source, name, version) DO UPDATE
         SET manifest_digest = EXCLUDED.manifest_digest, status = EXCLUDED.status,
             report = EXCLUDED.report, updated_at = EXCLUDED.updated_at
       RETURNING *`,
      [
        id,
        input.manifest.source,
        input.manifest.name,
        input.manifest.version,
        input.digest,
        input.report.verdict,
        JSON.stringify(input.report),
        input.now
      ]
    );
    return toRecord(result.rows[0]!);
  }

  async list(options: { limit: number; source?: ImportSource }): Promise<ImportRecord[]> {
    const values: unknown[] = [options.limit];
    let clause = '';
    if (options.source) {
      values.push(options.source);
      clause = 'WHERE source = $2';
    }
    const result = await this.pool.query<ImportRow>(
      `SELECT * FROM agent_import_records ${clause} ORDER BY created_at, id LIMIT $1`,
      values
    );
    return result.rows.map(toRecord);
  }

  async get(key: {
    id?: string;
    source?: string;
    name?: string;
    version?: string;
  }): Promise<ImportRecord | null> {
    if (key.id) {
      const result = await this.pool.query<ImportRow>(
        'SELECT * FROM agent_import_records WHERE id = $1',
        [key.id]
      );
      return result.rows[0] ? toRecord(result.rows[0]) : null;
    }
    if (key.source && key.name && key.version) {
      const result = await this.pool.query<ImportRow>(
        'SELECT * FROM agent_import_records WHERE source = $1 AND name = $2 AND version = $3',
        [key.source, key.name, key.version]
      );
      return result.rows[0] ? toRecord(result.rows[0]) : null;
    }
    return null;
  }
}

// P11 batch 1: raw ecosystem format parsing (DSH release / SKILL.md bundle /
// MCP server descriptor) and the fail-closed adaptation bridge.
export * from './local-preview/formats/types.js';
export {
  parseDshRelease,
  DSH_HOST_BASELINE,
  DSH_KNOWN_PERMISSIONS,
  SUPPORTED_PLATFORMS
} from './formats/dsh.js';
export { parseMcpServer } from './formats/mcp.js';
export { parseSkillBundle, SKILL_ENTRY_PATH } from './formats/skill.js';
export { parseEcosystemBundle, inspectEcosystemBundle } from './adapt.js';
export { toPluginPackageRegistration } from './handoff.js';
export type { EcosystemPackageRegistration } from './handoff.js';

export * from './local-preview/standard/types.js';
export {
  parseAgentSkill,
  readSkillLocalization,
  skillInvocationMetadata,
  STANDARD_SKILL_NAME_PATTERN
} from './local-preview/standard/skill.js';
export { parseAgentPluginMcp } from './local-preview/standard/mcp.js';
export { parseStandaloneSkillPackage } from './local-preview/standard/standalone.js';
export { parseAgentPluginPackage } from './local-preview/standard/package.js';
export { readAgentPluginDirectory } from './standard/reader.js';
export { exportAgentPluginPackage } from './standard/export.js';
export { inspectAgentPluginPackage, inspectParsedAgentPlugin } from './standard/adapt.js';
export type { StandardInspection, StandardPackageHandoff } from './standard/adapt.js';

export { toStandardPackageSupply } from './local-preview/standard/supply.js';
export * from './dsh/market.js';
export { toBundlePackageSupply } from './local-preview/bundle.js';
export {
  assembleManifestPackage,
  bindManifestDependencies,
  matchManifestDependency
} from './local-preview/manifest-assembly.js';
export {
  importManifestPackage,
  manifestToAgentPlugin,
  agentPluginToManifest
} from './local-preview/manifest-target.js';
