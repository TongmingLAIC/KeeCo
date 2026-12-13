import type { SessionPluginSelection } from '@keeco/contracts';

const plugins = new Map([
  ['agent-creator', { command: '/agent-creator' }],
  ['agent-optimizer', { command: '/agent-optimize' }],
  ['skill-creator', { command: '/skill-creator' }],
  ['skill-optimizer', { command: '/skill-optimize' }]
]);

/** An imported package may have the same name; only KeeCo's bundled identity owns the command. */
export function authoringIdentity(product?: { sourceNamespace: string; packageKey: string }) {
  return product?.sourceNamespace === 'bundled' ? plugins.get(product.packageKey) : undefined;
}

export function isLegacyCreatorSelection(selection?: SessionPluginSelection) {
  if (!selection || !('cordis' in selection)) return false;
  const { sourceNamespace, packageKey } = selection.cordis;
  return (
    sourceNamespace === 'bundled' &&
    (packageKey === 'skill-creator' || packageKey === 'agent-creator')
  );
}
