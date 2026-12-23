// A real native conversation in the disposable project, with no model fixture.
import { acceptancePath } from './acceptance-location.mjs';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { parse } from 'yaml';
import { userInfo } from 'node:os';
import { spawnProtocolProcess } from '@keeco/agent-runtime';
import { pluginTool } from '../lib/plugin-tools.mjs';

export async function seedAcpConversation(provider, cwd, memory) {
  const { DesktopAgentRpc, discoverNativeAcp } = await pluginTool('agents.acp');
  const config =
    parse(await readFile(acceptancePath(undefined, 'config.yaml'), 'utf8')).personal
      .externalAgents?.[provider] ??
    (await discoverNativeAcp(provider, cwd, process.env.PATH)).config;
  assert.ok(config?.nativeAcp);
  const owner = spawnProtocolProcess({
    command: config.executable,
    args: config.nativeAcp.args,
    cwd,
    env: {
      HOME: userInfo().homedir,
      PATH: process.env.PATH,
      PYTHONDONTWRITEBYTECODE: '1',
      HERMES_ACP_SKIP_CONFIGURED_MCP: '1',
      ...config.nativeAcp.environment
    }
  });
  owner.child.stderr.resume();
  const ended = new Promise((resolve) => {
    owner.child.once('error', () => resolve({ code: 1 }));
    owner.child.once('close', (code) => resolve({ code }));
  });
  const rpc = new DesktopAgentRpc(
    { stdin: owner.child.stdin, stdout: owner.child.stdout, wait: () => ended },
    true,
    (method) =>
      method === 'session/request_permission' ? { outcome: { outcome: 'cancelled' } } : undefined
  );
  let ref;
  let seedModel;
  let output = '';
  rpc.notifications.add((method, params) => {
    if (
      method === 'session/update' &&
      params.sessionId === ref &&
      params.update?.sessionUpdate === 'agent_message_chunk'
    )
      output += params.update.content?.text ?? '';
  });
  try {
    const init = await rpc.request(
      'initialize',
      {
        protocolVersion: 1,
        clientInfo: { name: 'KeeCo acceptance', version: '1' },
        clientCapabilities: {}
      },
      30000
    );
    assert.ok(
      init.agentCapabilities.loadSession === true ||
        init.agentCapabilities.sessionCapabilities?.resume
    );
    const created = await rpc.request('session/new', { cwd, mcpServers: [] }, 60000);
    ref = created.sessionId;
    seedModel = created.models;
    assert.ok(ref);
    const result = await rpc.request(
      'session/prompt',
      {
        sessionId: ref,
        prompt: [
          {
            type: 'text',
            text: `记住验收口令 ${memory}。下一轮请回忆。现在只回复这个口令，不使用工具。`
          }
        ]
      },
      180000
    );
    assert.equal(result.stopReason, 'end_turn');
    assert.ok(output.includes(memory), 'real seed inference must succeed');
  } finally {
    rpc.fail();
    assert.equal((await owner.close()).released, true);
  }
  // No protocol deletion capability has been verified. Preserve the native test
  // conversation; only the KeeCo host and its disposable project are cleaned.
  return { ref, close: async () => {}, diagnostics: async () => ({ seedModel }) };
}
