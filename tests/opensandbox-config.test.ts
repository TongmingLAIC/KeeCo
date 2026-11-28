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
  const root = await mkdtemp(join(tmpdir(), 'keeco-opensandbox-config-'));
  roots.push(root);
  const file = join(root, 'config.yaml');
  await writeFile(file, yaml);
  return loadConfig(file);
}

const base = `server:
  host: 127.0.0.1
  port: 9900
runtime:
  authority: keeco-api
  workerId: api-local
  deploymentMode: single-process-trial
identity:
  localOrigin: http://127.0.0.1:9900
secrets: null
database: null
artifacts: null
sandbox: null
`;

const apiKey = '0123456789abcdef0123456789abcdef';

it('accepts scheme-less and matching-scheme OpenSandbox endpoints', async () => {
  const defaultHttp = await load(
    base +
      `opensandbox:
  domain: sandbox.internal:8080
  apiKey: ${apiKey}
  image: python:3.12-slim
`
  );
  expect(defaultHttp.opensandbox?.protocol).toBe('http');
  expect(defaultHttp.opensandbox?.domain).toBe('sandbox.internal:8080');

  const schemeLessHttps = await load(
    base +
      `opensandbox:
  domain: sandbox.internal:8443/opensandbox
  protocol: https
  apiKey: ${apiKey}
  image: python:3.12-slim
`
  );
  expect(schemeLessHttps.opensandbox?.protocol).toBe('https');
  expect(schemeLessHttps.opensandbox?.domain).toBe('sandbox.internal:8443/opensandbox');

  const ipv6Http = await load(
    base +
      `opensandbox:
  domain: "[::1]:8080"
  protocol: http
  apiKey: ${apiKey}
  image: python:3.12-slim
`
  );
  expect(ipv6Http.opensandbox?.domain).toBe('[::1]:8080');

  const explicitHttp = await load(
    base +
      `opensandbox:
  domain: http://sandbox.internal:8080
  protocol: http
  apiKey: ${apiKey}
  image: python:3.12-slim
`
  );
  expect(explicitHttp.opensandbox?.domain).toBe('http://sandbox.internal:8080');

  const explicitHttps = await load(
    base +
      `opensandbox:
  domain: https://sandbox.internal:8443/prefix
  protocol: https
  apiKey: ${apiKey}
  image: python:3.12-slim
`
  );
  expect(explicitHttps.opensandbox?.domain).toBe('https://sandbox.internal:8443/prefix');

  const pathAtSign = await load(
    base +
      `opensandbox:
  domain: sandbox.internal/team@blue
  protocol: http
  apiKey: ${apiKey}
  image: python:3.12-slim
`
  );
  expect(pathAtSign.opensandbox?.domain).toBe('sandbox.internal/team@blue');
});

const invalidCases: Array<{ domain: string; protocol?: 'http' | 'https' }> = [
  { domain: 'http://sandbox.internal:8080', protocol: 'https' },
  { domain: 'https://sandbox.internal:8443', protocol: 'http' },
  { domain: 'https://sandbox.internal:8443' },
  { domain: 'HTTP://sandbox.internal:8080', protocol: 'http' },
  { domain: 'HTTPS://sandbox.internal:8443', protocol: 'https' },
  { domain: 'ftp://sandbox.internal:8080', protocol: 'http' },
  { domain: 'https://user:pass@sandbox.internal:8443', protocol: 'https' },
  { domain: 'user:pass@sandbox.internal:8080', protocol: 'http' },
  { domain: 'https://@sandbox.internal:8443', protocol: 'https' },
  { domain: '@sandbox.internal:8080', protocol: 'http' },
  { domain: '/prefix', protocol: 'http' },
  { domain: '//sandbox.internal:8080', protocol: 'http' },
  { domain: 'http:///sandbox.internal:8080', protocol: 'http' },
  { domain: 'http://', protocol: 'http' },
  { domain: 'https://sandbox.internal:8443?', protocol: 'https' },
  { domain: 'https://sandbox.internal:8443#', protocol: 'https' },
  { domain: 'http://sandbox.internal:8080?x=1', protocol: 'http' },
  { domain: 'http://sandbox.internal:8080#frag', protocol: 'http' },
  { domain: 'http://sandbox.internal:8080 /v1', protocol: 'http' },
  { domain: 'sandbox.internal:8080?x=1', protocol: 'http' },
  { domain: 'sandbox.internal:8080#frag', protocol: 'http' },
  { domain: '://host', protocol: 'http' },
  { domain: '1abc://host', protocol: 'http' },
  { domain: 'sandbox.internal/http://other', protocol: 'http' },
  { domain: 'sandbox.internal:99999', protocol: 'http' },
  { domain: '::1', protocol: 'http' },
  { domain: '*', protocol: 'http' },
  { domain: 'not a host', protocol: 'http' }
];

it.each(invalidCases)('rejects invalid opensandbox endpoint %j', async (entry) => {
  const protocolLine = entry.protocol ? `  protocol: ${entry.protocol}\n` : '';
  await expect(
    load(
      base +
        `opensandbox:
  domain: ${JSON.stringify(entry.domain)}
${protocolLine}  apiKey: ${apiKey}
  image: python:3.12-slim
`
    )
  ).rejects.toThrow('Invalid configuration fields: opensandbox.domain');
});
