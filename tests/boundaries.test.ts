// Persistent architecture-boundary regressions.
//
// Every scenario runs against an isolated throwaway fixture root (built under
// the OS temp dir, never against the real tree), so each guard behaviour is
// pinned independently of repo state. The three cases Codex reproduced on an
// earlier AST-based checker are marked [codex-repro]; they must stay failing
// on the violation side (or clean on the allowance side) forever.
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import type { BoundaryResult } from '../scripts/check-boundaries.mjs';
import { runBoundaryCheck } from '../scripts/check-boundaries.mjs';
import { extractModuleReferences, parseSource } from '../scripts/lib/ast-imports.mjs';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const roots: string[] = [];

/** Create an isolated fixture workspace from a relPath → content map. */
async function fixture(name: string, files: Record<string, string>): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), `keeco-boundaries-${name}-`));
  roots.push(root);
  for (const [rel, content] of Object.entries(files)) {
    await mkdir(dirname(join(root, rel)), { recursive: true });
    await writeFile(join(root, rel), content);
  }
  return root;
}

const manifest = (name: string, deps: Record<string, string> = {}) =>
  `${JSON.stringify({ name, dependencies: deps }, null, 2)}\n`;

it('allows the neutral client UI SDK without allowing it to import product code', async () => {
  const root = await fixture('client-ui-sdk', {
    'package.json': JSON.stringify({ workspaces: ['packages/*'] }),
    'packages/client-ui/package.json': JSON.stringify({
      name: '@keeco/client-ui',
      exports: { '.': { browser: './src/index.ts' } }
    }),
    'packages/client-ui/src/index.ts':
      "import { createContext } from 'react'; export const context = createContext(null);",
    'src/client/components/Slot.ts': "export { context } from '@keeco/client-ui';",
    'packages/plugins/package.json': manifest('@keeco/plugins', { '@keeco/client-ui': '0.1.0' })
  });
  expect(await rendered(root)).toEqual([]);
  await writeFile(
    join(root, 'packages/client-ui/src/index.ts'),
    "export { x } from '../../plugins/src/product';"
  );
  expect((await rendered(root)).some((line) => line.includes('client-ui-boundary'))).toBe(true);
});

async function rendered(root: string): Promise<string[]> {
  const result: BoundaryResult = await runBoundaryCheck(root, { checkKnownViolations: false });
  return result.violations.map((v) => `${v.file}:${v.line}: ${v.rule}: ${v.message}`);
}

it('excludes the packaged iOS carrier while checking its source and other Generated directories', async () => {
  const source = 'export const value = process.env.EXAMPLE;';
  const root = await fixture('native-build-output', {
    'apps/mobile/ios/App/Generated/keeco-trusted-carrier.js': source,
    'apps/mobile/host/carrier.ts': source,
    'apps/mobile/Generated/source.ts': source
  });
  const violations = (await rendered(root)).filter((line) => line.includes('yaml-config'));
  expect(violations).toHaveLength(2);
  expect(violations.some((line) => line.startsWith('apps/mobile/host/carrier.ts:'))).toBe(true);
  expect(violations.some((line) => line.startsWith('apps/mobile/Generated/source.ts:'))).toBe(true);
});

describe('official MCP SDK ownership', () => {
  it.each([
    "import { Client } from '@modelcontextprotocol/client';",
    "export { McpServer } from '@modelcontextprotocol/server';",
    "import type { Transport } from '@modelcontextprotocol/client';",
    "const sdk = import('@modelcontextprotocol/client');",
    "const sdk = require('@modelcontextprotocol/server/stdio');"
  ])('rejects SDK access outside the protocol adapter: %s', async (source) => {
    const root = await fixture('mcp-sdk-import', {
      'apps/api/src/tool.ts': source,
      'packages/example/src/tool.ts': source,
      'packages/protocol-mcp/src/sdk.ts': source,
      'tests/peer.ts': source
    });
    const violations = (await rendered(root)).filter((line) => line.includes('mcp-sdk-boundary'));
    expect(violations).toHaveLength(2);
    expect(violations.some((line) => line.startsWith('apps/api/src/tool.ts:'))).toBe(true);
    expect(violations.some((line) => line.startsWith('packages/example/src/tool.ts:'))).toBe(true);
  });

  it('rejects SDK dependencies in business workspace manifests', async () => {
    const root = await fixture('mcp-sdk-manifest', {
      'package.json': JSON.stringify({ workspaces: ['packages/*', 'apps/*'] }),
      'packages/example/package.json': manifest('@keeco/example', {
        '@modelcontextprotocol/client': '2.3.0'
      }),
      'apps/api/package.json': manifest('@keeco/api', { '@modelcontextprotocol/server': '2.3.0' }),
      'packages/protocol-mcp/package.json': manifest('@keeco/protocol-mcp', {
        '@modelcontextprotocol/client': '2.3.0'
      })
    });
    expect((await rendered(root)).filter((line) => line.includes('mcp-sdk-boundary'))).toHaveLength(
      2
    );
  });
});

