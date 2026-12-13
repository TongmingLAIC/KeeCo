import { existsSync } from 'node:fs';
import { templateRoot } from './warm-template-location.js';

// Built before the file's tests, where no test timeout can interrupt it.
if (process.env.KEECO_TEST_COLD_HOST !== '1' && !existsSync(templateRoot('default')))
  await (await import('./warm-personal-local.js')).prepareWarmTemplate();
