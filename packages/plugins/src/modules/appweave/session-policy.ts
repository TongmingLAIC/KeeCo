/** Current and legacy native package keys implement one interface; a session selects at most one of them. */
export function appweaveSessionPolicy(packageKey: string) {
  if (!['appweave', '@keeco/bundle-appweave', '@keeco/plugins/appweave'].includes(packageKey))
    return undefined;
  return { family: 'appweave-interface', requiresExplicitSelection: false };
}
