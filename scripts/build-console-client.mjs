import { Buffer } from 'node:buffer';
import { basename, resolve } from 'node:path';
import { build } from 'esbuild';

const root = resolve(import.meta.dirname, '..');
const font = '/fonts/noto-sans-sc/NotoSansSC.woff2';

export async function buildConsoleClient(key) {
  if (key !== 'platform-console' && key !== 'tenant-console')
    throw new Error('Unknown console client');
  const moduleId = '@keeco/plugins/' + key;
  const result = await build({
    absWorkingDir: root,
    entryPoints: ['packages/plugins/src/modules/' + key + '/client/entry.tsx'],
    outfile: 'client.js',
    tsconfig: 'src/client/tsconfig.json',
    write: false,
    metafile: true,
    bundle: true,
    platform: 'browser',
    format: 'cjs',
    target: 'es2022',
    jsx: 'automatic',
    minify: true,
    legalComments: 'inline',
    loader: { '.svg': 'dataurl', '.png': 'dataurl' },
    external: [
      font,
      'react',
      'react-dom',
      'react-router-dom',
      'react-i18next',
      '@tanstack/react-query'
    ],
    plugins: [
      {
        name: 'console-host',
        setup(build) {
          build.onResolve({ filter: /^@keeco\/capabilities\// }, ({ path }) => {
            if (!/^@keeco\/capabilities\/console\.[a-z][a-z0-9.-]*$/.test(path))
              throw new Error('Capability is not published to the management console: ' + path);
            return { external: true, path };
          });
          build.onResolve({ filter: /^@keeco\/(shared|components|plugins)(\/|$)/ }, ({ path }) => {
            if (
              path.endsWith('.css') ||
              path.startsWith('@keeco/plugins/console-ui/') ||
              path.startsWith('@keeco/plugins/libraries/console/')
            )
              return;
            return { external: true, path };
          });
        }
      }
    ]
  });
  const js = result.outputFiles.find((file) => basename(file.path) === 'client.js');
  const css = result.outputFiles.find((file) => basename(file.path) === 'client.css');
  if (!js || !css || result.outputFiles.length !== 2)
    throw new Error('Expected a single console client and stylesheet');
  const imports = Object.values(result.metafile.outputs)
    .flatMap((output) => output.imports)
    .filter(
      (item) =>
        !(
          item.kind === 'url-token' &&
          (item.path === font || item.path.startsWith('data:image/png;base64,'))
        )
    );
  if (imports.some((item) => item.kind !== 'require-call'))
    throw new Error('Console clients must load all external dependencies through the host');
  const external = [...new Set(imports.map((item) => item.path))].sort();
  const script = Buffer.from(
    'window.__ModuleLoader__.load({id:' +
      JSON.stringify(moduleId) +
      ',factory(require){const module={exports:{}};\n' +
      js.text +
      '\nreturn module.exports},meta(){return {stylesheets:{"client.css":{text:()=>' +
      JSON.stringify(css.text) +
      '}}}}});\n'
  );
  if (script.length > 8 * 1024 * 1024) throw new Error('Console client exceeds 8 MiB');
  return { script, external };
}
