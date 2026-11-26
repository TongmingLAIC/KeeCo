/* global AbortSignal, TextDecoder, location, fetch -- location/fetch execute inside page.evaluate. */
import { createHash } from 'node:crypto';
import { newEntityId } from '@keeco/ids';
import { Buffer } from 'node:buffer';
import { mkdir, mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { IsolatedStdioHost, stdioProfileId } from '@keeco/agent-runtime';
import { createMcpInputValidator } from '@keeco/protocol-mcp/sdk';
import { runtimeTools } from './contract.mjs';

export async function createPluginEngine({ configuration, evidenceDirectory }) {
  const manifest = JSON.parse(await readFile(join(configuration.skillRoot, 'skill.json'), 'utf8'));
  const tools = runtimeTools(manifest);
  const validate = createMcpInputValidator();
  const host = new IsolatedStdioHost();
  const origin = new URL(manifest.site.baseUrl).origin;
  let queue = Promise.resolve();
  async function execute(call) {
    const index = tools.findIndex((t) => t.name === call.toolName);
    if (index < 0) throw Error('appweave_unknown_operation');
    const tool = tools[index],
      operation = manifest.operations[index];
    if (!validate(tool.inputSchema, call.arguments))
      throw Error('appweave_operation_input_invalid');
    const check = async () => {
      call.signal.throwIfAborted();
      await call.assertCurrent();
      if (!call.page || new URL(call.page.url()).origin !== origin)
        throw Error('appweave_runtime_origin_changed');
    };
    await check();
    if (
      typeof call.invocationId !== 'string' ||
      !call.invocationId ||
      call.invocationId.length > 1024
    )
      throw Error('appweave_invocation_invalid');
    const invocationKey = createHash('sha256')
      .update(JSON.stringify([call.runId ?? null, call.invocationId]))
      .digest('hex');
    const runId = newEntityId();
    const stateDir = join(evidenceDirectory, 'state');
    await mkdir(stateDir, { recursive: true, mode: 0o700 });
    await mkdir(join(evidenceDirectory, 'runs'), { recursive: true, mode: 0o700 });
    const receipt = join(evidenceDirectory, 'runs', invocationKey + '.json');
    // A started call can have external effects. Never replay it after a crash.
    try {
      await writeFile(
        receipt,
        JSON.stringify({ status: 'started', operation: operation.id, runId }),
        {
          flag: 'wx',
          mode: 0o600
        }
      );
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      const prior = JSON.parse(await readFile(receipt, 'utf8'));
      if (prior.operation !== operation.id || prior.status !== 'completed')
        throw Error('appweave_prior_outcome_unknown_do_not_retry', { cause: error });
      return prior.result;
    }
    const directory = await mkdtemp(join(tmpdir(), 'keeco-weave-run-'));
    let child;
    let pendingBroker = Promise.resolve();
    try {
      await mkdir(join(directory, 'state'), { mode: 0o700 });
      await writeFile(
        join(directory, 'worker.mjs'),
        await readFile(new URL('./worker.mjs', import.meta.url)),
        { mode: 0o600 }
      );
      await check();
      // The profile belongs to the OS adapter this host verified. Only limits that
      // adapter can prove are requested; the others stay unset rather than faked.
      const proven = host.capabilities.resourceLimits;
      child = await host.spawn({
        executable: process.execPath,
        args: ['--max-old-space-size=128', join(directory, 'worker.mjs')],
        profile: {
          id: stdioProfileId(host.capabilities),
          version: '1',
          network: 'none',
          limits: {
            ...(proven?.cpuTime ? { cpuSeconds: 15 } : {}),
            wallClockMs: 60000,
            ...(proven?.processCount ? { maxProcesses: 1 } : {})
          }
        },
        principal: {
          tenantId: 'appweave',
          workspaceId: runId,
          subject: 'generated-skill',
          connectionId: runId
        },
        workspace: {
          root: directory,
          extraReadRoots: [configuration.skillRoot],
          extraWriteRoots: [stateDir]
        },
        signal: call.signal
      });
      let requests = 0,
        wrote = false;
      const url = (value) => {
        const target = new URL(value, manifest.site.baseUrl);
        if (target.origin !== origin || target.username || target.password)
          throw Error('appweave_cross_origin_denied');
        return target.href;
      };
      const broker = async (method, params) => {
        if (++requests > 40) throw Error('appweave_request_budget_exceeded');
        await check();
        if (method === 'fetch') {
          const target = url(params.url),
            verb = String(params.method).toUpperCase();
          if (!['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE'].includes(verb))
            throw Error('appweave_http_method_denied');
          if (!['GET', 'HEAD'].includes(verb)) {
            if (operation.effect === 'read' || wrote)
              throw Error('appweave_write_denied_or_already_attempted');
            wrote = true;
          }
          if (
            params.body !== null &&
            (typeof params.body !== 'string' || Buffer.byteLength(params.body) > 65536)
          )
            throw Error('appweave_body_limit');
          if (
            !params.headers ||
            typeof params.headers !== 'object' ||
            Array.isArray(params.headers)
          )
            throw Error('appweave_headers_invalid');
          const headers = {};
          for (const [key, value] of Object.entries(params.headers)) {
            if (
              ![
                'accept',
                'content-type',
                'x-requested-with',
                'if-match',
                'x-csrftoken',
                'x-csrf-token'
              ].includes(key.toLowerCase()) ||
              typeof value !== 'string' ||
              value.length > 4096
            )
              throw Error('appweave_header_denied');
            headers[key] = value;
          }
          const result = await call.page.evaluate(
            async ({ target, verb, headers, body, origin }) => {
              if (location.origin !== origin) throw Error('appweave_runtime_origin_changed');
              const response = await fetch(target, {
                method: verb,
                headers,
                body,
                credentials: 'include',
                redirect: 'error',
                signal: AbortSignal.timeout(25000)
              });
              const reader = response.body?.getReader();
              let text = '',
                size = 0;
              const decoder = new TextDecoder();
              if (reader)
                while (true) {
                  const part = await reader.read();
                  if (part.done) break;
                  size += part.value.byteLength;
                  if (size > 1024 * 1024) {
                    await reader.cancel();
                    throw Error('appweave_response_limit');
                  }
                  text += decoder.decode(part.value, { stream: true });
                }
              text += decoder.decode();
              return {
                status: response.status,
                body: [204, 205, 304].includes(response.status) ? null : text,
                headers: { 'content-type': response.headers.get('content-type') ?? '' }
              };
            },
            { target, verb, headers, body: params.body, origin }
          );
          await check();
          return result;
        }
        if (method === 'browser.url') return call.page.url();
        if (method === 'browser.goto') {
          await call.page.goto(url(params.url), { waitUntil: 'domcontentloaded', timeout: 20000 });
        } else {
          if (typeof params.selector !== 'string' || params.selector.length > 1000)
            throw Error('appweave_selector_invalid');
          const locator = call.page.locator(params.selector);
          if (method === 'browser.text')
            return (await locator.innerText({ timeout: 5000 })).slice(0, 64000);
          if (operation.effect === 'read') throw Error('appweave_read_operation_cannot_interact');
          // Mutating UI work can be uncertain; the operation must explicitly be write/unknown.
          if (
            method === 'browser.fill' &&
            typeof params.value === 'string' &&
            params.value.length <= 10000
          )
            await locator.fill(params.value, { timeout: 5000 });
          else if (method === 'browser.click')
            await locator.click({ timeout: 5000, noWaitAfter: true });
          else throw Error('appweave_browser_method_denied');
        }
        await check();
        return null;
      };
      const result = await new Promise((resolve, reject) => {
        let buffer = '',
          bytes = 0,
          chain = Promise.resolve(),
          settled = false;
        const fail = (error) => {
          if (!settled) {
            settled = true;
            reject(error);
          }
        };
        child.stdout.on('data', (chunk) => {
          bytes += chunk.length;
          if (bytes > 4 * 1024 * 1024) {
            fail(Error('appweave_worker_output_limit'));
            return;
          }
          buffer += chunk.toString('utf8');
          let end;
          while ((end = buffer.indexOf('\n')) >= 0) {
            const line = buffer.slice(0, end);
            buffer = buffer.slice(end + 1);
            chain = chain
              .then(async () => {
                if (settled) return;
                const message = JSON.parse(line);
                if (message.type === 'request') {
                  try {
                    child.stdin.write(
                      JSON.stringify({
                        type: 'response',
                        id: message.id,
                        result: await (pendingBroker = broker(message.method, message.params))
                      }) + '\n'
                    );
                  } catch (error) {
                    fail(error);
                  }
                } else if (message.type === 'result') {
                  await check();
                  const value = message.result;
                  if (
                    !value ||
                    value.operationId !== operation.id ||
                    value.runId !== runId ||
                    !['success', 'failed', 'needs_user', 'partial'].includes(value.status) ||
                    typeof value.complete !== 'boolean'
                  )
                    throw Error('appweave_operation_result_invalid');
                  settled = true;
                  resolve({
                    content: [{ type: 'text', text: JSON.stringify(value) }],
                    structuredContent: { result: value }
                  });
                } else
                  throw Error(
                    message.type === 'failure'
                      ? 'appweave_generated_code_failed: ' + message.error
                      : 'appweave_worker_protocol_invalid'
                  );
              })
              .catch(fail);
          }
        });
        child.stdin.on('error', fail);
        void child
          .wait()
          .then(() => fail(Error('appweave_worker_stopped')))
          .catch(fail);
        child.stdin.write(
          JSON.stringify({
            type: 'start',
            source: configuration.skillRoot,
            operationId: operation.id,
            runId,
            input: call.arguments.input,
            site: manifest.site,
            stateDir
          }) + '\n'
        );
      });
      await child.close();
      await check();
      await writeFile(
        receipt,
        JSON.stringify({ status: 'completed', operation: operation.id, result }),
        { mode: 0o600 }
      );
      return result;
    } finally {
      await child?.close();
      await pendingBroker.catch(() => {});
      await rm(directory, { recursive: true, force: true });
    }
  }
  return {
    call(call) {
      const result = queue.then(() => execute(call));
      queue = result.catch(() => {});
      return result;
    },
    async dispose() {
      await host.close();
      await queue;
    }
  };
}
