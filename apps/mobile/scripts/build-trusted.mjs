#!/usr/bin/env node
/**
 * Builds the closed trusted bundle (ABI in apps/mobile/TRUSTED-ABI.md) and
 * verifies its module graph in the same step:
 *
 *   node apps/mobile/scripts/build-trusted.mjs
 *   → apps/mobile/dist-trusted/trusted-identity.js   (IIFE)
 *
 * The entry assigns `globalThis.keecoTrusted` itself. dist-trusted is not a
 * webDir and must never be copied into the UI build.
 */
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { trustedAliases } from './trusted-aliases.mjs';
import { buildTrustedBundle } from './trusted-build-policy.mjs';

const mobileRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const repoRoot = dirname(dirname(mobileRoot));
const outDir = resolve(mobileRoot, 'dist-trusted');
const outFile = resolve(outDir, 'trusted-identity.js');

const { output, sourceMap, moduleCount } = await buildTrustedBundle({
  label: 'trusted bundle',
  entryPoint: resolve(mobileRoot, 'host/trusted-entries.ts'),
  alias: trustedAliases(repoRoot)
});

await mkdir(outDir, { recursive: true });
await writeFile(outFile, output, 'utf8');
await writeFile(`${outFile}.map`, sourceMap, 'utf8');
console.log(`trusted bundle written: ${outFile}`);
console.log(
  `graph verified: ${moduleCount} modules, no Node builtins, no pg, no dynamic module loader, shared Harness core, uuid pinned (browser RNG)`
);
