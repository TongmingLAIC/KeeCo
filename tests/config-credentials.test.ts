import { mkdtemp, writeFile, chmod, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { it, expect } from 'vitest';
import { loadConfig } from '@keeco/config';

it('loads OS-managed credentials separately, rejects exposed/ambiguous files, and never reports secret values', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-credential-'));
  try {
    const config = join(root, 'config.yaml');
    const secret = join(root, 'runtime-secrets');
    const masterKey = randomBytes(32).toString('base64');
    await writeFile(
      secret,
      JSON.stringify({
        masterKey,
        legacyKeyPepper: 'p'.repeat(32),
        legacyPasswordPepper: 'old-pepper'
      }),
      { mode: 0o600 }
    );
    await writeFile(config, `credentialsFile: ${secret}\n`);
    expect(await loadConfig(config)).toMatchObject({
      secrets: { masterKey, allowDevFallback: false },
      gateway: { legacyKeyPepper: 'p'.repeat(32) }
    });
    await chmod(secret, 0o644);
    await expect(loadConfig(config)).rejects.toThrow('运行时凭据不可用');
    await chmod(secret, 0o600);
    await writeFile(config, `credentialsFile: ${secret}\nsecrets:\n  masterKey: ${masterKey}\n`);
    await expect(loadConfig(config)).rejects.toThrow('运行时凭据不可用');
    await writeFile(config, `credentialsFile: ${secret}\n`);
    await writeFile(secret, JSON.stringify({ masterKey, unexpectedSecret: 'sensitive-value' }));
    await expect(loadConfig(config)).rejects.toThrow('运行时凭据不可用或无效；不会记录配置值。');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
