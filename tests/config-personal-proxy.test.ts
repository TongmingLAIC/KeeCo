import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { loadConfig } from '@keeco/config';

const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

async function load(yaml: string) {
  const root = await mkdtemp(join(tmpdir(), 'keeco-personal-proxy-'));
  roots.push(root);
  const file = join(root, 'config.yaml');
  await writeFile(file, yaml);
  return loadConfig(file);
}

const base = `server:
  host: 127.0.0.1
  port: 9900
runtime:
  authority: keeco-desktop
  workerId: desktop-local
  deploymentMode: single-process-trial
identity:
  localOrigin: http://127.0.0.1:9900
secrets: null
database: null
artifacts: null
personal:
  dataRoot: /tmp/keeco-personal-proxy-data
`;

it('accepts a headless personal host outbound proxy with bypass rules', async () => {
  const config = await load(
    base +
      `  proxy:
    url: http://proxy.example.com:3128
    noProxy: '127.0.0.1,localhost'
`
  );
  expect(config.personal?.proxy).toEqual({
    url: 'http://proxy.example.com:3128',
    noProxy: '127.0.0.1,localhost'
  });
});

it('defaults noProxy to an empty bypass list and omits proxy when unset', async () => {
  const withoutProxy = await load(base);
  expect(withoutProxy.personal?.proxy).toBeUndefined();
  const withDefaults = await load(base + '  proxy:\n    url: http://proxy.example.com:3128\n');
  expect(withDefaults.personal?.proxy).toEqual({
    url: 'http://proxy.example.com:3128',
    noProxy: ''
  });
});

it('rejects credentialed, non-HTTP, and path-bearing proxy origins', async () => {
  for (const url of [
    'http://user:pass@proxy.example.com:3128',
    'socks5://proxy.example.com:1080',
    'http://proxy.example.com:3128/path',
    'http://proxy.example.com:3128?query=1',
    'not a url'
  ])
    await expect(load(base + `  proxy:\n    url: '${url}'\n`)).rejects.toThrow('配置字段无效');
});
