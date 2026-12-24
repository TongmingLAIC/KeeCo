import { readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pluginTool } from './lib/plugin-tools.mjs';
const { textPackageFiles, textPackageRegistration } = await pluginTool('trial.normalization');

/** Operator utility: supply an existing authenticated admin session cookie
 * in a private file. Never creates users, invents authentication or prints cookies. */
const args = process.argv.slice(2);
const flag = (name) => {
  const i = args.indexOf(name);
  if (i < 0 || !args[i + 1] || args[i + 1].startsWith('--')) throw new Error(`Missing ${name}`);
  return args[i + 1];
};
async function main() {
  const base = new URL(flag('--url'));
  if (!['http:', 'https:'].includes(base.protocol) || base.username || base.password)
    throw new Error('Invalid API origin');
  const cookie = (await readFile(resolve(flag('--cookie-file')), 'utf8')).trim();
  if (!cookie || /[\r\n]/.test(cookie)) throw new Error('Invalid cookie file');
  const key = flag('--idempotency-key');
  const call = async (path, body) => {
    const response = await globalThis.fetch(new URL(path, base), {
      method: 'POST',
      redirect: 'error',
      headers: { cookie, 'content-type': 'application/json', 'idempotency-key': key },
      body: JSON.stringify(body),
      signal: globalThis.AbortSignal.timeout(120000)
    });
    const result = await response.json();
    if (!response.ok) throw new Error(`Plugin action refused (${response.status})`);
    return result;
  };
  const pkg = (await call('/api/v1/plugin-packages', textPackageRegistration)).data;
  await call(`/api/v1/plugin-packages/${encodeURIComponent(pkg.id)}/content`, {
    files: textPackageFiles.map((f) => ({
      path: f.path,
      contentBase64: f.bytes.toString('base64')
    }))
  });
  const installed = (
    await call('/api/v1/plugin-installations', { packageId: pkg.id, scopeKind: 'tenant' })
  ).data;
  const activated = await call(
    `/api/v1/plugin-installations/${encodeURIComponent(installed.id)}/runtime/enable`,
    {
      expectedControlVersion: installed.controlVersion
    }
  );
  if (activated.data?.kind !== 'applied') throw new Error('Plugin is not applied');
  const index = args.indexOf('--record');
  if (index >= 0)
    await writeFile(
      resolve(flag('--record')),
      `${JSON.stringify(
        {
          packageId: pkg.id,
          installationId: installed.id,
          operationId: activated.data.operationId,
          publicationId: activated.data.effectivePublicationId,
          controlVersion: activated.controlVersion
        },
        null,
        2
      )}\n`,
      { mode: 0o600 }
    );
  console.log(
    JSON.stringify({
      installationId: installed.id,
      publicationId: activated.data.effectivePublicationId,
      controlVersion: activated.controlVersion
    })
  );
}
main().catch(() => {
  console.error(
    'Text plugin installation stopped; check admin session, package content and lifecycle outcome.'
  );
  process.exitCode = 1;
});
