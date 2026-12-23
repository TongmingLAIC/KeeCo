import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import yaml from 'js-yaml';
import { readDefaultEnterprise } from '../release/client-config.mjs';
import { stageDesktopConfig } from '../release/desktop-build.mjs';

const origin = 'https://company.example.com:8443';
const name = "示例企业: #1 $& $' $` {{port}} {{dataRoot}}";
const enterprise = { defaultEnterpriseOrigin: origin, defaultEnterpriseName: name };
const privateYaml = `personal:
  defaultEnterpriseOrigin: ${origin}
  defaultEnterpriseName: ${JSON.stringify(`  ${name}  `)}
  dataRoot: /private/operator
secrets:
  key: private-value
`;

async function workDirectory(t) {
  const work = await mkdtemp(join(tmpdir(), 'keeco-client-config-'));
  t.after(() => rm(work, { recursive: true, force: true }));
  return work;
}

test('desktop staging projects only the site and literal name into the first-run template', async (t) => {
  const work = await workDirectory(t);
  const path = join(work, 'operator.yaml');
  await writeFile(path, privateYaml);
  const source = new URL('../../apps/desktop/resources/config.desktop.yaml', import.meta.url);
  const original = await readFile(source, 'utf8');
  const entry = { from: source, to: 'config.desktop.yaml' };
  await stageDesktopConfig([entry], work, undefined);
  assert.equal(entry.from, source);
  await stageDesktopConfig([entry], work, await readDefaultEnterprise(path));
  assert.equal(entry.from, join(work, entry.to));
  assert.equal(await readFile(source, 'utf8'), original);
  const render = (template) =>
    yaml.load(template.replaceAll('{{dataRoot}}', '/device').replaceAll('{{port}}', '4500'));
  const expected = render(original);
  Object.assign(expected.personal, enterprise);
  assert.deepEqual(render(await readFile(entry.from, 'utf8')), expected);
});

test('a configured origin does not require a display name', async (t) => {
  const path = join(await workDirectory(t), 'operator.yaml');
  await writeFile(path, `personal:\n  defaultEnterpriseOrigin: ${origin}`);
  assert.deepEqual(await readDefaultEnterprise(path), { defaultEnterpriseOrigin: origin });
});

test('client configuration is opt-in and accepts a piped YAML document', () => {
  const module = new URL('../release/client-config.mjs', import.meta.url).href;
  const run = (env) =>
    execFileSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `import { readDefaultEnterprise } from ${JSON.stringify(module)};
         process.stdout.write(JSON.stringify(await readDefaultEnterprise()) ?? '');`
      ],
      { env, input: privateYaml, encoding: 'utf8' }
    );
  const env = { ...process.env };
  delete env.KEECO_CLIENT_CONFIG;
  assert.equal(run(env), '');
  assert.deepEqual(JSON.parse(run({ ...env, KEECO_CLIENT_CONFIG: '-' })), enterprise);
});

test('explicit configuration fails closed without quoting private YAML', async (t) => {
  const path = join(await workDirectory(t), 'operator.yaml');
  await assert.rejects(readDefaultEnterprise(path), /KEECO_CLIENT_CONFIG/);
  for (const value of [
    'personal: [private-value',
    'personal: {}',
    'personal: { defaultEnterpriseName: private-value }',
    ...['   ', 'a'.repeat(81), 'a\nb', 'a\u0001b', 'a\u202Eb', 'a\u2067b'].map((label) =>
      yaml.dump({ personal: { ...enterprise, defaultEnterpriseName: label } })
    ),
    ...[
      'http://company.example.com',
      'https://private-value@company.example.com',
      origin + '/',
      origin + '/device/authorize',
      origin + '?private-value',
      origin + '#private-value',
      'https://' + 'a'.repeat(2048) + '.example.com'
    ].map((site) => `personal:\n  defaultEnterpriseOrigin: ${site}`)
  ]) {
    await writeFile(path, value);
    await assert.rejects(readDefaultEnterprise(path), (error) => {
      assert.match(error.message, /KEECO_CLIENT_CONFIG/);
      assert.doesNotMatch(error.stack, /private-value/);
      return true;
    });
  }
});
