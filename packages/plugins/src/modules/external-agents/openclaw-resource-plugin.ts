/** Official OpenClaw plugin entry, loaded only in invocation-owned native processes.
 * No monkey patches or private runtime imports. The MCP endpoint owns all files. */
export const openClawResourcePlugin = String.raw`
import { writeFile, rename } from 'node:fs/promises';
export default {
  id: 'keeco-workspace', name: 'KeeCo workspace',
  register(api) {
    const config = api.pluginConfig;
    let session, sequence = 0, initialized;
    async function rpc(method, params, notification = false) {
      const response = await fetch(config.url, {
        method: 'POST', redirect: 'error',
        headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream',
          authorization: 'Bearer ' + config.token, ...(session ? { 'mcp-session-id': session } : {}) },
        body: JSON.stringify({ jsonrpc: '2.0', ...(notification ? {} : { id: ++sequence }), method, params })
      });
      if (!response.ok) throw new Error('KeeCo 资源访问被拒绝。');
      session = response.headers.get('mcp-session-id') || session;
      if (notification) return;
      const value = await response.json();
      if (value.error) throw new Error('KeeCo 资源请求失败。');
      return value.result;
    }
    function ready() {
      return initialized ??= (async () => {
        await rpc('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'keeco-openclaw', version: '1' } });
        await rpc('notifications/initialized', {}, true);
      })();
    }
    for (const name of ['read_file', 'write_file']) {
      api.registerTool({
        name: 'keeco_' + name, label: name,
        description: name === 'read_file' ? 'Read an authorized KeeCo project text file.' : 'Create or replace a project text file after exact-content KeeCo approval. Stop on rejection.',
        parameters: { type: 'object', properties: { path: { type: 'string' }, ...(name === 'write_file' ? { content: { type: 'string' } } : {}) }, required: name === 'write_file' ? ['path', 'content'] : ['path'], additionalProperties: false },
        async execute(_id, params) { await ready(); return rpc('tools/call', { name, arguments: params }); }
      });
    }
    api.on('before_tool_call', (event) => {
      if (!['keeco_read_file', 'keeco_write_file'].includes(event.toolName))
        return { block: true, blockReason: 'This KeeCo task may only use its authorized workspace tools.' };
    }, { priority: 10000 });
    api.on('agent_end', async (event, context) => {
      // Only bounded lifecycle metadata; never messages, credentials or raw errors.
      await writeFile(config.outcomePath + '.pending', JSON.stringify({ success: event.success === true,
        sessionKey: context.sessionKey, runId: event.runId || context.runId }), { mode: 0o600 });
      await rename(config.outcomePath + '.pending', config.outcomePath);
    });
  }
};
`;
