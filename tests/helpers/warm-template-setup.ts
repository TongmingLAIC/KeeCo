import { existsSync } from 'node:fs';

// Only a Node host can build the template. A renderer test has browser module URLs.
if (typeof window === 'undefined' && process.env.KEECO_TEST_COLD_HOST !== '1') {
  const { templateRoot } = await import('./warm-template-location.js');
  if (!existsSync(templateRoot('default')))
    await (await import('./warm-personal-local.js')).prepareWarmTemplate();
}
