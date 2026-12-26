import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { isValidElement } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { loadConsoleClient } from './consoleClient';
import type { ClientModuleDescriptor } from './clientModules';

afterEach(() => vi.restoreAllMocks());

function descriptor(
  key: string,
  external: string[],
  source: string,
  generation = 'digest:1'
): ClientModuleDescriptor {
  const installationId = '01960d4d-6400-7000-8000-000000000001';
  return {
    installationId,
    moduleId: '@keeco/plugins/' + key,
    version: '1.0.0',
    generation,
    format: 'keeco-client-v1',
    entry: 'client.js',
    assets: [
      {
        path: 'client.js',
        url: `/api/v1/plugins/client-assets/consoles/${installationId}/${encodeURIComponent(generation)}/client.js`,
        integrity: 'sha256-' + createHash('sha256').update(source).digest('base64'),
        kind: 'script'
      }
    ],
    dependencies: [],
    external
  };
}

it.each([
  ['platform-console', ['/platform', '/center']],
  ['tenant-console', ['/console', '/tenant']]
] as const)(
  'loads and releases the real %s browser artifact',
  async (key, paths) => {
    const { source, external } = JSON.parse(
      execFileSync(
        process.execPath,
        [
          '--input-type=module',
          '-e',
          "import {buildConsoleClient} from './scripts/build-console-client.mjs'; const {script,external}=await buildConsoleClient(process.argv[1]); process.stdout.write(JSON.stringify({source:script.toString(),external}));",
          key
        ],
        {
          cwd: resolve(import.meta.dirname, '../../../..'),
          encoding: 'utf8',
          maxBuffer: 12 * 1024 * 1024
        }
      )
    ) as { source: string; external: string[] };
    const input = descriptor(key, external, source);
    const append = document.head.append.bind(document.head);
    const styles: HTMLStyleElement[] = [];
    vi.spyOn(document.head, 'append').mockImplementation((...nodes) => {
      append(...nodes);
      for (const node of nodes) {
        if (node instanceof HTMLStyleElement && node.textContent?.includes('NotoSansSC.woff2'))
          styles.push(node);
        if (!(node instanceof HTMLScriptElement)) continue;
        expect(node.integrity).toBe(input.assets[0].integrity);
        const current = vi.spyOn(document, 'currentScript', 'get').mockReturnValue(node);
        try {
          new Function('window', source)(window);
        } finally {
          current.mockRestore();
        }
        node.dispatchEvent(new Event('load'));
      }
    });
    const controller = new AbortController();
    try {
      const loaded = await loadConsoleClient(input, controller.signal);
      const routes = loaded.createRoutes();
      expect(routes.paths).toEqual(paths);
      expect(isValidElement(routes.element)).toBe(true);
      expect(routes.pages.length).toBeGreaterThan(1);
      expect(styles).toHaveLength(1);
      expect(styles[0].isConnected).toBe(true);
      loaded.dispose();
      expect(styles[0].isConnected).toBe(false);
      const next = await loadConsoleClient(
        descriptor(key, external, source, 'digest:2'),
        controller.signal
      );
      expect(next.createRoutes().paths).toEqual(paths);
      expect(styles[1].isConnected).toBe(true);
      controller.abort();
      expect(styles[1].isConnected).toBe(false);
    } finally {
      controller.abort();
    }
  },
  60_000
);

it('refuses ordinary installation assets and unknown imports before dispatching any script', async () => {
  const { signal } = new AbortController();
  const input = descriptor('tenant-console', [], '');
  await expect(loadConsoleClient({ ...input, generation: 'stale' }, signal)).rejects.toThrow(
    'Invalid management'
  );
  input.assets[0].url = '/api/v1/plugins/client-assets/consoles/../other/client.js';
  await expect(loadConsoleClient(input, signal)).rejects.toThrow('Invalid management');
  await expect(
    loadConsoleClient(descriptor('platform-console', ['constructor'], ''), signal)
  ).rejects.toThrow('Invalid management');
  expect(document.querySelector('script')).toBeNull();
});
