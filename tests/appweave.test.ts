import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'vitest';

const exec = promisify(execFile);
const root = fileURLToPath(new URL('..', import.meta.url));
const upstream = process.env['APPWEAVE_UPSTREAM_ROOT'];
const run = async (args: string[]) => {
  await exec(process.execPath, ['--test', ...args], {
    cwd: root,
    timeout: 60000,
    maxBuffer: 1024 * 1024
  });
};
describe('AppWeave plugin', () => {
  it('settles recordings stopped during initial attachment', async () => {
    await run(['integrations/appweave/tests/capture-lifecycle.test.mjs']);
  });
  it.skipIf(!upstream || !process.env.APPWEAVE_TEST_DATABASE_CONFIG)(
    'probes a real isolated PostgreSQL schema with a read-only account',
    async () => {
      await run(['integrations/appweave/tests/database.test.mjs']);
    },
    60000
  );
  it.skipIf(process.platform !== 'darwin')(
    'runs generated code with OS isolation and an authorized existing tab',
    async () => {
      await run(['integrations/appweave/tests/runtime.test.mjs']);
    },
    60000
  );
  it('validates persistent task boundaries', async () => {
    await run(['--test-name-pattern=task identities', 'integrations/appweave/tests/core.test.mjs']);
  }, 60000);
  it.skipIf(!upstream)(
    'runs the pinned original context, semantic and skills contracts',
    async () => {
      await run([
        '--test-name-pattern=original database|engine enforces|material redaction',
        'integrations/appweave/tests/core.test.mjs'
      ]);
    },
    60000
  );
  it.skipIf(!upstream)(
    'captures a real isolated browser and builds context materials',
    async () => {
      await run(['integrations/appweave/tests/browser.test.mjs']);
    },
    60000
  );
});
