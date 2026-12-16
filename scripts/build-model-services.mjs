import { readFileSync, realpathSync, statSync } from 'node:fs';
import { glob, readFile, writeFile } from 'node:fs/promises';
import { dirname, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseManifest, readModelAdapterModules } from '@keeco/imports/manifest';
import { parseResourceIcon } from '@keeco/contracts';
import {
  compileModelService,
  inlinePackageIcon
} from '@keeco/model-adapters/model-services/compile';
import { validateModelServiceAdapters } from '@keeco/model-adapters/providers/adapter-sandbox';
import { format, resolveConfig } from 'prettier';

const root = fileURLToPath(new URL('../', import.meta.url));
const directory = resolve(root, 'packages/plugins/src/modules/model-services');
const files = await Array.fromAsync(glob('*/keeco.yaml', { cwd: directory }));
const registrations = [];
const builtinAdapterModules = {};
const endpointOwners = new Map();
const setupOrder = new Set();
for (const file of files.sort()) {
  const manifest = parseManifest(await readFile(resolve(directory, file), 'utf8'));
  const resource = manifest.resources.get(manifest.root);
  if (
    resource.kind !== 'Model' ||
    registrations.some(({ service }) => service.id === manifest.root)
  )
    throw Error('Expected a unique Model service in ' + file);
  const packageDir = realpathSync(resolve(directory, dirname(file)));
  const adapterModules = readModelAdapterModules(resource, (path) => {
    const target = realpathSync(resolve(packageDir, path));
    if (!target.startsWith(packageDir + sep) || !statSync(target).isFile())
      throw Error('Expected a package-local adapter in ' + file);
    return readFileSync(target);
  });
  const icon = parseResourceIcon(resource.metadata.icon);
  const iconFiles =
    icon && 'path' in icon
      ? [
          {
            path: icon.path,
            content: await readFile(resolve(directory, dirname(file), icon.path))
          }
        ]
      : [];
  const registration = compileModelService(
    inlinePackageIcon(
      { id: manifest.root, metadata: resource.metadata, spec: resource.spec, adapterModules },
      iconFiles
    ),
    'builtin'
  );
  await validateModelServiceAdapters(registration);
  for (const endpoint of registration.service.endpoints)
    for (const address of new Set([endpoint.baseUrl, ...endpoint.aliases])) {
      const owner = `${manifest.root}\n${endpoint.id}`;
      const prior = endpointOwners.get(address);
      if (prior && prior !== owner) throw Error('Ambiguous model endpoint in ' + file);
      endpointOwners.set(address, owner);
    }
  for (const { setup, id, adapter } of registration.routes) {
    if (adapter) builtinAdapterModules[adapter.digest] = adapterModules[adapter.module];
    if (!setup) continue;
    if (setupOrder.has(setup.order)) throw Error(`Expected a unique setup order in ${file}: ${id}`);
    setupOrder.add(setup.order);
  }
  registrations.push(registration);
}

const serviceIds = Object.fromEntries(
  registrations.map(({ service, routes }) => [
    service.id,
    {
      endpoints: service.endpoints.map((endpoint) => endpoint.id),
      setups: routes.flatMap((route) => (route.setup ? [route.id] : []))
    }
  ])
);
async function generate(path, source) {
  const target = resolve(root, path);
  const contents = await format(
    '// Generated from Model manifests by build-model-services.mjs.\n' + source,
    {
      ...(await resolveConfig(target)),
      filepath: target
    }
  );
  if (process.argv.includes('--check')) {
    if ((await readFile(target, 'utf8').catch(() => '')) !== contents)
      throw Error(path + ' is stale; run npm run bundles:build');
  } else await writeFile(target, contents);
}
await generate(
  'packages/contracts/src/omniroute/model-service-setup.generated.ts',
  "import type { ModelServiceRegistration } from './model-service-setup.js';\n\n" +
    'export const builtinModelServiceRegistrations: readonly ModelServiceRegistration[] = ' +
    JSON.stringify(registrations) +
    ';\n\nexport const builtinModelServiceIds = ' +
    JSON.stringify(serviceIds) +
    ' as const;\n'
);
await generate(
  'packages/model-adapters/src/model-services/adapter-modules.generated.ts',
  'export const builtinAdapterModules: Readonly<Record<string, string>> = ' +
    JSON.stringify(builtinAdapterModules) +
    ';\n'
);
