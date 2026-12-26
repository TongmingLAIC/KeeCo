import { parseZip, readPartBytes, zipFromParts } from '@keeco/zip/node';
import { nodeZipHost } from '@keeco/zip/node';
import { z } from 'zod';
import { parseCommunitySkill } from './hub-converter.js';
import {
  hubArchiveDigest,
  SkillHubError,
  HUB_COMMUNITY_PACKAGE_MAX_BYTES,
  type HubFilesystemView
} from './hub-contracts.js';
import type { HubPackageDownload } from './hub-client.js';

export const PUBLIC_SKILL_SOURCE = 'public.https';
type ReadBytes = (url: URL, limit: number) => Promise<Uint8Array>;
const commitPattern = /^[a-f0-9]{40}$/;
const githubRepo = /^\/([A-Za-z0-9-]+)\/([\w.-]+?)(?:\.git)?\/?$/;
const githubBlob = /^\/([\w.-]+)\/([\w.-]+)\/blob\/([\w.-]+\/(?:[\w.-]+\/)*SKILL\.md)$/;
const isInvalidGithubSegment = (segment: string): boolean =>
  segment === '.' || segment === '..' || segment.toLowerCase() === '.git';
const json = (bytes: Uint8Array): unknown => JSON.parse(new TextDecoder().decode(bytes));
const invalid = (message: string): never => {
  throw new SkillHubError('hub_invalid_request', message);
};

function publicUrl(input: string): URL {
  const url = URL.parse(input);
  if (
    !url ||
    url.protocol !== 'https:' ||
    url.username ||
    url.password ||
    url.port ||
    url.search ||
    url.hash ||
    url.href.length > 1024
  )
    return invalid(
      'Use a public HTTPS repository or file URL without credentials, query or fragment.'
    );
  return url;
}

export class PublicSkillSource {
  constructor(private readonly read: ReadBytes) {}

  async searchRepositories(query: string, page: number) {
    const url = new URL('https://api.github.com/search/repositories');
    url.search = new URLSearchParams({ q: query, page: String(page), per_page: '12' }).toString();
    const data = z
      .object({
        items: z.array(
          z.object({
            full_name: z.string(),
            html_url: z.string(),
            description: z.string().nullable()
          })
        )
      })
      .parse(json(await this.read(url, 1024 * 1024)));
    return data.items.map((row) => ({
      name: row.full_name,
      sourceUrl: row.html_url,
      description: row.description
    }));
  }