// The MCP adapter owns one official SDK; ACP and A2A must follow the same
// ownership rule. Business modules reach a protocol through its adapter's
// contract, while tests may still bind the SDK for independent peers.
describe('official ACP and A2A SDK ownership', () => {
  const owners: Array<[string, string, string, string, string]> = [
    ['a2a', '@a2a-js/sdk', 'packages/protocol-a2a', '@keeco/protocol-a2a', 'a2a-sdk-boundary'],
    [
      'acp',
      '@agentclientprotocol/sdk',
      'packages/protocol-acp',
      '@keeco/protocol-acp',
      'acp-sdk-boundary'
    ]
  ];

  it.each(owners)(
    'rejects %s SDK imports outside the owning adapter',
    async (_label, sdk, ownerDir, _workspace, rule) => {
      const source = `import { Peer } from '${sdk}';`;
      const root = await fixture('protocol-sdk-import', {
        'apps/api/src/tool.ts': source,
        'packages/example/src/tool.ts': source,
        [`${ownerDir}/src/sdk.ts`]: source,
        'tests/peer.ts': source
      });
      const violations = (await rendered(root)).filter((line) => line.includes(rule));
      expect(violations).toHaveLength(2);
      expect(violations.some((line) => line.startsWith('apps/api/src/tool.ts:'))).toBe(true);
      expect(violations.some((line) => line.startsWith('packages/example/src/tool.ts:'))).toBe(
        true
      );
    }
  );

  it.each(owners)(
    'rejects %s SDK manifest dependencies outside the owning adapter',
    async (_label, sdk, ownerDir, workspace, rule) => {
      const root = await fixture('protocol-sdk-manifest', {
        'package.json': JSON.stringify({ workspaces: ['packages/*', 'apps/*'] }),
        'packages/example/package.json': manifest('@keeco/example', { [sdk]: '1.0.0' }),
        'apps/api/package.json': manifest('@keeco/api', { [sdk]: '1.0.0' }),
        [`${ownerDir}/package.json`]: manifest(workspace, { [sdk]: '1.0.0' })
      });
      expect((await rendered(root)).filter((line) => line.includes(rule))).toHaveLength(2);
    }
  );
});

