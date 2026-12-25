/** Read native capability/catalog interfaces. No model turns or original-session resume. */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdtemp, mkdir, rm, realpath, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { newEntityId } from '@keeco/ids';
import { pluginTool } from '../lib/plugin-tools.mjs';
const { CodexNativeLibrary, ZCodeNativeLibrary, desktopAgentConfig } =
  await pluginTool('agents.desktop');
const { createWorkbuddyNativeHost } = await pluginTool('agents.workbuddy');
const root = await realpath(await mkdtemp(join(tmpdir(), 'keeco-protocol-inspection-')));
const report = { modelCalls: 0, passed: false, cleaned: false, providers: {} };
let host;
try {
  const codex = new CodexNativeLibrary();
  const inventory = await codex.read();
  assert.ok(inventory.sessions.length);
  const history = await codex.history(inventory.sessions[0].externalRef);
  assert.equal(history.state, 'ready');
  report.providers.codex = {
    protocol: inventory.protocol,
    projects: inventory.projects.length,
    sessions: inventory.sessions.length,
    historyMessages: history.messages.length,
    historyTruncated: history.truncated
  };
  const zcode = await new ZCodeNativeLibrary().read();
  assert.ok(zcode.sessions.length);
  report.providers.zcode = {
    protocol: zcode.protocol,
    projects: zcode.projects.length,
    sessions: zcode.sessions.length
  };
  const config = await desktopAgentConfig('workbuddy', undefined, root);
  assert.ok(config);
  await mkdir(join(root, 'profile'));
  await mkdir(join(root, 'project'));
  const hash = createHash('sha256');
  for await (const part of createReadStream(config.executable)) hash.update(part);
  host = await createWorkbuddyNativeHost({
    ...config,
    home: join(root, 'profile'),
    cwd: join(root, 'project'),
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
  report.passed = true;
} finally {
  await host?.close();
  await rm(root, { recursive: true, force: true });
  report.cleaned = true;
  const evidence = resolve('.local/external-agent-library');
  await mkdir(evidence, { recursive: true });
  await writeFile(join(evidence, 'protocols.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report));
}
