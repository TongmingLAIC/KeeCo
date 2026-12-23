export default {
  async 'console.platform-console'() {
    const menu = await import('./client/applications.ts');
    return { applications: menu.platformApplications, aliases: menu.platformAliases };
  }
};