  /** Resolve moving repository heads once. The returned version pins every subsequent download. */
  async discover(input: string, version?: string) {
    let source = publicUrl(input);
    let download = source;
    let revision: string | undefined;
    let repoArchive = false;
    if (source.hostname === 'github.com') {
      const match = githubRepo.exec(source.pathname);
      if (match) {
        if (isInvalidGithubSegment(match[2]!)) return invalid('Invalid GitHub repository URL.');
        const repo = (match[1] + '/' + match[2]).toLowerCase();
        source = new URL('https://github.com/' + repo);
        revision =
          version ??
          z
            .object({ sha: z.string().regex(commitPattern) })
            .parse(
              json(
                await this.read(
                  new URL('https://api.github.com/repos/' + repo + '/commits/HEAD'),
                  4 * 1024 * 1024
                )
              )
            ).sha;
        if (!commitPattern.test(revision)) return invalid('Invalid GitHub commit.');
        download = new URL('https://codeload.github.com/' + repo + '/zip/' + revision);
        repoArchive = true;
      } else {
        const blobMatch = githubBlob.exec(source.pathname);
        if (blobMatch) {
          if (isInvalidGithubSegment(blobMatch[1]!) || isInvalidGithubSegment(blobMatch[2]!))
            return invalid('Invalid GitHub repository URL.');
          download = new URL(
            `/${blobMatch[1]!}/${blobMatch[2]!}/${blobMatch[3]!}`,
            'https://raw.githubusercontent.com'
          );
        }
      }
    }
    const bytes = await this.read(download, HUB_COMMUNITY_PACKAGE_MAX_BYTES);
    const pinned = revision ?? hubArchiveDigest(bytes);
    if (version && version !== pinned)
      throw new SkillHubError('hub_source_conflict', 'Source content changed. Preview it again.');
    const raw = !repoArchive && (bytes[0] !== 0x50 || bytes[1] !== 0x4b);
    if (raw) {
      if (bytes.length > 65536) return invalid('A SKILL.md entry exceeds 64 KiB.');
      try {
        parseCommunitySkill(bytes);
      } catch {
        return invalid('This URL did not return a valid SKILL.md or ZIP.');
      }
    }
    let zip;
    try {
      zip = parseZip(raw ? zipFromParts({ 'SKILL.md': bytes }) : bytes);
    } catch {
      throw new SkillHubError('hub_archive_unsafe', 'The source is not a readable Skill ZIP.');
    }
    if (
      zip.entries.length > 4096 ||
      zip.entries.reduce((sum, e) => sum + e.uncompressedSize, 0) > 64 * 1024 * 1024
    )
      throw new SkillHubError(
        'hub_package_too_large',
        'Skill source archive exceeds the inspection limit.'
      );
    const root = repoArchive ? zip.entries[0]?.name.split('/')[0] + '/' : '';
    const files = zip.entries.filter((e) => !e.name.endsWith('/'));
    const paths = new Set<string>();
    for (const file of files) {
      if (
        !file.name.startsWith(root) ||
        paths.has(file.name) ||
        file.name.includes('\\') ||
        file.name.includes(String.fromCharCode(0)) ||
        file.name.split('/').some((part) => !part || part === '.' || part === '..')
      )
        throw new SkillHubError(
          'hub_archive_unsafe',
          'Archive contains an invalid or duplicate path.'
        );
      paths.add(file.name);
    }
    const entries = files
      .filter((e) => e.name === 'SKILL.md' || e.name.endsWith('/SKILL.md'))
      .map((e) => e.name.slice(root.length));
    if (!entries.length)
      return invalid(
        'No SKILL.md was found. Choose a Skill file, ZIP archive or GitHub repository.'
      );
    if (entries.length > 128)
      return invalid('Too many skills in one source. Choose a smaller archive or a SKILL.md URL.');
    const sourceUrl = source.href;
    const candidates = entries.map((entry) => {
      const ref = new URL(sourceUrl);
      ref.hash = encodeURIComponent(entry);
      if (ref.href.length > 1536) return invalid('Skill source path is too long.');
      return { entry, sourceKey: PUBLIC_SKILL_SOURCE, remoteAssetId: ref.href, version: pinned };
    });
    return {
      sourceUrl,
      version: pinned,
      candidates,
      packageFor: (entry: string) => {
        if (!entries.includes(entry))
          return invalid('The requested skill is absent from the pinned source.');
        const prefix = root + entry.slice(0, -'SKILL.md'.length);
        const nested = entries
          .map((path) => root + path.slice(0, -'SKILL.md'.length))
          .filter((path) => path !== prefix && path.startsWith(prefix));
        const parts: Record<string, Uint8Array> = Object.create(null);

        for (const file of files.filter(
          (f) => f.name.startsWith(prefix) && !nested.some((path) => f.name.startsWith(path))
        )) {
          if (file.flagBits & 1 || ((file.externalAttr >>> 16) & 0o170000) === 0o120000)
            throw new SkillHubError(
              'hub_archive_unsafe',
              'Skill directory contains a link or encrypted file.'
            );
          if (file.uncompressedSize > 8 * 1024 * 1024)
            throw new SkillHubError('hub_package_too_large', 'Skill file exceeds the size limit.');
          try {
            parts['skill/' + file.name.slice(prefix.length)] = readPartBytes(file, nodeZipHost);
          } catch (cause) {
            throw new SkillHubError(
              'hub_archive_unsafe',
              'Skill file failed size or checksum verification.',
              { cause }
            );
          }
        }
        const archive = zipFromParts(parts);
        const filesystem: HubFilesystemView = {
          sourceKey: PUBLIC_SKILL_SOURCE,
          remoteAssetId: candidates.find((c) => c.entry === entry)!.remoteAssetId,
          version: pinned,
          entryPath: 'skill/SKILL.md',
          files: [],
          download: { kind: 'url', url: sourceUrl, digest: null, bytes: null },
          stale: false,
          fetchedAt: new Date().toISOString()
        };
        const downloaded: HubPackageDownload = {
          bytes: archive,
          digest: hubArchiveDigest(archive),
          version: pinned,
          etag: null,
          sourceKind: 'url',
          finalUrl: download.href,
          integrity: 'snapshot',
          redirectHops: 0
        };
        return { filesystem, download: downloaded };
      }
    };
  }

  /** Reuse the pinned archive only within one user's batch confirmation. */
  packageReader() {
    let previous:
      | {
          url: string;
          version: string | undefined;
          source: ReturnType<PublicSkillSource['discover']>;
        }
      | undefined;
    return async (remoteAssetId: string, version?: string) => {
      let ref: URL;
      let entry: string;
      try {
        ref = new URL(remoteAssetId);
        entry = decodeURIComponent(ref.hash.slice(1));
      } catch {
        return invalid('Noncanonical skill source.');
      }
      ref.hash = '';
      if (!previous || previous.url !== ref.href || previous.version !== version)
        previous = { url: ref.href, version, source: this.discover(ref.href, version) };
      const current = previous;
      let source: Awaited<ReturnType<PublicSkillSource['discover']>>;
      try {
        source = await current.source;
      } catch (error) {
        if (previous === current) previous = undefined;
        throw error;
      }
      const pkg = source.packageFor(entry);
      if (pkg.filesystem.remoteAssetId !== remoteAssetId)
        return invalid('Noncanonical skill source.');
      return pkg;
    };
  }
}
