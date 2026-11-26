import { build } from 'esbuild';
import { trustedAliases } from '../../apps/mobile/scripts/trusted-aliases.mjs';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));
const result = await build({
  absWorkingDir: root,
  entryPoints: ['packages/connections/src/portable.ts'],
  alias: trustedAliases(root),
  bundle: true,
  platform: 'browser',
  format: 'esm',
  write: false,
  metafile: true,
  logLevel: 'silent'
});
const external = Object.values(result.metafile.outputs).flatMap((output) =>
  output.imports.filter((item) => item.external)
);
if (external.length) throw new Error('Portable peer bundle has external runtime imports');
console.log(JSON.stringify({ passed: true, runtimeExternals: [], nativeTransportTested: false }));
