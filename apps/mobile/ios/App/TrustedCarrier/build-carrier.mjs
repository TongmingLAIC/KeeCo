#!/usr/bin/env node
/**
 * Bundles the trusted-ABI host carrier together with the shared trusted
 * bundle into the closed artifact KeeTrustedAbiEngine evaluates in
 * JavaScriptCore:
 *
 *   node apps/mobile/ios/App/TrustedCarrier/build-carrier.mjs
 *   → apps/mobile/ios/App/Generated/keeco-trusted-carrier.js   (IIFE)
 *
 * Writes only inside App/Generated (git-ignored). The Xcode App target
 * references the generated file as a bundle resource, so building without
 * this step fails on the missing input instead of shipping no trusted
 * artifact.
 */
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { trustedAliases } from '../../../scripts/trusted-aliases.mjs';
import { buildTrustedBundle } from '../../../scripts/trusted-build-policy.mjs';

const scriptDir = dirname(fileURLToPath(import.meta.url));
const appDir = dirname(scriptDir);
const repoRoot = resolve(appDir, '..', '..', '..', '..');
const outDir = resolve(appDir, 'Generated');
const outFile = resolve(outDir, 'keeco-trusted-carrier.js');

const { output, sourceMap, moduleCount } = await buildTrustedBundle({
  label: 'trusted carrier',
  entryPoint: resolve(scriptDir, 'keeco-trusted-carrier.ts'),
  alias: {
    ...trustedAliases(repoRoot),
    '@keeco/contracts/mobile-native-bridge': resolve(
      repoRoot,
      'packages/contracts/src/mobile-native-bridge.ts'
    )
  },
  requiredGlobals: ['keecoTrusted', 'keecoCarrier']
});

await mkdir(outDir, { recursive: true });
await writeFile(outFile, output, 'utf8');
await writeFile(`${outFile}.map`, sourceMap, 'utf8');
console.log(`trusted carrier written: ${outFile}`);
console.log(
  `graph verified: ${moduleCount} modules, no Node builtins, no pg, no Node loaders, uuid pinned (browser RNG)`
);
