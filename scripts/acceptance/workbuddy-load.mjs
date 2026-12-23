/** Read native capability/catalog interfaces. No model turns or original-session resume. */
import { acceptancePath } from './acceptance-location.mjs';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdtemp, mkdir, rm, realpath, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { newEntityId } from '@keeco/ids';
import { pluginTool } from '../lib/plugin-tools.mjs';
const { DesktopExternalAgentLibrary, desktopAgentConfig } = await pluginTool('agents.desktop');
const { createWorkbuddyNativeHost } = await pluginTool('agents.workbuddy');
const root = await realpath(await mkdtemp(join(tmpdir(), 'keeco-protocol-inspection-')));
const report = { modelCalls: 0, passed: false, cleaned: false, providers: {} };
let host;
try {
  const library = await new DesktopExternalAgentLibrary(undefined, {}, ['workbuddy']).read(
    'workbuddy'
  );
  const native = library.sessions.find((session) =>
    session.projectPath?.startsWith(acceptancePath('KEECO_ACCEPTANCE_PROJECT_ROOT') + '/')
  );
  assert.ok(native, 'native WorkBuddy session with an ordinary project required');
  const config = await desktopAgentConfig('workbuddy', undefined, root);
  assert.ok(config);
  await mkdir(join(root, 'profile'));
  await mkdir(join(root, 'project'));
  const hash = createHash('sha256');
  for await (const part of createReadStream(config.executable)) hash.update(part);
  host = await createWorkbuddyNativeHost({
    ...config,
    home: join(root, 'profile'),
    cwd: native.projectPath,
    nativeSessionRef: native.externalRef,
    nativeConfiguration: true,
    writable: false,
    model: '',
    executableSha256: hash.digest('hex'),
    scope: {
      tenantId: newEntityId(),
      workspaceId: newEntityId(),
      accountId: newEntityId(),
      connectionId: newEntityId()
    },
    signal: AbortSignal.timeout(60_000),
    fileIO: {
      read: async () => {
        throw new Error('catalog_has_no_directory_grant');
      },
      write: async () => {
        throw new Error('catalog_has_no_directory_grant');
      }
    }
  });
  const capabilities = await host.inspectCatalog();
  report.providers.workbuddy = {
    ...capabilities,
    sessions: undefined,
    sessionCount: capabilities.sessions.length
  };
  assert.equal(capabilities.protocolVersion, 1);
  assert.equal(await host.protocol.prepare(), native.externalRef);
  report.nativeLoad = true;
  report.passed = true;
} finally {
  await host?.close();
  await rm(root, { recursive: true, force: true });
  report.cleaned = true;
  const evidence = resolve('.local/external-agent-library');
  await mkdir(evidence, { recursive: true });
  await writeFile(join(evidence, 'workbuddy-load.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report));
}
