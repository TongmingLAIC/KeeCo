export async function consoleMenu(key) {
  if (key === 'platform-console') {
    const menu =
      await import('../packages/plugins/src/modules/platform-console/client/applications.ts');
    return { applications: menu.platformApplications, aliases: menu.platformAliases };
  }
  if (key === 'tenant-console') {
    const menu =
      await import('../packages/plugins/src/modules/tenant-console/client/applications.ts');
    return { applications: menu.tenantApplications, aliases: menu.tenantAliases };
  }
  throw new Error('Unknown console plugin');
}
