import { externalAgentProviderSchema, type ExternalAgentAvailability } from '@keeco/contracts';
import { parseManifest } from '@keeco/imports/manifest';
import { manifestResourceDisplay } from '@keeco/imports/manifest-assembly';
import { shippedBundleIcon } from '../../composition/host-bundle.js';
import { hostBundles } from '../../composition/host-bundles.generated.js';

type DirectoryEntry = Pick<
  ExternalAgentAvailability,
  | 'provider'
  | 'namespace'
  | 'name'
  | 'description'
  | 'i18n'
  | 'icon'
  | 'connectionProtocol'
  | 'supportedProtocols'
  | 'aliases'
  | 'installationUrl'
  | 'references'
>;

/** Read the reviewed releases shipped with this host. The native provider key is a protocol alias. */
export const externalAgentPlugins = Object.values(hostBundles)
  .flatMap(({ supply, entries }) => {
    const index = supply.manifestIndex;
    if (index && index.members.find((member) => member.key === index.root)?.kind !== 'Agent')
      return [];
    const file = supply.files.find((file) => file.path === 'keeco.yaml');
    if (!file) return [];
    const bytes =
      typeof file.content === 'string'
        ? Buffer.from(file.content, 'base64')
        : Buffer.from(file.content);
    const { root, resources } = parseManifest(bytes.toString('utf8'));
    const resource = resources.get(root)!;
    if (resource.kind !== 'Agent') return [];
    const parsed = externalAgentProviderSchema.safeParse(resource.metadata.name);
    if (!parsed.success) return []; // This directory section probes locally supported native protocols.
    const provider = parsed.data;
    const entry = entries[0];
    if (entries.length !== 1 || entry?.name !== '@keeco/plugins/' + provider)
      throw new Error('Invalid shipped external agent entry: ' + provider);
    const { metadata } = resource;
    const display = manifestResourceDisplay(metadata);
    const annotations = metadata.annotations ?? {};
    const protocol = annotations['keeco.dev/connection-protocol'];
    const nativeProtocol = annotations['keeco.dev/native-protocol'];
    const configuredProtocol = annotations['keeco.dev/configured-protocol'];
    const icon = shippedBundleIcon(entry.name);
    if (!metadata.source || !metadata.title || !metadata.description)
      throw new Error('Incomplete external agent directory metadata: ' + provider);
    const definition: DirectoryEntry = {
      provider,
      namespace: metadata.namespace ?? 'default',
      name: display.name,
      description: display.description,
      ...(display.references ? { references: display.references } : {}),
      ...(display.i18n ? { i18n: display.i18n } : {}),
      ...(icon ? { icon } : {}),
      ...(protocol
        ? {
            connectionProtocol: protocol,
            supportedProtocols: [protocol, nativeProtocol, configuredProtocol].filter(
              (value): value is string => !!value
            )
          }
        : {}),
      aliases: (annotations['keeco.dev/mention-aliases'] ?? provider).split(/\s+/),
      installationUrl: metadata.source
    };
    const executable = !!resource.spec.operations?.['external.' + provider + '.run'];
    return [
      {
        definition,
        entry,
        executable,
        nativeProtocol,
        configuredProtocol,
        platforms: resource.spec.platforms ?? [],
        order: Number(annotations['keeco.dev/catalog-order'] ?? 0)
      }
    ];
  })
  .sort((a, b) => a.order - b.order || a.definition.provider.localeCompare(b.definition.provider));
