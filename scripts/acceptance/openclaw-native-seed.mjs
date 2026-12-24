import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { newEntityId } from '@keeco/ids';
import { nativeDesktopProfile, spawnProtocolProcess } from '@keeco/agent-runtime';
import { pluginTool } from '../lib/plugin-tools.mjs';

export async function seedOpenClawConversation(config, cwd, memory) {
  const { OpenClawNativeLibrary } = await pluginTool('agents.openclaw');
  const configPath = config?.nativeAcp.environment.OPENCLAW_CONFIG_PATH;
  assert.ok(configPath.includes('keeco-agent-login-live-'));
  const home = join(config.home, 'native-seed', newEntityId());
  await mkdir(home, { recursive: true });
  const overlay = JSON.parse(await readFile(configPath, 'utf8'));
  overlay.session.store = join(home, 'openclaw-agent.sqlite');
  await writeFile(configPath, JSON.stringify(overlay), { mode: 0o600 });
  const messagePath = join(home, 'message.txt');
  await writeFile(
    messagePath,
    `记住验收口令 ${memory}，下一轮请回忆。现在只回复这个口令，不使用工具。`,
    { mode: 0o600 }
  );
  const nativeRoot = config.nativeAcp.environment.OPENCLAW_STATE_DIR;
  const sandbox = await nativeDesktopProfile({
    directory: home,
    project: cwd,
    executable: config.executable,
    runtimeExecutable: config.executable,
    readRoots: [...config.nativeAcp.readRoots, nativeRoot, dirname(configPath)],
    stateRoots: [nativeRoot],
    socketRoot: home,
    allowRuntimeChildren: true
  });
  const owner = spawnProtocolProcess({
    command: sandbox.command,
    args: [
      ...sandbox.args,
      config.entrypoint,
      'agent',
      '--local',
      '--json',
      '--agent',
      'main',
      '--message-file',
      messagePath,
      '--timeout',
      '180'
    ],
    cwd,
    env: {
      HOME: process.env.HOME,
      PATH: process.env.PATH,
      ...config.nativeAcp.environment,
      TMPDIR: home,
      XDG_CACHE_HOME: home
    }
  });
  let output = '',
    diagnostics = '';
  owner.child.stdout.on('data', (chunk) => {
    output += chunk;
  });
  owner.child.stderr.on('data', (chunk) => {
    diagnostics += chunk;
  });
  try {
    const code = await new Promise((resolve, reject) => {
      owner.child.once('error', reject);
      owner.child.once('close', resolve);
    });
    assert.equal(code, 0, 'native seed process must succeed');
    const result = JSON.parse(output);
    assert.ok(
      result.payloads.some((row) => row.text?.includes(memory)),
      'real seed inference must succeed'
    );
    const library = new OpenClawNativeLibrary(config);
    try {
      const catalog = await library.read();
      const source = catalog.sessions.find((row) => row.externalRef === 'agent:main:main');
      assert.ok(source, 'native CLI must discover the seeded conversation');
      return { ref: source.externalRef };
    } finally {
      await library.close();
    }
  } finally {
    await owner.close();
    await writeFile('.local/openclaw-native-seed.log', diagnostics);
    await writeFile('.local/openclaw-native-seed-result.json', output, { mode: 0o600 });
  }
}
