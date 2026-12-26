import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { SlotOutlet } from '@keeco/components/advanced/PluginSurface';
import { UISurfaceProvider } from '@keeco/shared/pluginUI';
import { createApplicationUI } from './runtime';
import type { ClientModuleDescriptor } from './clientModules';

it('builds a plugin using only the distributed SDK and React, then loads it through the host factory protocol', async () => {
  const root = resolve(import.meta.dirname, '../../../..');
  const directory = await mkdtemp(join(tmpdir(), 'keeco-client-ui-'));
  const runtime = createApplicationUI();
  try {
    // Only publication files and declared public peers; no workspace links or host aliases.
    const sdk = join(directory, 'node_modules/@keeco/client-ui');
    await cp(join(root, 'packages/client-ui/dist'), join(sdk, 'dist'), { recursive: true });
    await cp(join(root, 'packages/client-ui/src'), join(sdk, 'src'), { recursive: true });
    await cp(join(root, 'packages/client-ui/package.json'), join(sdk, 'package.json'));
    for (const peer of ['react', '@types/react', 'csstype'])
      await cp(join(root, 'node_modules', peer), join(directory, 'node_modules', peer), {
        recursive: true,
        dereference: true
      });
    await cp(
      join(root, 'packages/client-ui/examples/project-panel.ts'),
      join(directory, 'client.ts')
    );
    await writeFile(join(directory, 'package.json'), JSON.stringify({ type: 'module' }));
    await writeFile(
      join(directory, 'tsconfig.json'),
      JSON.stringify({
        compilerOptions: {
          target: 'ES2023',
          module: 'ESNext',
          moduleResolution: 'Bundler',
          strict: true,
          noEmit: true,
          types: ['react']
        },
        include: ['*.ts']
      })
    );
    await writeFile(
      join(directory, 'contract.ts'),
      `import type { Slots } from '@keeco/client-ui';
declare const slots: Slots;
// @ts-expect-error keyed viewers require a key
slots.register({ name: 'resource.viewer', id: 'invalid' }, async () => () => null);
// @ts-expect-error owner fields are specific to the slot
slots.register({ name: 'project.panel', id: 'invalid' }, async () => (props: { resourceId: string }) => null);
`
    );
    execFileSync(
      process.execPath,
      [join(root, 'node_modules/typescript/bin/tsc'), '-p', join(directory, 'tsconfig.json')],
      { cwd: directory }
    );
    const esbuild = join(root, 'node_modules/esbuild/bin/esbuild');
    execFileSync(
      process.platform === 'win32' ? process.execPath : esbuild,
      [
        ...(process.platform === 'win32' ? [esbuild] : []),
        'client.ts',
        '--bundle',
        '--platform=browser',
        '--format=cjs',
        '--external:react',
        '--external:@keeco/client-ui',
        '--metafile=metadata.json',
        '--outfile=client.js'
      ],
      { cwd: directory }
    );
    const metadata = JSON.parse(await readFile(join(directory, 'metadata.json'), 'utf8'));
    expect(Object.keys(metadata.inputs)).toEqual(['client.ts']);
    const code = await readFile(join(directory, 'client.js'), 'utf8');
    expect(code).not.toMatch(/@keeco\/(shared|plugins)|src\/client/);
    const descriptor: ClientModuleDescriptor = {
      installationId: '01960d4d-6400-7000-8000-000000000081',
      moduleId: 'example-project-panel',
      version: '1.0.0',
      generation: 'one',
      format: 'keeco-client-v1',
      entry: 'client.js',
      assets: [
        {
          path: 'client.js',
          url: '/api/v1/plugins/client-assets/example/client.js',
          integrity: `sha256-${'A'.repeat(43)}=`,
          kind: 'script'
        }
      ],
      dependencies: [],
      external: ['react', '@keeco/client-ui']
    };
    await runtime.ready;
    const loading = runtime.reconcile({ bindings: [], modules: [descriptor] }, 'test-account');
    const script = await vi.waitFor(() => {
      expect(document.querySelector('script')).toBeTruthy();
      return document.querySelector('script')!;
    });
    const current = vi.spyOn(document, 'currentScript', 'get').mockReturnValue(script);
    try {
      const envelope = `window.__ModuleLoader__.load({ id: 'example-project-panel', factory(require) { const module = { exports: {} }; const exports = module.exports; ${code}\nreturn module.exports; } });`;
      new Function('window', envelope)(window);
    } finally {
      current.mockRestore();
    }
    script.dispatchEvent(new Event('load'));
    await loading;
    expect(runtime.clientFailures().size).toBe(0);
    render(
      <UISurfaceProvider value={runtime.registry}>
        <SlotOutlet name="project.panel" owner={{ project: { id: 'project-one', active: true } }} />
      </UISurfaceProvider>
    );
    fireEvent.click(await screen.findByRole('button', { name: 'project-one: 0' }));
    await screen.findByRole('button', { name: 'project-one: 1' });
    const binding = runtime.registry.core.snapshot()[0]!.value;
    await act(async () => {
      await runtime.reconcile({ bindings: [] }, 'test-account');
    });
    expect(binding.signal.aborted).toBe(true);
    expect(screen.queryByRole('button')).toBeNull();
    expect(runtime.registry.core.snapshot()).toEqual([]);
  } finally {
    cleanup();
    await runtime.dispose();
    await rm(directory, { recursive: true, force: true });
  }
});
