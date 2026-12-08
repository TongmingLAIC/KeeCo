#!/usr/bin/env node
// Desktop packaged-backend bundle (startup optimization batch).
//
// Bundles the compiled personal-local entry (apps/api/dist/local-entry-boot.js)
// into one ESM file so the packaged desktop backend reads a single module
// instead of walking the whole workspace dist tree + node_modules at cold
// start. The dev flow (`npm run dev`, `apps/desktop` in workspace layout) keeps
// using apps/api/dist/local-entry.js unchanged.
//
// Externalized — must still resolve at runtime from disk:
// - node:* builtins (esbuild keeps them external with platform=node)
// - @keeco/browser-use-playwright + @keeco/browser-use: resolved by
//   backend-supervisor's createRequire(backendEntry) chain (playwright registry)
// - pyodide / @napi-rs/canvas / node-pty / pdfjs-dist: native binaries or
//   resource trees; several are also reached through runtime require.resolve
// - ajv / zod / ws: shared single instances (klein's data-dir shim and
//   agent-runtime sandbox roots resolve them by name from disk)
// - @keeco/plugins: loaded BY NAME at runtime (`import('@keeco/plugins/<provider>')`,
//   cordis loader internal.import) — inlining would break resolution or fork
//   plugin singletons
// - @keeco/cordis, @keeco/cordis-plugin-loader: the loader platform registers
//   module hooks anchored at its own file URL
// - @keeco/harness / @keeco/imports / @keeco/notifications: plugin-bundle
//   targets of scripts/build-plugin-bundles.mjs, imported from retained
//   manifests at runtime
// - @keeco/plugin-platform: loads host bundles by name at runtime
// - @keeco/agent-runtime: sandbox worker entry + dependency roots anchored at
//   its own dist paths (import.meta.url / require.resolve)
// - @keeco/storage: sqlite worker spawn + migrations/release-manifest paths
//   anchored at its own dist layout
// - @keeco/contracts: shared schema/type hub across the inline/external
//   boundary (single instance keeps zod registry and class identity coherent)
//
// node_modules is NOT pruned in this batch: every runtime-resolved name above
// keeps its production closure, and packaging size is not part of the
// acceptance criteria. Pruning is a follow-up after per-name resolution audits.
import { build } from 'esbuild';
import { access, copyFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const repo = fileURLToPath(new URL('../', import.meta.url));
const entry = join(repo, 'apps/api/dist/local-entry-boot.js');
// Same directory as the tsc entry: every moduleDir-anchored asset path in the
// API (documentation, static client candidates, trusted code roots) keeps its
// exact current meaning. A sibling directory would shift import.meta.url
// anchors one level and silently break each of them.
const outfile = join(repo, 'apps/api/dist/local-entry-bundle.js');

await access(entry);

const externals = [
  // Native binaries / resource trees / runtime-resolved npm packages.
  'pyodide',
  'pyodide/*',
  '@napi-rs/canvas',
  '@napi-rs/canvas/*',
  'node-pty',
  'node-pty/*',
  'pdfjs-dist',
  'pdfjs-dist/*',
  'ajv',
  'ajv/*',
  'ajv-formats',
  'zod',
  'zod/*',
  'ws',
  // UMD/indirect-require packages esbuild cannot statically inline (their
  // require() calls are routed through a factory indirection); external
  // keeps their own require working from disk.
  'jsonc-parser',
  'image-size',
  'smol-toml',
  // Workspace packages with runtime name resolution or dist-anchored assets.
  '@keeco/plugins',
  '@keeco/plugins/*',
  '@keeco/browser-use',
  '@keeco/browser-use/*',
  '@keeco/browser-use-playwright',
  '@keeco/browser-use-mcp',
  '@keeco/cordis',
  '@keeco/cordis/*',
  '@keeco/cordis-plugin-loader',
  '@keeco/cordis-plugin-loader/*',
  '@keeco/harness',
  '@keeco/harness/*',
  '@keeco/imports',
  '@keeco/imports/*',
  '@keeco/notifications',
  '@keeco/notifications/*',
  '@keeco/plugin-platform',
  '@keeco/plugin-platform/*',
  '@keeco/agent-runtime',
  '@keeco/agent-runtime/*',
  '@keeco/storage',
  '@keeco/storage/*',
  '@keeco/contracts',
  '@keeco/contracts/*',
  // Workspace packages whose code reads sibling assets or spawns sibling
  // workers anchored at their own dist files (SKILL.md guidance packs, skill
  // bridges, self-source reads); inlining would re-anchor import.meta.url to
  // the bundle and break those paths.
  '@keeco/automation',
  '@keeco/automation/*',
  '@keeco/authoring-guidance',
  '@keeco/agent-creator',
  '@keeco/agent-optimizer',
  '@keeco/skill-creator',
  '@keeco/skill-optimizer',
  '@keeco/evaluation',
  '@keeco/evaluation/*',
  '@keeco/bench-skillsbench'
];

const result = await build({
  entryPoints: [entry],
  outfile,
  bundle: true,
  splitting: false,
  format: 'esm',
  platform: 'node',
  target: 'node24',
  // Keep readable for backend log diagnosis; maps stay external and are
  // stripped from packaged artifacts by the staging filter.
  minify: false,
  sourcemap: 'external',
  sourcesContent: false,
  keepNames: true,
  external: externals,
  legalComments: 'none',
  logLevel: 'info',
  banner: {
    // The shim keeps CJS dependencies that require() externals or builtins
    // (e.g. yaml → process) working in ESM output: esbuild's own __require
    // helper prefers a defined `require` before throwing.
    js: `// Generated by scripts/build-api-bundle.mjs — do not edit; rebuild instead.
import { createRequire as __createRequireShim } from 'node:module';
const require = __createRequireShim(import.meta.url);
`
  }
});

if (result.errors.length > 0) process.exitCode = 1;

// The execution-plane sandbox spawns its worker through
// new URL('./project-shell-worker.js', import.meta.url). The bundle anchors
// that URL at apps/api/dist, so the worker file must exist beside it. The
// tsc entry keeps resolving the original copy in the package dist.
await copyFile(
  join(repo, 'packages/execution-plane/dist/project-shell-worker.js'),
  join(repo, 'apps/api/dist/project-shell-worker.js')
);
