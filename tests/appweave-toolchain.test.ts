import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { create } from 'tar';
import { expect, it } from 'vitest';

// The engine is plain JavaScript loaded at runtime; the tests name only what they call.
const { ensureToolchain, sealUpstream, unpackArchive } = (await import(
  new URL('../packages/plugins/src/modules/appweave/toolchain.mjs', import.meta.url).href
)) as {
  sealUpstream(root: string, commit: string): Promise<string>;
  unpackArchive(
    archive: string,
    lock: { commit: string; archive?: { sha256: string } },
    staging: string
  ): Promise<string>;
  ensureToolchain(
    configuration: Record<string, unknown> & { upstreamRoot: string }
  ): Promise<Record<string, unknown> & { upstreamSeal: string }>;
};

const lock = JSON.parse(
  await readFile(
    new URL('../packages/plugins/src/modules/appweave/upstream.lock.json', import.meta.url),
    'utf8'
  )
);
const sha256 = (bytes: Uint8Array | string) => createHash('sha256').update(bytes).digest('hex');
const missing = async (path: string) => readdir(path).catch(() => null);

/** A miniature stand-in for the shipped archive: the same layout, sealed with the pinned commit. */
async function archive(root: string, afterSeal?: (tree: string) => Promise<void>) {
  const tree = join(root, 'tree');
  await mkdir(join(tree, 'contracts', 'dist'), { recursive: true });
  await writeFile(join(tree, 'contracts', 'dist', 'index.js'), 'export {};\n');
  await writeFile(join(tree, 'LICENSE'), 'Isolated fixture.');
  const upstreamSeal = await sealUpstream(tree, lock.commit);
  await writeFile(join(tree, 'keeco-installation.json'), JSON.stringify({ upstreamSeal }));
  await afterSeal?.(tree);
  const file = join(root, 'upstream.tar.gz');
  await create({ cwd: tree, gzip: true, file }, (await readdir(tree)).sort());
  return { file, sha256: sha256(await readFile(file)), upstreamSeal };
}

it('unpacks regular files of the pinned archive and returns the seal of its receipt', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-weave-toolchain-'));
  try {
    const pinned = await archive(root);
    const staging = join(root, 'upstream.preparing');
    expect(
      await unpackArchive(
        pinned.file,
        { commit: lock.commit, archive: { sha256: pinned.sha256 } },
        staging
      )
    ).toBe(pinned.upstreamSeal);
    expect(await readFile(join(staging, 'contracts', 'dist', 'index.js'), 'utf8')).toBe(
      'export {};\n'
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it('refuses an archive that differs from the sealed lock, is unpinned, or was sealed for another commit', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-weave-toolchain-'));
  try {
    const pinned = await archive(root);
    const trusted = { commit: lock.commit, archive: { sha256: pinned.sha256 } };
    const staging = join(root, 'upstream.preparing');
    await expect(unpackArchive(pinned.file, trusted, staging)).resolves.toBe(pinned.upstreamSeal);
    await expect(unpackArchive(pinned.file, { commit: lock.commit }, staging)).rejects.toThrow(
      'appweave_archive_unpinned'
    );
    await expect(
      unpackArchive(pinned.file, { ...trusted, commit: '0'.repeat(40) }, staging)
    ).rejects.toThrow('appweave_archive_untrusted');
    const tampered = join(root, 'tampered.tar.gz');
    await writeFile(tampered, Buffer.concat([await readFile(pinned.file), Buffer.from(' ')]));
    await expect(unpackArchive(tampered, trusted, staging)).rejects.toThrow(
      'appweave_archive_changed'
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it('refuses archive entries that are not plain files or directories', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-weave-toolchain-'));
  try {
    // The link is added after sealing, as no sealed tree contains one.
    const planted = await archive(root, (tree) => symlink('LICENSE', join(tree, 'escape')));
    await expect(
      unpackArchive(
        planted.file,
        { commit: lock.commit, archive: { sha256: planted.sha256 } },
        join(root, 'upstream.preparing')
      )
    ).rejects.toThrow('appweave_archive_entry_invalid');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it('reuses an admitted tree through its receipt and never admits a changed archive', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-weave-toolchain-'));
  try {
    const admitted = { upstreamRoot: join(root, 'toolchain', 'upstream') };
    const receipt = join(admitted.upstreamRoot, 'keeco-installation.json');
    await mkdir(admitted.upstreamRoot, { recursive: true });
    await writeFile(receipt, JSON.stringify({ upstreamSeal: 'a'.repeat(64) }));
    // The receipt path reads no archive and acquires nothing.
    expect(await ensureToolchain(admitted)).toEqual({
      ...admitted,
      upstreamSeal: 'a'.repeat(64)
    });
    const forged = await archive(root);
    // The lock inside the sealed Bundle, not the archive beside it, decides what is trusted.
    await expect(
      ensureToolchain({
        ...admitted,
        upstreamRoot: join(root, 'other'),
        upstreamArchive: forged.file
      })
    ).rejects.toThrow('appweave_archive_changed');
    expect(await missing(join(root, 'other'))).toBeNull();
    expect(await missing(join(root, 'other.preparing'))).toBeNull();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
