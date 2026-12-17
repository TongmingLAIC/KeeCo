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

// quickjs-kt checks the native eval result against Zone's public Promise.
// Keep both constructors recognizable within this same evaluation.
const promiseInterop = `
;(() => {
  const native = globalThis.__zone_symbol__Promise;
  const tracked = globalThis.Promise;
  if (native && tracked !== native) {
    const test = Function.prototype[Symbol.hasInstance];
    Object.defineProperty(tracked, Symbol.hasInstance, {
      value(value) { return test.call(tracked, value) || test.call(native, value); }
    });
  }
})();
`;

await mkdir(outDir, { recursive: true });
await writeFile(outFile, output + promiseInterop, 'utf8');
await writeFile(`${outFile}.map`, sourceMap, 'utf8');
console.log(`trusted bundle written: ${outFile}`);
console.log(
  `graph verified: ${moduleCount} modules, no Node builtins, no pg, no dynamic module loader, shared Harness core, uuid pinned (browser RNG)`
);
