import { expect, it } from 'vitest';
import { openWarmPersonalLocal } from './helpers/warm-personal-local.js';
import { stopHostPlugin } from './helpers/host-plugin.js';

it('keeps catalog lookups passive and opens the community only on first use', async () => {
  const { host, cleanup } = await openWarmPersonalLocal('default', { cookieName: 'community' });
  try {
    const owner = await host.owners.bootstrap({ ip: '127.0.0.1', userAgent: 'community' });
    const headers = { host: '127.0.0.1', cookie: 'community=' + owner.token };
    const status = async (mode: 'installed' | 'use') => {
      const result = await host.app.inject({
        url: '/api/v1/linkee-community?mode=' + mode,
        headers
      });
      expect(result.statusCode, result.body).toBe(200);
      return result.json();
    };
    expect(await status('installed')).toEqual({ enabled: false });
    expect(host.runtime.context.get('linkeeCommunity')).toBeUndefined();
    expect(await status('use')).toMatchObject({ enabled: true, account: null });
    expect(await status('installed')).toMatchObject({ enabled: true });
    await stopHostPlugin(host, 'linkee-community');
    expect(await status('use')).toEqual({ enabled: false });
  } finally {
    await cleanup();
  }
});
