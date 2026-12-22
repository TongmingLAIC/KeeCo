import { build } from 'esbuild';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { brandingAssetDefines } from '../../src/client/brandingAssets.js';

export async function buildSessionGraphFixture(entry: string) {
  const { outputFiles } = await build({
    entryPoints: [entry],
    bundle: true,
    write: false,
    outdir: 'out',
    jsx: 'automatic',
    conditions: ['browser'],
    loader: { '.svg': 'dataurl', '.png': 'dataurl' },
    plugins: [
      {
        name: 'vite-public-assets',
        setup(builder) {
          builder.onResolve({ filter: /^\// }, (args) => {
            if (args.kind !== 'url-token') return;
            const path = resolve('public', `.${args.path}`);
            if (existsSync(path)) return { path };
          });
        }
      }
    ],
    alias: {
      '@keeco/components': resolve('src/client/components'),
      '@keeco/shared': resolve('src/client/shared')
    },
    define: {
      ...brandingAssetDefines,
      'process.env.NODE_ENV': '"production"',
      'import.meta.url': 'document.baseURI',
      'import.meta.env': '{}'
    }
  });
  return {
    script: outputFiles.find((file) => file.path.endsWith('.js'))!.text,
    css: outputFiles.find((file) => file.path.endsWith('.css'))!.text
  };
}
