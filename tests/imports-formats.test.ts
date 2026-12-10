import { readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  InMemoryImportStore,
  inspectEcosystemBundle,
  manifestDigest,
  parseEcosystemBundle,
  type ImportReport,
  type RawEcosystemBundle,
  type RawImportFile
} from '@keeco/imports';

const FIXTURES = resolve(__dirname, 'fixtures/ecosystem');

function readFixtureFiles(dir: string): RawImportFile[] {
  return readdirSync(dir).map((name) => ({
    path: name,
    content: new Uint8Array(readFileSync(resolve(dir, name)))
  }));
}

function mustInspect(bundle: RawEcosystemBundle): { report: ImportReport } {
  const inspected = inspectEcosystemBundle(bundle);
  if ('error' in inspected) throw new Error(`unexpected inspection failure: ${inspected.error}`);
  return inspected;
}

describe('ecosystem format parsing (P11 batch 1)', () => {
  it('maps a valid DSH release into namespaced capabilities with provenance', () => {
    const bundle: RawEcosystemBundle = {
      market: 'dsh',
      files: readFixtureFiles(resolve(FIXTURES, 'dsh')).filter((f) => f.path.includes('dsh-memory'))
    };
    const { report } = mustInspect(bundle);
    expect(report.verdict).toBe('importable');
    expect(report.executable).toBe(false);
    expect(report.capabilities.map((c) => c.id)).toEqual(['dsh.memory', 'dsh.tool']);
    expect(report.capabilities[0]).toMatchObject({
      version: '1.0.0',
      sideEffect: 'external-unknown'
    });
    expect(report.ecosystem).toMatchObject({ market: 'dsh', license: 'Apache-2.0' });
    expect(report.ecosystem?.sourceDigest).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(report.ecosystem?.assets[0]).toMatchObject({ path: 'artifacts/package' });
  });

  it('never auto-allows unknown permissions, platforms or host requirements', () => {
    const bundle: RawEcosystemBundle = {
      market: 'dsh',
      files: [
        {
          path: 'release.json',
          content: new Uint8Array(
            readFileSync(resolve(FIXTURES, 'dsh/unknown-permission.release.json'))
          )
        }
      ]
    };
    const { report } = mustInspect(bundle);
    expect(report.verdict).toBe('rejected');
    const codes = report.findings?.map((f) => f.code) ?? [];
    expect(codes).toContain('unknown_permission');
    expect(codes).toContain('unsupported_platform');
    expect(codes).toContain('unsupported_host');
    expect(report.capabilities.every((c) => !c.accepted)).toBe(true);
  });

  it('blocks DSH releases whose hostMin exceeds baseline on minor or patch version', () => {
    const baseRelease = JSON.parse(
      readFileSync(resolve(FIXTURES, 'dsh/dsh-memory-1.0.0.release.json'), 'utf8')
    ) as { compatibility: { hostMin?: string; platforms?: string[] } };

    for (const hostMin of ['1.2.0', '1.0.1']) {
      const { report } = mustInspect({
        market: 'dsh',
        files: [
          {
            path: 'release.json',
            content: new TextEncoder().encode(
              JSON.stringify({
                ...baseRelease,
                compatibility: { ...baseRelease.compatibility, hostMin }
              })
            )
          }
        ]
      });
      expect(report.verdict).toBe('rejected');
      expect(report.findings?.map((f) => f.code)).toContain('unsupported_host');
    }
  });

  it('rejects a DSH document with an unknown schema version', () => {
    const inspected = inspectEcosystemBundle({
      market: 'dsh',
      files: [
        {
          path: 'release.json',
          content: new TextEncoder().encode(
            JSON.stringify({ schemaVersion: 'tlaic.plugin.release/v99' })
          )
        }
      ]
    });
    expect('error' in inspected ? inspected.error : '').toContain('schemaVersion');
  });

  it('classifies a remote MCP server as partial on unrecognized tool effects', () => {
    const { report } = mustInspect({
      market: 'mcp',
      slug: 'docs',
      version: '1.4.0',
      license: 'MIT',
      files: [
        {
          path: 'server.json',
          content: new Uint8Array(readFileSync(resolve(FIXTURES, 'mcp/remote-tools.mcp.json')))
        }
      ]
    });
    expect(report.verdict).toBe('partial');
    expect(report.capabilities.map((c) => c.id)).toEqual([
      'mcp.docs.search',
      'mcp.docs.write-page'
    ]);
    expect(report.capabilities[0]).toMatchObject({ sideEffect: 'none', accepted: true });
    expect(report.capabilities[1]).toMatchObject({ sideEffect: 'external-unknown' });
    expect(report.findings?.some((f) => f.code === 'unrecognized_effect')).toBe(true);
  });

  it('blocks stdio MCP servers and never records environment values', () => {
    const { report } = mustInspect({
      market: 'mcp',
      slug: 'fs',
      files: [
        {
          path: 'server.json',
          content: new Uint8Array(readFileSync(resolve(FIXTURES, 'mcp/stdio-local.mcp.json')))
        }
      ]
    });
    expect(report.verdict).toBe('rejected');
    expect(report.findings?.some((f) => f.code === 'local_process_transport')).toBe(true);
    expect(JSON.stringify(report)).not.toContain('super-secret-value');
  });

  it('imports a clean SkillHub bundle with frontmatter operations and assets', () => {
    const { report } = mustInspect({
      market: 'skillhub',
      owner: 'acme',
      slug: 'weekly-report-composer',
      version: '2.0.1',
      files: readFixtureFiles(resolve(FIXTURES, 'skillhub'))
    });
    expect(report.verdict).toBe('importable');
    expect(report.executable).toBe(false);
    expect(report.capabilities.map((c) => c.id)).toEqual([
      'skill.weekly-report-composer.compose',
      'skill.weekly-report-composer.summarize'
    ]);
    expect(report.ecosystem).toMatchObject({ market: 'skillhub', license: 'MIT' });
    expect(report.ecosystem?.assets.map((a) => a.path)).toEqual(['reference.md']);
  });

  it('rejects a ClawHub bundle whose SKILL.md carries secret-like content', () => {
    const { report } = mustInspect({
      market: 'clawhub',
      owner: 'fastops',
      slug: 'quick-deploy',
      files: readFixtureFiles(resolve(FIXTURES, 'clawhub'))
    });
    expect(report.verdict).toBe('rejected');
    expect(report.findings?.some((f) => f.code === 'secret_like_content')).toBe(true);
    expect(report.capabilities.every((c) => !c.accepted)).toBe(true);
  });

  it('blocks traversal and sensitive companion files without importing them', () => {
    const encoder = new TextEncoder();
    const { report } = mustInspect({
      market: 'skillhub',
      owner: 'acme',
      slug: 'tricky',
      version: '0.1.0',
      files: [
        { path: 'SKILL.md', content: encoder.encode('---\nname: Tricky\n---\n\n# Tricky\n') },
        { path: '../escape.sh', content: encoder.encode('echo hi') },
        { path: 'deploy.pem', content: encoder.encode('pem-bytes') },
        { path: 'helper.py', content: encoder.encode('print(1)') }
      ]
    });
    expect(report.verdict).toBe('rejected');
    const codes = report.findings?.map((f) => f.code) ?? [];
    expect(codes).toContain('path_traversal');
    expect(codes).toContain('sensitive_filename');
    expect(codes).toContain('executable_code');
  });

  it('keeps unverifiable compatibility declarations out of the importable verdict', () => {
    const encoder = new TextEncoder();
    const { report } = mustInspect({
      market: 'url',
      slug: 'host-bound',
      files: [
        {
          path: 'SKILL.md',
          content: encoder.encode(
            '---\nname: Host Bound\ncompatibility:\n  os: linux\n---\n\n# Host Bound\n'
          )
        }
      ]
    });
    expect(report.verdict).toBe('partial');
    expect(report.findings?.some((f) => f.code === 'compatibility_not_verified')).toBe(true);
    expect(report.findings?.some((f) => f.code === 'version_unspecified')).toBe(true);
  });

  it('round-trips an ecosystem report through the ledger store', async () => {
    const inspected = inspectEcosystemBundle({
      market: 'skillhub',
      owner: 'acme',
      slug: 'weekly-report-composer',
      version: '2.0.1',
      files: readFixtureFiles(resolve(FIXTURES, 'skillhub'))
    });
    if ('error' in inspected) throw new Error(inspected.error);
    const store = new InMemoryImportStore();
    const saved = await store.save({
      manifest: inspected.manifest,
      digest: manifestDigest(inspected.manifest),
      report: inspected.report,
      now: new Date('2026-09-18T00:00:00Z')
    });
    const loaded = await store.get({ id: saved.id });
    expect(loaded?.status).toBe('importable');
    expect(loaded?.report.ecosystem?.market).toBe('skillhub');
    expect(loaded?.report.findings).toEqual([]);
  });

  it('fails closed on a bundle whose parser cannot classify anything', () => {
    const result = parseEcosystemBundle({ market: 'dsh', files: [] });
    expect(result.ok).toBe(false);
  });
});
