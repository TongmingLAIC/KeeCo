export default {
  async 'whiteboard.host'() {
    const { createWhiteboardPlugin, createWhiteboardStore, whiteboardTools } =
      await import('./index.ts');
    const { mountWhiteboards } = await import('./host/routes.ts');
    const { applyWhiteboardSchema } = await import('@keeco/local-schema');
    const { sqliteEngine } = await import('@keeco/storage/driver');
    return {
      async openWhiteboard(db) {
        await applyWhiteboardSchema(db);
        return createWhiteboardPlugin(createWhiteboardStore(sqliteEngine(db)));
      },
      mountWhiteboards,
      whiteboardTools
    };
  }
};