describe('shared browser exports and host configuration', () => {
  it('keeps migrated backend implementations in their owner and rejects a missing owner', async () => {
    const root = await fixture('plugin-owner', {
      'scripts/plugin-ownership.json': JSON.stringify({
        retiredPaths: {
          'apps/api/src/product.ts': 'packages/plugins/src/modules/product/host/service.ts'
        }
      }),
      'apps/api/src/product.ts': "export * from '@keeco/plugins/product';"
    });
    const hits = await rendered(root);
    expect(hits.some((line) => line.includes('plugin-owner-location'))).toBe(true);
    expect(hits.some((line) => line.includes('plugin-owner-target'))).toBe(true);
  });
  it.each([
    "import type { Host } from '@keeco/execution-plane';",
    "export { Host } from '../../../../execution-plane/src/index.js';",
    "const host = import('@keeco/execution-plane');"
  ])('requires explicit ports instead of importing the execution host: %s', async (source) => {
    const root = await fixture('plugin-host-port', {
      'packages/plugins/src/modules/product/service.ts': source,
      'packages/execution-plane/src/index.ts': 'export class Host {}'
    });
    expect((await rendered(root)).some((line) => line.includes('plugin-host-dependency'))).toBe(
      true
    );
  });
  it('guards product identity in generic installation controls', async () => {
    const root = await fixture('plugin-management-owner', {
      'src/client/app/pages/StandardPluginManagement.tsx':
        "const special = row.packageKey === 'example';",
      'src/client/app/plugins/catalog/managementContributions.ts':
        "export { special } from '@keeco/plugins/example/client';"
    });
    expect(
      (await rendered(root)).filter((line) => line.includes('plugin-detail-owner'))
    ).toHaveLength(1);
  });
  it.each([
    "import { Control } from '../components/Control';",
    "export { Control } from '../components/Control';",
    "import type { ControlProps } from '../components/Control';"
  ])('keeps shared infrastructure independent of components: %s', async (source) => {
    const root = await fixture('shared-component-owner', {
      'src/client/shared/view.ts': source,
      'src/client/components/Control.ts':
        'export const Control = () => null; export type ControlProps = {};'
    });
    expect(
      (await rendered(root)).some((line) => line.includes('shared-component-dependency'))
    ).toBe(true);
  });
  it('keeps plugin browser implementations out of the shared catalog detail renderer', async () => {
    const root = await fixture('plugin-detail-owner', {
      'src/client/app/pages/PluginLibraryRecord.tsx':
        "export { Page } from '@keeco/plugins/example/client';",
      'src/client/app/plugins/catalog/bundledDetail.ts':
        "export { Page } from '@keeco/plugins/example/client';"
    });
    const hits = (await rendered(root)).filter((line) => line.includes('plugin-detail-owner'));
    expect(hits).toHaveLength(1);
    expect(hits[0]).toContain('src/client/app/pages/PluginLibraryRecord.tsx');
  });
  it('rejects hardcoded product identity checks while allowing capability checks in a detail view', async () => {
    const root = await fixture('plugin-detail-identity', {
      'src/client/app/pages/PluginLibraryRecord.tsx':
        "const custom = pkg?.builtin === 'example'; const declared = pkg.purpose === 'agents';",
      'src/client/app/pages/plugin-resources/ResourceInstallActions.tsx':
        "const custom = detail.brandKey === 'example';",
      'src/client/app/plugins/catalog/PluginProductDetail.tsx':
        "const title = doc.packageKey === 'example' ? 'example' : '';"
    });
    const hits = (await rendered(root)).filter((line) => line.includes('plugin-detail-owner'));
    expect(hits).toHaveLength(3);
  });
  it('checks platform clients loaded by glob and rejects product branches in shared mobile and session code', async () => {
    const root = await fixture('system-owners', {
      'apps/mobile/host/trusted-device-bundles.ts': "const active = domain === 'android-health';",
      'apps/api/src/desktop-file-plugins.ts': "const active = domain === 'windows-files';",
      'src/client/app/pages/pluginDirectory.ts': "const plugins = ['linux-share'];",
      'src/client/app/mobileSystemEntry.ts': "const camera = '@keeco/plugins/ios-camera';",
      'packages/plugins/src/modules/system-shared/discovery/plan.ts':
        "import '../../system/android/health/device.js';",
      'packages/plugins/src/modules/system/ios/health/device.ts':
        "import '../../android/health/device.js';",
      'src/client/app/pages/capabilities/MobilePluginDetail.tsx':
        "const custom = pkg.hostKey === 'ios-calendar';",
      'src/client/app/pages/capabilities/MobileDeviceAccess.tsx':
        "const custom = pkg.packageKey === 'example';",
      'src/client/app/session/RunTree.tsx': "const extra = tool === 'device.health.summary';",
      'packages/plugins/src/modules/system/android/health/client/settings.tsx':
        "import { readFile } from 'node:fs';",
      'packages/plugins/src/modules/system/android/health/device.ts':
        "const read = 'device.health.summary';"
    });
    const hits = await rendered(root);
    expect(hits.filter((line) => line.includes('system-plugin-owner'))).toHaveLength(5);
    expect(hits.filter((line) => line.includes('system-plugin-dependency'))).toHaveLength(2);
    expect(hits.filter((line) => line.includes('plugin-detail-owner'))).toHaveLength(2);
    expect(
      hits.some(
        (line) => line.includes('health/client/settings.tsx') && line.includes('client-browser')
      )
    ).toBe(true);
  });
  it('rejects recreating retired implementations or forwarding modules', async () => {
    const root = await fixture('retired-client-owner', {
      'scripts/client-ownership.json': JSON.stringify({
        retiredPaths: {
          'src/client/app/Office.ts': 'packages/plugins/src/modules/office/client/Office.ts'
        }
      }),
      'src/client/app/Office.ts': 'export const Office = () => null;',
      'packages/plugins/src/modules/office/client/Office.ts': 'export const Office = () => null;'
    });
    expect((await rendered(root)).some((line) => line.includes('client-owner-location'))).toBe(
      true
    );
  });
  it.each([
    "import type { Model } from '../../../packages/plugins/src/modules/example/client/model';",
    "export { Model } from '../../../packages/plugins/src/modules/example/client/model';"
  ])('keeps shared infrastructure independent of plugin business: %s', async (source) => {
    const root = await fixture('shared-plugin-owner', {
      'src/client/shared/model.ts': source,
      'packages/plugins/src/modules/example/client/model.ts': 'export class Model {}'
    });
    expect((await rendered(root)).some((line) => line.includes('shared-plugin-business'))).toBe(
      true
    );
  });
  it.each(['agent', 'authoring', 'connections', 'office'])(
    'keeps migrated %s implementations with their plugin owner',
    async (domain) => {
      const root = await fixture('plugin-client-owner', {
        [`src/client/features/${domain}/View.ts`]: 'export const View = () => null;',
        'src/client/app/plugins/catalog/Catalog.ts': 'export const Catalog = () => null;'
      });
      const violations = (await rendered(root)).filter((line) =>
        line.includes('plugin-client-owner')
      );
      expect(violations).toHaveLength(1);
      expect(violations[0]).toContain(`features/${domain}/View.ts`);
    }
  );
  it('checks standalone feature modules as browser production roots', async () => {
    const root = await fixture('feature-browser-root', {
      'src/client/features/example/unsafe.ts': "import 'node:fs';",
      'src/client/features/example/unsafe-id.ts': 'export const id = crypto.randomUUID();'
    });
    const violations = await rendered(root);
    expect(violations.some((line) => line.includes('client-browser'))).toBe(true);
    expect(violations.some((line) => line.includes('client-uuid'))).toBe(true);
  });

  it.each([
    "import type { View } from '../../features/example/view';",
    "export type { View } from '@keeco/features/example/view';"
  ])('keeps shared contracts independent of features: %s', async (source) => {
    const root = await fixture('shared-feature-contract', {
      'src/client/tsconfig.json': JSON.stringify({
        compilerOptions: { paths: { '@keeco/features/*': ['./features/*'] } }
      }),
      'src/client/features/example/view.ts': 'export interface View { title: string }',
      'src/client/shared/api/contracts.ts': source,
      'src/client/shared/api/contracts.test.ts': source
    });
    const violations = (await rendered(root)).filter((line) =>
      line.includes('client-shared-feature')
    );
    expect(violations).toHaveLength(1);
    expect(violations[0]).toContain('shared/api/contracts.ts');
  });

  const browserManifest = (name: string, entry = './src/client/index.ts') =>
    JSON.stringify({
      name,
      exports: { './client': { browser: entry, import: entry } }
    });
  it('keeps console routes and pages private to their plugin while allowing shared UI', async () => {
    const modules = 'packages/plugins/src/modules';
    const root = await fixture('console-owner', {
      'src/client/admin/pages/Old.ts': 'export const Old = 1;',
      'src/client/admin/routes.ts': `
        import '../../../packages/plugins/src/modules/platform-console/client/routes';
        import '../../../packages/plugins/src/modules/tenant-console/client/pages/Users';
      `,
      [`${modules}/platform-console/client/routes.ts`]: `
        import '../../console-ui/client/Layout';
        import '../../tenant-console/client/pages/Users';
        import './pages/Settings';
      `,
      [`${modules}/platform-console/client/pages/Settings.ts`]: 'export const Settings = 1;',
      [`${modules}/tenant-console/client/pages/Users.ts`]: 'export const Users = 1;',
      [`${modules}/console-ui/client/Layout.ts`]: "import '../../platform-console/client/routes';"
    });
    const { violations } = await runBoundaryCheck(root, { checkKnownViolations: false });
    const blocked = violations
      .filter((violation) => violation.rule === 'console-owner')
      .map(({ file, line }) => `${file}:${line}`);
    expect(blocked.sort()).toEqual([
      `${modules}/console-ui/client/Layout.ts:1`,
      `${modules}/platform-console/client/routes.ts:3`,
      'src/client/admin/pages/Old.ts:0',
      'src/client/admin/routes.ts:2',
      'src/client/admin/routes.ts:3'
    ]);
  });
  it('keeps browser plugin implementations independent of application pages', async () => {
    const root = await fixture('plugin-browser-page', {
      'packages/plugin/package.json': browserManifest('@keeco/plugin'),
      'packages/plugin/src/client/index.ts':
        "export { View } from '../../../../src/client/app/View';",
      'src/client/app/View.ts': 'export const View = () => null;'
    });
    expect((await rendered(root)).some((line) => line.includes('plugin-browser-page'))).toBe(true);
  });
  it.each([
    "import { View } from '../../features/plugins/View';",
    "export { View } from '../../features/plugins/View';",
    "import type { View } from '../../features/plugins/View';"
  ])('keeps reusable components independent of application features: %s', async (source) => {
    const root = await fixture('component-feature', {
      'src/client/components/advanced/Reader.ts': source,
      'src/client/features/plugins/View.ts': 'export type View = string;'
    });
    expect(
      (await rendered(root)).some((line) => line.includes('component-business-dependency'))
    ).toBe(true);
  });
  it('requires each recorded canonical owner to exist', async () => {
    const root = await fixture('missing-client-owner', {
      'scripts/client-ownership.json': JSON.stringify({
        retiredPaths: {
          'src/client/app/Office.ts': 'packages/plugins/src/modules/office/client/Office.ts'
        }
      })
    });
    expect((await rendered(root)).some((line) => line.includes('client-owner-target'))).toBe(true);
  });
  it('keeps general rendering primitives independent of plugin browser entries', async () => {
    const root = await fixture('component-plugin', {
      'packages/plugin/package.json': browserManifest('@keeco/plugin'),
      'packages/plugin/src/client/index.ts': 'export const highlight = () => null;',
      'src/client/components/advanced/Reader.ts':
        "import { highlight } from '@keeco/plugin/client';"
    });
    expect(
      (await rendered(root)).some((line) => line.includes('component-business-dependency'))
    ).toBe(true);
  });
  it('checks explicit browser exports while leaving backend entry points closed', async () => {
    const root = await fixture('browser-exports', {
      'packages/plugin/package.json': browserManifest('@keeco/plugin'),
      'packages/plugin/src/client/index.ts': "export { value } from './helper.js';",
      'packages/plugin/src/client/helper.ts': "export const value = 'portable';",
      'packages/plugin/src/index.ts': "import 'node:fs';",
      'src/client/package.json': manifest('@keeco/client', { '@keeco/plugin': '0.1.0' }),
      'src/client/app/main.ts': "import '@keeco/plugin/client';"
    });
    expect(await rendered(root)).toEqual([]);
    await writeFile(join(root, 'src/client/app/main.ts'), "import '@keeco/plugin';");
    expect((await rendered(root)).join('\n')).toContain('client-browser');
  });
  it.each([
    "import 'node:fs';",
    "import 'electron';",
    "import '@keeco/storage';",
    'export const next = () => crypto.randomUUID();',
    "import '../server.js';"
  ])('checks the complete exported plugin closure: %s', async (source) => {
    const root = await fixture('browser-closure', {
      'packages/plugin/package.json': browserManifest('@keeco/plugin'),
      'packages/plugin/src/client/index.ts': "export * from './helper.js';",
      'packages/plugin/src/client/helper.ts': source,
      'packages/plugin/src/server.ts': 'export {};',
      'packages/storage/package.json': manifest('@keeco/storage')
    });
    expect((await rendered(root)).some((line) => /client-(browser|uuid)/.test(line))).toBe(true);
  });
  it('rejects browser exports outside their source ownership', async () => {
    const root = await fixture('browser-escape', {
      'packages/plugin/package.json': browserManifest(
        '@keeco/plugin',
        '../../apps/api/src/index.ts'
      ),
      'apps/api/src/index.ts': 'export {};'
    });
    expect((await rendered(root)).join('\n')).toContain('invalid browser source export');
  });
  it('recognizes UUID validation without exempting UUID generation', async () => {
    const root = await fixture('uuid-validation', {
      'src/client/shared/contract.ts':
        "import {z as schema} from 'zod'; export const id = schema.uuidv7();",
      'src/client/app/unsafe.ts': 'const z = crypto; export const id = z.randomUUID();'
    });
    const violations = await rendered(root);
    expect(violations).toHaveLength(1);
    expect(violations[0]).toContain('unsafe.ts');
  });
  it.each(['process.env.HOME', "process['env']['PATH']", 'process.env.GIT_CONFIG_NOSYSTEM'])(
    'allows static host process input: %s',
    async (source) => {
      expect(
        await rendered(
          await fixture('host-env', { 'packages/host/src/index.ts': `const x = ${source};` })
        )
      ).toEqual([]);
    }
  );
  it('limits the desktop MCP credential to the client process launched by its owner', async () => {
    const bridge = 'apps/api/src/mcp-desktop-stdio.ts';
    const service = 'apps/api/src/service.ts';
    const root = await fixture('mcp-env', {
      [bridge]: 'const token = process.env.KEECO_MCP_TOKEN;',
      [service]: 'const token = process.env.KEECO_MCP_TOKEN;'
    });
    const violations = (await rendered(root)).filter((line) => line.includes('yaml-config'));
    expect(violations).toHaveLength(1);
    expect(violations[0]).toContain(service);
    await writeFile(join(root, bridge), 'const token = process.env.API_KEY;');
    expect((await rendered(root)).join('\n')).toContain(bridge + ':0: yaml-config');
  });
  it('limits graphical session keys to static reads by the desktop share driver', async () => {
    const driver = 'apps/desktop/src/system-share.ts';
    const service = 'apps/api/src/service.ts';
    const read = 'const session = [process.env.DISPLAY, process.env.DBUS_SESSION_BUS_ADDRESS];';
    const root = await fixture('linux-share-session', { [driver]: read, [service]: read });
    const violations = (await rendered(root)).filter((line) => line.includes('yaml-config'));
    expect(violations).toHaveLength(1);
    expect(violations[0]).toContain(service);
    for (const source of [
      'process.env.KEECO_MCP_TOKEN',
      'process.env[key]',
      'process.env.DISPLAY = "other"',
      'const env = { ...process.env }'
    ]) {
      await writeFile(join(root, driver), source);
      expect((await rendered(root)).join('\n')).toContain(driver + ':0: yaml-config');
    }
  });
  it.each([
    'process.env.API_KEY',
    "process['env']['HTTP_PROXY']",
    'process.env[key]',
    'const env = process.env',
    'const {env} = process',
    'process.env.HOME = "overridden"',
    "import p from 'node:process'; p.env.SECRET",
    "import {env} from 'node:process'",
    'import.meta.env.MODE'
  ])('rejects ambient business configuration and dynamic access: %s', async (source) => {
    expect(
      (
        await rendered(await fixture('business-env', { 'packages/host/src/index.ts': source }))
      ).join('\n')
    ).toContain('yaml-config');
  });
  it('allows host protocol contracts but rejects business imports and relative escapes', async () => {
    const root = await fixture('host-contracts', {
      'packages/contracts/package.json': manifest('@keeco/contracts'),
      'packages/contracts/src/index.ts': 'export {};',
      'apps/api/src/host-key-provider.ts': "import '@keeco/contracts'; import 'node:net';"
    });
    expect(await rendered(root)).toEqual([]);
    for (const source of [
      "import '@keeco/storage';",
      "import './business.js';",
      "import 'electron';"
    ]) {
      await writeFile(join(root, 'apps/api/src/host-key-provider.ts'), source);
      expect((await rendered(root)).join('\n')).toContain('host-key-provider');
    }
  });
  it.each([
    ['2.4.0', '@noble/hashes/sha2.js', true],
    ['^2.4.0', '@noble/hashes/sha2.js', false],
    ['2.4.0', '@noble/hashes/utils.js', false]
  ])('pins the reviewed portable hash entry %s %s', async (version, spec, allowed) => {
    const root = await fixture('contracts-hash', {
      'packages/contracts/package.json': manifest('@keeco/contracts', {
        '@noble/hashes': String(version)
      }),
      'packages/contracts/src/hash.ts': `import '${spec}';`
    });
    expect((await rendered(root)).length === 0).toBe(allowed);
  });
});

