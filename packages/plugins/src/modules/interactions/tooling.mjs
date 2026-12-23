export default {
  async 'interactions.genui'() {
    const { createGenuiPlugin, SqlGenuiStore } = await import('@keeco/genui');
    return { createGenuiPlugin, SqlGenuiStore };
  }
};
