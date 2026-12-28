import { readFile, realpath } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { RuntimeHostPeer } from '@keeco/harness';

/** Only composition-root modules qualify as shared host peers. No package-supplied path is consulted. */
export async function nativePluginHostPeers(): Promise<RuntimeHostPeer[]> {
  return Promise.all(
    [
      '@keeco/cordis',
      '@keeco/harness',
      '@keeco/cordis-plugin-loader',
      '@keeco/cordis-plugin-include',
      '@keeco/cosmokit',
      '@keeco/schemastery'
    ].map(async (name) => {
      let directory = dirname(await realpath(fileURLToPath(import.meta.resolve(name))));
      for (;;) {
        const manifest = await readFile(join(directory, 'package.json'), 'utf8')
          .then((value) => JSON.parse(value))
          .catch(() => null);
        if (manifest?.name === name && typeof manifest.version === 'string')
          return { name, version: manifest.version, directory };
        const parent = dirname(directory);
        if (parent === directory) throw new Error(`宿主包标识不可用：${name}`);
        directory = parent;
      }
    })
  );
}
