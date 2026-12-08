import { glob, readFile, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseManifest } from '@keeco/imports/manifest';
import { parseResourceIcon } from '@keeco/contracts';
import {
  compileModelService,
  inlinePackageIcon
} from '@keeco/model-adapters/model-services/compile';
import { format, resolveConfig } from 'prettier';

const root = fileURLToPath(new URL('../', import.meta.url));
const directory = resolve(root, 'packages/plugins/src/modules/model-services');
const files = await Array.fromAsync(glob('*/keeco.yaml', { cwd: directory }));
const registrations = [];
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
      { id: manifest.root, metadata: resource.metadata, spec: resource.spec },
      iconFiles
    ),
    'builtin'
  );
  for (const endpoint of registration.service.endpoints)
    for (const address of new Set([endpoint.baseUrl, ...endpoint.aliases])) {
      const owner = `${manifest.root}\n${endpoint.id}`;
      const prior = endpointOwners.get(address);
      if (prior && prior !== owner) throw Error('Ambiguous model endpoint in ' + file);
      endpointOwners.set(address, owner);
    }
  for (const { setup, id } of registration.routes) {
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
const target = resolve(root, 'packages/contracts/src/omniroute/model-service-setup.generated.ts');
const contents = await format(
  '// Generated from Model manifests by build-model-services.mjs.\n' +
    "import type { ModelServiceRegistration } from './model-service-setup.js';\n\n" +
    'export const builtinModelServiceRegistrations: readonly ModelServiceRegistration[] = ' +
    JSON.stringify(registrations) +
    ';\n\nexport const builtinModelServiceIds = ' +
    JSON.stringify(serviceIds) +
    ' as const;\n',
  { ...(await resolveConfig(target)), filepath: target }
);
if (process.argv.includes('--check')) {
  if ((await readFile(target, 'utf8').catch(() => '')) !== contents)
    throw Error('Model service routes are stale; run npm run bundles:build');
} else await writeFile(target, contents);
