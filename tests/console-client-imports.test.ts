import { globSync, readFileSync } from 'node:fs';
import { basename } from 'node:path';
import { expect, it } from 'vitest';
import { buildConsoleClient } from '../scripts/build-console-client.mjs';

const supplied = [
  'src/client/app/plugins/consoleClient.ts',
  ...globSync('packages/plugins/src/modules/**/client/contributions/console.imports.ts')
]
  .map((file) => readFileSync(file, 'utf8'))
  .join('\n');
const capabilities = new Set(
  globSync('packages/plugins/src/modules/**/client/capabilities/console.*.ts').map(
    (file) => '@keeco/capabilities/' + basename(file, '.ts')
  )
);

// The host rejects the whole console when it cannot supply one of its imports.
it.each(['platform-console', 'tenant-console'])(
  'supplies every module that %s imports',
  async (key) => {
    const { external } = await buildConsoleClient(key);
    expect(external.length).toBeGreaterThan(0);
    expect(
      external.filter(
        (name) =>
          !capabilities.has(name) &&
          !supplied.includes(`'${name}': () =>`) &&
          !supplied.includes(` ${name}: () =>`)
      )
    ).toEqual([]);
  },
  60_000
);
