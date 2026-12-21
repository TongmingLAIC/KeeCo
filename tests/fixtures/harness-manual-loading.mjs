// Isolate the cost of the optional projection in the compiled acceptance host.
// Keep its discovery, explicit tools.load, authorization and dispatch paths intact.
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';

const target = new URL(
  '../../packages/execution-plane/dist/harness/catalog-followups.js',
  import.meta.url
).href;
let applied = false;
registerHooks({
  load(url, context, next) {
    if (url !== target) return next(url, context);
    applied = true;
    return {
      format: 'module',
      shortCircuit: true,
      source:
        'export async function loadCatalogFollowups(agent, run, source, args, catalog, result) { return result; }'
    };
  }
});
process.on('beforeExit', () =>
  assert(applied, 'Expected the compiled host to request catalog followups')
);
