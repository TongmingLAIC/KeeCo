export default {
  async 'console.tenant-console'() {
    const menu = await import('./client/applications.ts');
    return { applications: menu.tenantApplications, aliases: menu.tenantAliases };
  }
};
