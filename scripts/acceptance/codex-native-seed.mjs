import assert from 'node:assert/strict';
import { userInfo } from 'node:os';
import { pluginTool } from '../lib/plugin-tools.mjs';
// A real native conversation, created through App Server with the existing login.
// Only this owned acceptance thread is archived during cleanup.
export async function seedCodexConversation(cwd, memory) {
  const { AgentRpc } = await pluginTool('agents.codex');
  const { discoverCodexExecutable } = await pluginTool('agents.desktop');
  const command = await discoverCodexExecutable(process.env.PATH);
  assert.ok(command);
  const rpc = new AgentRpc(
    {
      command,
      args: ['app-server', '--listen', 'stdio://'],
      cwd,
      env: { HOME: userInfo().homedir, PATH: process.env.PATH }
    },
    30000
  );
  let threadId;
  let seeded = false;
  const close = async () => {
    try {
      if (threadId) {
        const archiver = seeded
          ? new AgentRpc(
              {
                command,
                args: ['app-server', '--listen', 'stdio://'],
                cwd,
                env: { HOME: userInfo().homedir, PATH: process.env.PATH }
              },
              30000
            )
          : rpc;
        try {
          if (seeded) {
            await archiver.request('initialize', {
              clientInfo: { name: 'keeco_cleanup', version: '1' }
            });
            archiver.notify('initialized');
          }
          await archiver.request('thread/archive', { threadId });
        } finally {
          if (seeded) await archiver.close();
        }
      }
    } finally {
      await rpc.close();
    }
  };
  try {
    await rpc.request('initialize', {
      clientInfo: { name: 'keeco_native_acceptance', version: '1' }
    });
    rpc.notify('initialized');
    const result = await rpc.request('thread/start', {
      cwd,
      sandbox: 'read-only',
      approvalPolicy: 'never',
      config: { mcp_servers: {} }
    });
    threadId = result.thread.id;
    let unsubscribe;
    const done = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('native_seed_timeout')), 120000);
      unsubscribe = rpc.subscribe((method, params) => {
        if (method === 'turn/completed' && params.threadId === threadId) {
          clearTimeout(timer);
          resolve(params.turn);
        }
      });
    });
    await rpc.request('turn/start', {
      threadId,
      input: [
        {
          type: 'text',
          text: `记住此次验收口令 ${memory}，下一轮请回忆。现在只回复已记住，不使用任何工具。`,
          text_elements: []
        }
      ]
    });
    const turn = await done;
    unsubscribe();
    assert.equal(turn.status, 'completed');
    await rpc.close();
    seeded = true;
    const diagnostics = async () => {
      const reader = new AgentRpc(
        {
          command,
          args: ['app-server', '--listen', 'stdio://'],
          cwd,
          env: { HOME: userInfo().homedir, PATH: process.env.PATH }
        },
        30000
      );
      try {
        await reader.request('initialize', {
          clientInfo: { name: 'keeco_acceptance_read', version: '1' }
        });
        reader.notify('initialized');
        const result = await reader.request('thread/read', { threadId, includeTurns: true });
        return result.thread.turns
          .flatMap((turn) => turn.items)
          .filter((item) => item.type === 'mcpToolCall')
          .map((item) => JSON.parse(JSON.stringify(item).replaceAll(memory, '[验收口令]')));
      } finally {
        await reader.close();
      }
    };
    return { ref: threadId, close, diagnostics };
  } catch (error) {
    await close();
    throw error;
  }
}
