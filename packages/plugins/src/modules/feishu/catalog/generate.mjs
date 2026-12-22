import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { compileCatalog } from './compile.ts';

const revision = 'ed1250820a5838b150a94488a8ecde50a0bdf009';
const manifestDigest = '42bfa28f50da33f73d18f5e3f7cdb6858bdea3abe8fd5be438ffd46bbec8269a';
const { values } = parseArgs({
  options: {
    commit: { type: 'string', default: revision },
    directory: { type: 'string' },
    online: { type: 'boolean' },
    check: { type: 'boolean' }
  }
});
if (Boolean(values.directory) === Boolean(values.online))
  throw Error(
    'Specify --directory <catalog> for an offline source or --online for an explicit refresh'
  );
if (!/^[0-9a-f]{40}$/.test(values.commit))
  throw Error('Specify the full larksuite/cli commit hash');
const source = `https://raw.githubusercontent.com/larksuite/cli/${values.commit}/internal/registry/catalog/`;
const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');

async function fetchSource(name, retry = true) {
  return globalThis
    .fetch(source + name, {
      redirect: 'error',
      credentials: 'omit',
      signal: globalThis.AbortSignal.timeout(30_000)
    })
    .catch((error) => {
      if (retry && error.cause?.code === 'UND_ERR_CONNECT_TIMEOUT') return fetchSource(name, false);
      throw error;
    });
}

async function read(name) {
  if (values.directory) return readFile(join(values.directory, name));
  const response = await fetchSource(name);
  if (!response.ok) throw Error(`Could not load ${name} (${response.status})`);
  return Buffer.from(await response.arrayBuffer());
}

const raw = await read('manifest.json');
if (values.commit === revision && digest(raw) !== manifestDigest)
  throw Error('Unexpected registry manifest');
const manifest = JSON.parse(raw);
if (
  manifest.schema_version !== 1 ||
  !Array.isArray(manifest.services) ||
  !manifest.services.length ||
  manifest.services.length > 128
)
  throw Error('Invalid registry manifest');
async function shard({ name, file, size, sha256 }) {
  if (
    typeof name !== 'string' ||
    !/^[a-z][a-z0-9_-]*$/.test(name) ||
    file !== `services/${name}.json`
  )
    throw Error('Invalid shard path');
  const bytes = await read(file);
  if (bytes.length !== size || digest(bytes) !== sha256)
    throw Error('Invalid shard digest for ' + name);
  const service = JSON.parse(bytes);
  if (service.name !== name) throw Error('Invalid service ' + name);
  return service;
}
const services = [];
for (let i = 0; i < manifest.services.length; i += 4)
  services.push(...(await Promise.all(manifest.services.slice(i, i + 4).map(shard))));

const { operations, services: serviceTitles } = compileCatalog(services);
const target = new URL('./operations.generated.ts', import.meta.url);
const license = await readFile(new URL('./LICENSE.larksuite-cli', import.meta.url), 'utf8');
const revisions = Object.fromEntries(
  manifest.services.map(({ name, revision }) => {
    if (!Number.isSafeInteger(revision) || revision < 0) throw Error('Invalid service revision');
    return [name, revision];
  })
);
const out = `/*! ${source}manifest.json
${license.trimEnd()}
*/

export interface CatalogOperation {
  name: string;
  service: string;
  title: string;
  method: string;
  path: string;
  risk: 'read' | 'write' | 'high-risk-write';
  scopes: string[][];
  inputSchema: Record<string, unknown>;
}

export const catalogDigest = '${digest(raw)}';

// prettier-ignore
export const catalogRevisions: Record<string, number> = ${JSON.stringify(revisions)};

// prettier-ignore
export const catalogServices: Record<string, string> = ${JSON.stringify(serviceTitles)};

// prettier-ignore
export const catalogOperations: CatalogOperation[] = [
${operations.map((op) => '  ' + JSON.stringify(op)).join(',\n')}
];
`;
if (values.check) {
  if ((await readFile(target, 'utf8')) !== out) throw Error('Feishu catalog is out of date');
} else await writeFile(target, out);
console.log(
  `Feishu catalog: ${operations.length} user operations from ${services.length} services`
);
