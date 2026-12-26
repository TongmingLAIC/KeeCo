import { describe, expect, it, vi } from 'vitest';
import { PublicSkillSource, inspectHubPackage } from '@keeco/skills';
import { zipFromParts } from '@keeco/office-kernel';

const encode = (value: string) => new TextEncoder().encode(value);
const entry = (name: string) =>
  encode(`---\nname: ${name}\ndescription: A task guide\n---\n\nUse the reference.\n`);
describe('public Skill sources', () => {
  it('isolates nested skills and preserves supporting files from a pinned GitHub archive', async () => {
    const commit = 'f'.repeat(40);
    const archive = zipFromParts({
      'repository/SKILL.md': entry('top'),
      'repository/reference.md': encode('guide'),
      'repository/skills/nested/SKILL.md': entry('nested'),
      'repository/skills/nested/helper.ts': encode('export const task = 1')
    });
    const read = vi.fn(async (url: URL) =>
      url.hostname === 'api.github.com' ? encode(JSON.stringify({ sha: commit })) : archive
    );
    const source = new PublicSkillSource(read);
    const result = await source.discover('https://github.com/Example/Repository');
    const [top, nested] = result.candidates;
    expect(result.version).toBe(commit);
    expect(result.candidates.map((c) => c.entry)).toEqual(['SKILL.md', 'skills/nested/SKILL.md']);
    const inspect = (pkg: ReturnType<typeof result.packageFor>) =>
      inspectHubPackage(pkg.download.bytes, pkg.filesystem);
    expect(inspect(result.packageFor('SKILL.md')).files.map((f) => f.path)).toEqual([
      'SKILL.md',
      'reference.md'
    ]);
    expect(inspect(result.packageFor(nested!.entry))).toMatchObject({
      installable: true,
      files: expect.arrayContaining([expect.objectContaining({ path: 'helper.ts', kind: 'code' })])
    });
    read.mockClear();
    const load = source.packageReader();
    await load(top!.remoteAssetId, commit);
    await load(nested!.remoteAssetId, commit);
    expect(read).toHaveBeenCalledTimes(1);
    expect(read.mock.calls[0]![0].href).toBe(
      'https://codeload.github.com/example/repository/zip/' + commit
    );
  });
  it('checks the approved bytes for a non-GitHub HTTPS source and rejects an HTML landing page', async () => {
    let bytes = entry('single');
    const read = vi.fn(async () => bytes);
    const source = new PublicSkillSource(read);
    const url = 'https://publisher.example/releases/SKILL.md';
    const { version, candidates } = await source.discover(url);
    expect(candidates).toHaveLength(1);
    bytes = entry('changed');
    await expect(
      source.packageReader()(candidates[0]!.remoteAssetId, version)
    ).rejects.toMatchObject({ code: 'hub_source_conflict' });
    bytes = encode('<html>Publisher home</html>');
    await expect(source.discover(url)).rejects.toMatchObject({ code: 'hub_invalid_request' });
    read.mockClear();
    await expect(
      source.discover('https://user:secret@publisher.example/SKILL.md')
    ).rejects.toMatchObject({ code: 'hub_invalid_request' });
    expect(read).not.toHaveBeenCalled();
  });

  it('rejects GitHub repository URLs whose repo segment resolves to a dot-segment or bare .git before fetching', async () => {
    const read = vi.fn(async () => encode('unexpected'));
    const source = new PublicSkillSource(read);
    for (const malformed of [
      'https://github.com/owner/...git',
      'https://github.com/owner/..git',
      'https://github.com/owner/.git',
      'https://github.com/owner/.git/'
    ]) {
      await expect(source.discover(malformed)).rejects.toMatchObject({
        code: 'hub_invalid_request'
      });
    }
    expect(read).not.toHaveBeenCalled();
  });

  it('rewrites only the third path segment on GitHub blob URLs even when owner or repo is named blob', async () => {
    const requested: string[] = [];
    const read = vi.fn(async (url: URL) => {
      requested.push(url.href);
      return entry('blob-owner');
    });
    const source = new PublicSkillSource(read);
    const ownerNamedBlob = await source.discover(
      'https://github.com/blob/myrepo/blob/main/SKILL.md'
    );
    expect(ownerNamedBlob.packageFor('SKILL.md').download.finalUrl).toBe(
      'https://raw.githubusercontent.com/blob/myrepo/main/SKILL.md'
    );
    const repoNamedBlob = await source.discover(
      'https://github.com/myowner/blob/blob/main/nested/SKILL.md'
    );
    expect(repoNamedBlob.packageFor('SKILL.md').download.finalUrl).toBe(
      'https://raw.githubusercontent.com/myowner/blob/main/nested/SKILL.md'
    );
    expect(requested).toEqual([
      'https://raw.githubusercontent.com/blob/myrepo/main/SKILL.md',
      'https://raw.githubusercontent.com/myowner/blob/main/nested/SKILL.md'
    ]);
  });

  it('evicts failed discovery promises in packageReader and normalizes malformed remoteAssetId errors', async () => {
    const validBytes = entry('retryable');
    let shouldFail = false;
    const read = vi.fn(async () => {
      if (shouldFail) {
        shouldFail = false;
        throw new Error('transient network failure');
      }
      return validBytes;
    });
    const source = new PublicSkillSource(read);
    const { version, candidates } = await source.discover(
      'https://publisher.example/releases/SKILL.md'
    );
    const load = source.packageReader();

    shouldFail = true;
    await expect(load(candidates[0]!.remoteAssetId, version)).rejects.toThrow(
      'transient network failure'
    );
    const recovered = await load(candidates[0]!.remoteAssetId, version);
    expect(recovered.download.version).toBe(version);

    await expect(load('not-a-valid-url')).rejects.toMatchObject({ code: 'hub_invalid_request' });
    await expect(load('https://publisher.example/SKILL.md#%E0%A4%A')).rejects.toMatchObject({
      code: 'hub_invalid_request'
    });
  });
});