describe('boundary guard regressions', () => {
  it('keeps grouped development packages in the workspace dependency boundary', async () => {
    const root = await fixture('development-runtime', {
      'packages/plugins/src/modules/authoring/agent-creator/package.json': manifest(
        '@keeco/agent-creator',
        {
          '@keeco/api': '0.1.0'
        }
      ),
      'packages/plugins/src/modules/authoring/agent-creator/src/index.ts': "import '@keeco/api';",
      'apps/api/package.json': manifest('@keeco/api'),
      'apps/api/src/index.ts': 'export {};'
    });
    expect(
      (await runBoundaryCheck(root, { checkKnownViolations: false })).violations
    ).toContainEqual(
      expect.objectContaining({
        rule: 'pkg-imports-app',
        file: 'packages/plugins/src/modules/authoring/agent-creator/src/index.ts'
      })
    );
  });
  it('keeps memory isolated from the execution engine after moving its implementation into builtin', async () => {
    const root = await fixture('builtin-memory-boundary', {
      'packages/plugins/package.json': manifest('@keeco/plugins', { '@keeco/memory': '0.1.0' }),
      'packages/plugins/src/modules/memory/engine/package.json': manifest('@keeco/memory', {
        '@keeco/agent-runtime': '0.1.0'
      }),
      'packages/plugins/src/modules/memory/engine/src/index.ts':
        "import '../../../../../../agent-runtime/src/index.js';",
      'packages/agent-runtime/package.json': manifest('@keeco/agent-runtime'),
      'packages/agent-runtime/src/index.ts': 'export {};'
    });
    expect(
      (await runBoundaryCheck(root, { checkKnownViolations: false })).violations
    ).toContainEqual(expect.objectContaining({ rule: 'agent-component-separation' }));
  });
  it.each([
    'export const next = () => crypto.randomUUID();',
    'const { randomUUID: next } = crypto; export { next };',
    'export const next = () => globalThis.crypto["randomUUID"]();',
    "import { v7 as next } from 'uuid'; export { next };",
    "export { v4 as next } from 'uuid';",
    'export function generateUUID() { return "custom"; }'
  ])('rejects frontend UUID generators: %s', async (source) => {
    const root = await fixture('client-uuid', {
      'src/client/app/main.ts': source
    });
    expect(
      (await runBoundaryCheck(root, { checkKnownViolations: false })).violations
    ).toContainEqual(expect.objectContaining({ rule: 'client-uuid' }));
  });
  it('checks UUID generators in transitive helpers but allows tests and request tokens', async () => {
    const root = await fixture('client-uuid-closure', {
      'src/client/app/main.ts': "import { next } from '../helpers/identity'; export { next };",
      'src/client/helpers/identity.ts': 'export const next = () => crypto.randomUUID();',
      'src/client/app/token.ts':
        'export const token = () => crypto.getRandomValues(new Uint8Array(16));',
      'src/client/app/identity.test.ts': 'export const fixture = crypto.randomUUID();'
    });
    const violations = (
      await runBoundaryCheck(root, { checkKnownViolations: false })
    ).violations.filter((v) => v.rule === 'client-uuid');
    expect(violations.map((v) => v.file)).toEqual(['src/client/helpers/identity.ts']);
  });
  it.each(['import', 'import type', 'export type'])(
    'rejects transitive engine dependencies through %s in replaceable model components',
    async (form) => {
      const root = await fixture('agent-separation', {
        'packages/model-gateway/package.json': manifest('@keeco/model-gateway'),
        'packages/model-gateway/src/index.ts': `${form} { RuntimeFact } from '../../helper/src/index.js';`,
        'packages/helper/package.json': manifest('@keeco/helper'),
        'packages/helper/src/index.ts':
          "export type { RuntimeFact } from '../../agent-runtime/src/index.js';",
        'packages/agent-runtime/package.json': manifest('@keeco/agent-runtime'),
        'packages/agent-runtime/src/index.ts': 'export interface RuntimeFact { id: string }'
      });
      expect(
        (await runBoundaryCheck(root, { checkKnownViolations: false })).violations
      ).toContainEqual(expect.objectContaining({ rule: 'agent-component-separation' }));
    }
  );
  it('permits components to share neutral model/context contracts without importing the engine', async () => {
    const root = await fixture('agent-neutral-contracts', {
      'packages/model-gateway/package.json': manifest('@keeco/model-gateway'),
      'packages/model-gateway/src/index.ts':
        "import type { ModelClient } from '../../agent-protocol/src/index.js'; export type Client = ModelClient;",
      'packages/agent-context/package.json': manifest('@keeco/agent-context'),
      'packages/agent-context/src/index.ts':
        "export type { ModelClient } from '../../agent-protocol/src/index.js';",
      'packages/agent-protocol/package.json': manifest('@keeco/agent-protocol'),
      'packages/agent-protocol/src/index.ts': 'export interface ModelClient { id: string }'
    });
    expect(
      (await runBoundaryCheck(root, { checkKnownViolations: false })).violations.filter(
        (v) => v.rule === 'agent-component-separation'
      )
    ).toEqual([]);
  });
  it('rejects retired product declarations, routes, writers and imports', async () => {
    const root = await fixture('retired-session-product', {
      'packages/product/src/owner.ts': 'export class AssistantSessionService {}',
      'apps/api/src/writer.ts':
        'export const sql = "INSERT INTO assistant_inputs (id) VALUES ($1)";',
      'src/client/app/routes.tsx': 'export const route = { path: "/assistant" };',
      'src/client/app/session/assistant.css': '.assistant-root { color: red; }',
      'packages/contracts/src/index.ts': 'export * from "./assistant-session.js";',
      'packages/contracts/src/assistant-session.ts': 'export const obsolete = 1;',
      'src/client/app/session/presentation.css': '.assistant-message { color: red; }',
      'src/client/app/session/mode.ts': 'export const identity = { mode: "assistant" };'
    });
    const result = await runBoundaryCheck(root, { checkKnownViolations: false });
    for (const file of [
      'packages/product/src/owner.ts',
      'apps/api/src/writer.ts',
      'src/client/app/routes.tsx',
      'packages/contracts/src/index.ts',
      'packages/contracts/src/assistant-session.ts',
      'src/client/app/session/assistant.css',
      'src/client/app/session/presentation.css',
      'src/client/app/session/mode.ts'
    ])
      expect(
        result.violations.some((entry) => entry.file === file && entry.rule === 'session-identity')
      ).toBe(true);
  });

  it('preserves standard model roles and explicit immutable migration sources', async () => {
    const root = await fixture('session-protocol-history', {
      'packages/model/src/protocol.ts': 'export interface AssistantMessage { role: "assistant" }',
      'packages/plugins/src/modules/sessions/service/src/history.ts':
        'export const sourceKinds = ["assistant"]; export const sql = "SELECT id FROM assistant_inputs";',
      'src/client/app/session/draft.ts':
        'const oldKey = "keeco.assistant.draft"; export const currentKey = "keeco.session.draft";'
    });
    expect(
      (await runBoundaryCheck(root, { checkKnownViolations: false })).violations.filter(
        (entry) => entry.rule === 'session-identity'
      )
    ).toEqual([]);
  });

  it('prevents abandoned work-item writers and product surfaces from returning', async () => {
    const root = await fixture('retired-work-items', {
      'packages/plugins/src/modules/sessions/service/src/work.ts':
        'export const sql = "INSERT INTO session_work_items (id) VALUES ($1)";',
      'apps/api/src/work.ts': 'export function registerCollaborationWorkRoutes() {}',
      'apps/api/src/legacy-work.ts':
        'export { CollaborationWorkService } from "@keeco/collaboration";',
      'apps/api/src/relative-work.ts':
        'export * from "../../../packages/collaboration/src/work.js";',
      'src/client/app/work.ts': 'export class SessionWorkItemPage {}',
      'packages/execution-plane/src/work.ts':
        'export const sql = "UPDATE collaboration_work SET record=$1";'
    });
    const violations = (
      await runBoundaryCheck(root, { checkKnownViolations: false })
    ).violations.filter((v) => v.rule === 'retired-work-items');
    expect(violations.map((v) => v.file).sort()).toEqual([
      'apps/api/src/legacy-work.ts',
      'apps/api/src/relative-work.ts',
      'apps/api/src/work.ts',
      'packages/execution-plane/src/work.ts',
      'packages/plugins/src/modules/sessions/service/src/work.ts',
      'src/client/app/work.ts'
    ]);
  });

  it('blocks retired Matter packages and historical fixture imports from production', async () => {
    const root = await fixture('retired-matter', {
      'apps/api/src/matter.ts': 'export * from "@keeco/matter";',
      'packages/execution-plane/src/old.ts':
        'export * from "../../../tests/helpers/retired-matter/service.js";',
      'tests/helpers/retired-matter/service.ts': 'export const historical=true;'
    });
    expect(
      (await runBoundaryCheck(root, { checkKnownViolations: false })).violations
        .filter((v) => v.rule === 'retired-work-items')
        .map((v) => v.file)
        .sort()
    ).toEqual(['apps/api/src/matter.ts', 'packages/execution-plane/src/old.ts']);
  });

  it('preserves work-item audit reads, purge and immutable historical fixtures', async () => {
    const root = await fixture('historical-work-items', {
      'tests/helpers/retired-collaboration/pg.ts':
        'export const sql = "INSERT INTO collaboration_work (id) VALUES ($1)";',
      'packages/identity/src/purge.ts':
        'export const sql = "DELETE FROM collaboration_work WHERE id=$1";',
      'packages/plugins/src/modules/sessions/service/src/history.ts':
        'export const sql = "SELECT id FROM session_work_items";',
      'migrations/0164_unified_sessions.sql': 'CREATE TABLE session_work_items (id text);'
    });
    expect(
      (await runBoundaryCheck(root, { checkKnownViolations: false })).violations.filter(
        (v) => v.rule === 'retired-work-items'
      )
    ).toEqual([]);
  });

  it('clean fixture produces zero violations', async () => {
    const root = await fixture('clean', {
      'packages/contracts/package.json': manifest('@keeco/contracts', { zod: '^3' }),
      'packages/contracts/src/index.ts':
        "import { z } from 'zod';\nexport const sessionContract = z.object({ token: z.string() });\n",
      'src/client/package.json': manifest('@keeco/client', {
        '@keeco/contracts': 'workspace:*'
      }),
      'src/client/app/main.tsx':
        "import { sessionContract } from '@keeco/contracts';\nexport const parsed = sessionContract;\n"
    });
    expect(await rendered(root)).toEqual([]);
  });

  it('allows the reviewed root export of the exact A2UI Zod 3 alias', async () => {
    const root = await fixture('a2ui-zod', {
      'packages/contracts/package.json': manifest('@keeco/contracts', {
        zod: '^4',
        'zod-a2ui': 'file:../../vendor/zod-3.25.76-keeco.1'
      }),
      'packages/contracts/src/session-a2ui.ts':
        "import { z } from 'zod-a2ui'; export const schema = z.string();"
    });
    expect(await rendered(root)).toEqual([]);
  });

  it.each(['npm:pg@8.0.0', 'npm:zod@3.25.75', 'npm:zod@^3.25.76'])(
    'rejects an A2UI alias whose dependency identity changed to %s',
    async (identity) => {
      const root = await fixture('a2ui-alias-drift', {
        'packages/contracts/package.json': manifest('@keeco/contracts', { 'zod-a2ui': identity }),
        'packages/contracts/src/session-a2ui.ts': "import { z } from 'zod-a2ui'; export { z };"
      });
      const result = await runBoundaryCheck(root, { checkKnownViolations: false });
      expect(result.violations.map((entry) => entry.rule)).toEqual(
        expect.arrayContaining(['contracts-browser', 'manifest-closure'])
      );
    }
  );

  it('does not extend the reviewed alias allowance to unreviewed subpaths', async () => {
    const root = await fixture('a2ui-alias-subpath', {
      'packages/contracts/package.json': manifest('@keeco/contracts', {
        'zod-a2ui': 'file:../../vendor/zod-3.25.76-keeco.1'
      }),
      'packages/contracts/src/session-a2ui.ts': "export * from 'zod-a2ui/v4';"
    });
    expect((await runBoundaryCheck(root, { checkKnownViolations: false })).violations).toEqual([
      expect.objectContaining({ rule: 'contracts-browser' })
    ]);
  });

  // [codex-repro 1] contracts re-exporting a sibling package must be caught by
  // closure analysis, not just by bare workspace names — and the sibling's
  // transitive Node dependency is a violation with the chain that reached it.
  it('contracts re-export escaping the package plus transitive node:fs is flagged', async () => {
    const root = await fixture('contracts-escape', {
      'packages/contracts/package.json': manifest('@keeco/contracts', { zod: '^3' }),
      'packages/contracts/src/index.ts':
        "export * from '../../storage/src/index.js';\nimport type { Stored } from '../../storage/src/index.js';\nexport type S = Stored;\n",
      'packages/storage/package.json': manifest('@keeco/storage'),
      'packages/storage/src/index.ts':
        "import { readFile } from 'node:fs';\nexport const read = readFile;\n"
    });
    const lines = await rendered(root);
    expect(
      lines.some((line) =>
        line.includes(
          'contracts-browser: contracts closure escapes to packages/storage/src/index.ts via export-from'
        )
      )
    ).toBe(true);
    expect(
      lines.some(
        (line) =>
          line.includes('contracts must be browser-safe: import "node:fs"') &&
          line.includes('(via packages/contracts/src/index.ts:1)')
      )
    ).toBe(true);
  });

  // [codex-repro 2] a browser file importing backend code by relative path must
  // get the same backend rules applied to the resolved target.
  it('client relative import into apps/api plus transitive node:fs is flagged', async () => {
    const root = await fixture('client-escape', {
      'src/client/app/main.tsx':
        "import { internal } from '../../../apps/api/src/internal.js';\nexport const value = internal;\n",
      'apps/api/src/internal.ts':
        "import { readFile } from 'node:fs';\nexport const internal = readFile;\n"
    });
    const lines = await rendered(root);
    expect(
      lines.some((line) =>
        line.includes('client-browser: browser code imports backend file apps/api/src/internal.ts')
      )
    ).toBe(true);
    expect(
      lines.some(
        (line) =>
          line.includes('browser runtime closure must stay browser-safe: import "node:fs"') &&
          line.includes('(reached from production via src/client/app/main.tsx:1)')
      )
    ).toBe(true);
  });

  // [codex-repro 3] @keeco/contracts is the browser-safe public contract
  // package: legal frontend consumption (source AND manifest) must be allowed,
  // with safety guaranteed by the contracts closure check, not by banning use.
  it('client consuming @keeco/contracts in source and manifest is legal', async () => {
    const root = await fixture('contracts-legal', {
      'packages/contracts/package.json': manifest('@keeco/contracts', { zod: '^3' }),
      'packages/contracts/src/index.ts':
        "import { z } from 'zod';\nexport const contract = z.object({ ok: z.boolean() });\n",
      'src/client/package.json': manifest('@keeco/client', {
        '@keeco/contracts': 'workspace:*'
      }),
      'src/client/shared/api/endpoints.ts':
        "import { contract } from '@keeco/contracts';\nexport const check = contract;\n"
    });
    expect(await rendered(root)).toEqual([]);
  });

  it('tsconfig alias escaping to backend is flagged; intra-client alias is clean', async () => {
    const root = await fixture('alias', {
      'src/client/tsconfig.json': JSON.stringify({
        compilerOptions: {
          baseUrl: '.',
          paths: {
            '@backend/*': ['../../apps/api/src/*'],
            '@keeco/shared/*': ['shared/*']
          }
        }
      }),
      'src/client/app/page.tsx':
        "import { internal } from '@backend/internal.js';\nexport const v = internal;\n",
      'src/client/app/ok.tsx':
        "import { helper } from '@keeco/shared/api/helper.js';\nexport const h = helper;\n",
      'src/client/shared/api/helper.ts': 'export const helper = 1;\n',
      'apps/api/src/internal.ts':
        "import { readFile } from 'node:fs';\nexport const internal = readFile;\n"
    });
    const lines = await rendered(root);
    expect(
      lines.some((line) =>
        line.includes(
          'client-browser: browser code imports backend file apps/api/src/internal.ts via import "@backend/internal.js"'
        )
      )
    ).toBe(true);
    // the legal intra-client alias must not be reported
    expect(lines.some((line) => line.includes('src/client/shared/api/helper.ts'))).toBe(false);
  });

  it('dynamic import literal escaping contracts is flagged', async () => {
    const root = await fixture('dynamic-escape', {
      'packages/contracts/package.json': manifest('@keeco/contracts', { zod: '^3' }),
      'packages/contracts/src/index.ts':
        "const storage = await import('../../storage/src/index.js');\nexport const s = storage;\n",
      'packages/storage/package.json': manifest('@keeco/storage'),
      'packages/storage/src/index.ts': 'export const read = 1;\n'
    });
    const lines = await rendered(root);
    expect(
      lines.some((line) =>
        line.includes(
          'contracts closure escapes to packages/storage/src/index.ts via dynamic-import'
        )
      )
    ).toBe(true);
  });

  it('import-equals to legacy RPC is flagged as legacy-backend-dep', async () => {
    const root = await fixture('import-equals', {
      'packages/peer/package.json': manifest('@keeco/peer'),
      'packages/peer/src/index.ts':
        "import legacy = require('@tlaic/legacy-rpc');\nexport const client = legacy;\n"
    });
    const lines = await rendered(root);
    expect(
      lines.some((line) =>
        line.includes(
          'legacy-backend-dep: legacy Go backend / RPC client dependency "@tlaic/legacy-rpc" (import-equals)'
        )
      )
    ).toBe(true);
  });

  it('type-position import(...) escaping contracts is flagged', async () => {
    const root = await fixture('import-type', {
      'packages/contracts/package.json': manifest('@keeco/contracts', { zod: '^3' }),
      'packages/contracts/src/index.ts':
        "export type Stored = import('../../storage/src/index.js').Stored;\n",
      'packages/storage/package.json': manifest('@keeco/storage'),
      'packages/storage/src/index.ts': 'export type Stored = { a: 1 };\n'
    });
    const lines = await rendered(root);
    expect(
      lines.some((line) =>
        line.includes('contracts closure escapes to packages/storage/src/index.ts via import-type')
      )
    ).toBe(true);
  });

  it('a newly added workspace package referencing apps is flagged', async () => {
    const root = await fixture('new-workspace', {
      'apps/api/package.json': manifest('@keeco/api'),
      'apps/api/src/index.ts': 'export const handler = 1;\n',
      'packages/newthing/package.json': manifest('@keeco/newthing'),
      'packages/newthing/src/index.ts': "export const load = () => import('@keeco/api');\n"
    });
    const lines = await rendered(root);
    expect(
      lines.some((line) =>
        line.includes('pkg-imports-app: package references app via dynamic-import "@keeco/api"')
      )
    ).toBe(true);
  });

  // A helper living under a test directory is not a browser entry, but once
  // production code imports it, it joins the production closure — directory
  // placement alone exempts nothing.
  it('production reaching a test-dir Node helper is flagged with the chain', async () => {
    const root = await fixture('test-helper', {
      'src/client/app/prod.tsx':
        "import { helper } from './__tests__/nodeHelper.js';\nexport const use = helper;\n",
      'src/client/app/__tests__/nodeHelper.ts':
        "import { readFileSync } from 'node:fs';\nexport const helper = () => readFileSync;\n"
    });
    const lines = await rendered(root);
    expect(
      lines.some(
        (line) =>
          line.includes('browser runtime closure must stay browser-safe: import "node:fs"') &&
          line.includes('(reached from production via src/client/app/prod.tsx:1)')
      )
    ).toBe(true);
  });

  it('extractModuleReferences covers every import form exactly once', () => {
    const sf = parseSource(
      'forms.ts',
      [
        "import { a } from 'mod-a';",
        "import type { T } from 'mod-b';",
        "import 'mod-side-effect';",
        "export { b } from 'mod-c';",
        "export * from 'mod-d';",
        "export * as ns from 'mod-e';",
        "const dyn = await import('mod-f');",
        "const req = require('mod-g');",
        "import eq = require('mod-h');",
        "export type Q = import('mod-i').Q;",
        'const opaque = await import(buildName());',
        'void a; void b; void dyn; void req; void eq; void opaque;'
      ].join('\n')
    );
    const refs = extractModuleReferences(sf);
    const byKind = new Map<string, number>();
    for (const ref of refs) byKind.set(ref.kind, (byKind.get(ref.kind) ?? 0) + 1);
    // value import and `import type` both surface as kind 'import',
    // distinguished by the typeOnly flag
    expect(byKind.get('import')).toBe(2);
    expect(refs.find((r) => r.kind === 'import' && r.specifier === 'mod-a')?.typeOnly).toBe(false);
    expect(refs.find((r) => r.specifier === 'mod-b')?.typeOnly).toBe(true);
    expect(byKind.get('side-effect')).toBe(1);
    // export { b } from + export * from + export * as ns
    expect(byKind.get('export-from')).toBe(3);
    expect(byKind.get('dynamic-import')).toBe(2); // literal + expression (unresolvable)
    expect(byKind.get('require')).toBe(1);
    expect(byKind.get('import-equals')).toBe(1);
    expect(byKind.get('import-type')).toBe(1);
    // expression specifiers are extracted but explicitly unresolvable
    const opaque = refs
      .filter((r) => r.kind === 'dynamic-import')
      .find((r) => r.specifier === null);
    expect(opaque).toBeDefined();
    expect(opaque?.typeOnly).toBe(false);
  });

  // This reads the entire source graph alongside the integration-test workers.
  // Give repository I/O its own deadline; retain the zero-new-violations assertion.
  it('the real repository passes the boundary check', async () => {
    const result = await runBoundaryCheck(repoRoot);
    // "Passes" is the CLI contract: zero NEW violations. Known baseline
    // entries stay listed in result.violations (reported as baseline
    // warnings on every run), and a stale baseline entry itself surfaces
    // as a fresh '<baseline>' violation here — both paths stay guarded.
    const fresh = result.violations.filter(result.isNew);
    expect(fresh).toEqual([]);
    expect(result.stats.graphFiles).toBeGreaterThan(0);
  }, 60_000);
});

afterAll(async () => {
  await Promise.all(roots.map((root) => rm(root, { recursive: true, force: true })));
});
