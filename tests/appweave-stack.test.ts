import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { list } from 'tar';
import { expect, it } from 'vitest';

// The engine is plain JavaScript loaded at runtime; the tests name only what they call.
const { loadUpstream } = (await import(
  new URL('../packages/plugins/src/modules/appweave/engine/upstream.mjs', import.meta.url).href
)) as {
  loadUpstream(configuration: {
    upstreamRoot: string;
    upstreamSeal: string;
  }): Promise<{ root: string; commit: string; module(path: string): Promise<unknown> }>;
};
const { ensureToolchain } = (await import(
  new URL('../packages/plugins/src/modules/appweave/toolchain.mjs', import.meta.url).href
)) as {
  ensureToolchain(configuration: {
    upstreamRoot: string;
    upstreamArchive: string;
  }): Promise<{ upstreamSeal: string }>;
};

const lock = JSON.parse(
  await readFile(
    new URL('../packages/plugins/src/modules/appweave/upstream.lock.json', import.meta.url),
    'utf8'
  )
) as {
  archive: { file: string; sha256: string };
  commit: string;
  modules: { capture: string } & Record<string, string>;
};
const checksums = JSON.parse(
  await readFile(new URL('../scripts/public-archive-checksums.json', import.meta.url), 'utf8')
);
const archive = fileURLToPath(new URL(`../vendor/${lock.archive.file}`, import.meta.url));

it('is the archive the sealed lock and the public source manifest both pin', async () => {
  const digest = createHash('sha256')
    .update(await readFile(archive))
    .digest('hex');
  expect(lock.archive.file).toMatch(/^appweave\/upstream-[a-f0-9]{40}\.tar\.gz$/);
  expect(digest).toBe(lock.archive.sha256);
  expect(checksums[`vendor/${lock.archive.file}`]).toBe(digest);
});

it('holds regular files and directories of the runtime tree only', async () => {
  const types = new Set<string>();
  const paths: string[] = [];
  await list({
    file: archive,
    onReadEntry: (entry) => void (types.add(entry.type), paths.push(entry.path))
  });
  expect([...types].sort()).toEqual(['Directory', 'File']);
  for (const path of paths) expect(path.split('/')).not.toContain('..');
  const names = new Set(paths);
  // Upstream's development history and web consoles never ship with the engine.
  for (const root of ['docs', 'inputs', '.git', 'appweave-pack', 'scripts'])
    expect(names.has(root)).toBe(false);
  expect(paths.some((path) => path.startsWith('build-orchestrator/apps/web'))).toBe(false);
  expect(paths.some((path) => path.startsWith('tracer-webapp/apps/web'))).toBe(false);
  // Development tooling and the web console frameworks are not installed as packages.
  expect(
    paths.some((path) => /(^|\/)node_modules\/(typescript|vitest|esbuild|antd)\//.test(path))
  ).toBe(false);
  for (const path of [
    'LICENSE',
    'contracts/dist/index.js',
    'context-model/prompts/entity-extract.TASK.md',
    'build-orchestrator/packages/orchestrator/skill-templates/scripts/run.ts',
    lock.modules.capture
  ])
    expect(names.has(path)).toBe(true);
});

it('is admitted without any network and loads under its seal', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-weave-stack-'));
  try {
    const upstreamRoot = join(root, 'upstream');
    const { upstreamSeal } = await ensureToolchain({ upstreamRoot, upstreamArchive: archive });
    // Every sealed file is hashed again here; a missing development file would fail the import.
    const upstream = await loadUpstream({ upstreamRoot, upstreamSeal });
    expect(upstream.commit).toBe(lock.commit);
    for (const path of Object.values(lock.modules)) {
      const namespace = (await upstream.module(path)) as Record<string, unknown>;
      expect(Object.values(namespace).some((value) => typeof value === 'function')).toBe(true);
    }
    expect(await readFile(join(upstream.root, 'LICENSE'), 'utf8')).toContain('Mulan');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 120_000);
