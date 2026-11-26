import type { Plugin } from '@keeco/cordis';
import { KimiWorkNativeLibrary } from '../kimi-work-library.js';

const plugin: Plugin.Object = {
  name: 'keeco-kimi-work-library',
  provide: ['kimiWorkLibrary'],
  apply(ctx) {
    const library = new KimiWorkNativeLibrary();
    ctx.effect(() => () => library.close());
    ctx.provide('kimiWorkLibrary', {
      read: () => library.read(),
      history: (ref) => library.history(ref)
    });
  }
};
export default plugin;
