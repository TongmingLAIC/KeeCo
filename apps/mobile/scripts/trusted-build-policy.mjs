import { builtinModules } from 'node:module';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

/** Both native engines run the same portable dependency closure and async ownership model. */
export const trustedSupportedSyntax = { 'async-await': false, 'async-generator': false };
export const trustedForbiddenInputs = [
  {
    pattern: /packages\/plugin-platform\/src\/resources\//u,
    label: 'server plugin resource management'
  },
  { pattern: /(^|\/)node_modules\/pg\//u, label: 'pg (PostgreSQL client)' },
  {
    pattern: /packages\/cordis-plugin-loader\/src\/(internal|platform-node)\.ts$/u,
    label: 'Node module loader'
  },
  {
    pattern: /packages\/harness\/src\/runtime\/platform-node\.ts$/u,
    label: 'Node runtime facilities'
  },
  { pattern: /(^|\/)node:/u, label: 'a Node builtin import (node:)' }
];

const NODE_BUILTINS = new Set([...builtinModules, ...builtinModules.map((name) => `node:${name}`)]);
const PINNED_UUID_INPUT = /node_modules\/uuid\//u;

const IMAGE_FILE = /\.(?:svg|png|jpe?g|webp|gif|avif|ico)$/iu;

/**
 * The mobile host installs only the bundles in its roster. It reads every
 * other bundle for its declaration and icon, so the rest of their files stay
 * out of the trusted bundle.
 */
function mobileRosterBundles(loaded) {
  return {
    name: 'mobile-roster-bundles',
    setup(builder) {
      builder.onLoad(
        { filter: /[\\/]composition[\\/]host-bundles\.generated\.ts$/ },
        async ({ path }) => {
          const [{ hostBundles }, { hostRosters }] = await Promise.all([
            import(pathToFileURL(path).href),
            import(pathToFileURL(resolve(dirname(path), 'host-rosters.generated.ts')).href)
          ]);
          const installed = new Set(hostRosters.mobile);
          const bundles = Object.entries(hostBundles).map(([name, bundle]) => [
            name,
            installed.has(name)
              ? bundle
              : {
                  ...bundle,
                  supply: {
                    ...bundle.supply,
                    files: bundle.supply.files.filter((file) => IMAGE_FILE.test(file.path))
                  }
                }
          ]);
          loaded.push(path);
          return {
            contents: `export const hostBundles = ${JSON.stringify(Object.fromEntries(bundles))};`,
            loader: 'js'
          };
        }
      );
    }
  };
}

function fail(label, problems) {
  console.error(`${label} graph verification FAILED:`);
  for (const problem of problems) console.error(`  - ${problem}`);
  process.exit(1);
}

/**
 * Bundles one closed trusted IIFE and verifies its module graph, so the
 * Android bundle and the iOS carrier cannot drift apart.
 *
 * `label` names the artifact in diagnostics; `requiredGlobals` are the
 * globals the entry itself assigns and the native engine reads. Write
 * `sourceMap` next to `output` as `<artifact>.map`.
 */
export async function buildTrustedBundle({ label, entryPoint, alias, requiredGlobals = [] }) {
  const reducedBundles = [];
  const result = await build({
    entryPoints: [entryPoint],
    bundle: true,
    format: 'iife',
    // No globalName: the entries assign their own globals, and a wrapper
    // would publish a namespace object instead.
    target: 'es2022',
    supported: trustedSupportedSyntax,
    // uuid must resolve its browser condition and read the realm's
    // crypto.getRandomValues instead of node:crypto.
    platform: 'browser',
    // Both native realms lack Node's process, including dependency debug switches.
    define: { process: 'undefined' },
    // keepNames restores the source name of every renamed class and function:
    // HarnessError takes its name from new.target.name, callers route on
    // error.name, and schema errors report constructor.name.
    minify: true,
    keepNames: true,
    // The map stays beside the artifact and never ships; it resolves the
    // positions a device reports for the single-line output.
    sourcemap: 'external',
    outfile: 'trusted.js',
    write: false,
    metafile: true,
    logLevel: 'silent',
    alias,
    plugins: [
      mobileRosterBundles(reducedBundles),
      {
        name: 'reject-node-builtins',
        setup(builder) {
          // Rejection only: no shims and no externals, so an unresolved
          // import fails the build.
          builder.onResolve({ filter: /.*/ }, (args) =>
            NODE_BUILTINS.has(args.path)
              ? {
                  errors: [
                    {
                      text: `${label} forbids the Node builtin '${args.path}' (imported by ${args.importer})`
                    }
                  ]
                }
              : null
          );
        }
      }
    ]
  });

  const inputs = Object.keys(result.metafile.inputs);
  const violations = [];
  for (const { pattern, label: forbidden } of trustedForbiddenInputs) {
    const offender = inputs.find((input) => pattern.test(input));
    if (offender) violations.push(`${forbidden} entered the closure via ${offender}`);
  }
  if (violations.length > 0) fail(label, violations);
  if (reducedBundles.length !== 1) {
    fail(label, ['the shipped plugin bundles were not reduced to the mobile roster']);
  }
  if (!inputs.some((input) => PINNED_UUID_INPUT.test(input))) {
    fail(label, ['pinned uuid package missing from the graph']);
  }
  const output = result.outputFiles.find((file) => file.path.endsWith('.js'))?.text ?? '';
  const sourceMap = result.outputFiles.find((file) => file.path.endsWith('.map'))?.text ?? '';
  const missingGlobals = requiredGlobals.filter((name) => !output.includes(name));
  if (missingGlobals.length > 0) {
    fail(label, [`expected globals missing from output: ${missingGlobals.join(', ')}`]);
  }
  if (!output.includes('getRandomValues')) {
    fail(label, ['uuid secure-randomness path missing from output']);
  }
  return { output, sourceMap, moduleCount: inputs.length };
}
