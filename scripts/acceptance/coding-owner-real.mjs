// Run with node --import tsx scripts/acceptance/coding-owner-real.mjs.
import { once } from 'node:events';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { Worker, parentPort, workerData } from 'node:worker_threads';
import { parseArgs } from 'node:util';
import { openOwnerDefaultInference } from './owner-default-inference.mjs';
import { observeLocalInference, summarizeInference } from './harness-efficiency-meter.mjs';
import { inputOf } from './harness-efficiency-usage.mjs';

// The isolated Session registers its own plugin owner. It cannot resolve the
// desktop owner's provider, so keep the existing gateway in its own JS context.
async function relay(port) {
  const owner = await openOwnerDefaultInference(workerData);
  let meter, timer;
  try {
    meter = await observeLocalInference(owner);
    const done = once(port, 'message');
    port.postMessage({
      baseUrl: meter.baseUrl,
      apiKey: meter.apiKey,
      nativeProtocol: owner.protocol,
      model: {
        modelId: owner.modelId,
        name: owner.modelId,
        contextLength: owner.contextLength,
        maxOutputTokens: owner.maxOutputTokens
      }
    });
    let last;
    const update = () => {
      const calls = meter.calls.map((call) => ({
        status:
          call.status === 200 ? (call.endedAt ? 'succeeded' : 'pending') : String(call.status),
        tools: !!call.schemas?.length,
        tokens: call.usage?.total ?? null,
        promptTokens: inputOf(call.usage),
        completionTokens: call.usage?.output,
        elapsedMs: call.elapsedMs
      }));
      const state = JSON.stringify(calls);
      if (last !== state) port.postMessage({ calls });
      last = state;
    };
    timer = setInterval(update, 150);
    await done;
    update();
    port.postMessage({ usage: summarizeInference(meter.calls) });
  } finally {
    clearInterval(timer);
    await meter?.close();
    await owner.close();
  }
}

async function main() {
  const { values } = parseArgs({
    options: { 'max-output-tokens': { type: 'string', default: '4096' } }
  });
  const outputLimit = Number(values['max-output-tokens']);
  const { runCodingAcceptance } = await import('./coding-real-model.ts');
  const root = resolve('.local/coding-owner');
  await mkdir(root, { recursive: true, mode: 0o700 });
  const evidence = await mkdtemp(join(root, 'document-format-'));
  const stopped = new AbortController();
  const stop = () => stopped.abort();
  const worker = new Worker(new URL(import.meta.url), {
    execArgv: [],
    workerData: { outputLimit }
  });
  const [provider] = await once(worker, 'message');
  provider.calls = [];
  let usage;
  worker.on('message', (message) => {
    if (message.calls) provider.calls.splice(0, provider.calls.length, ...message.calls);
    if (message.usage) usage = message.usage;
  });
  worker.on('error', stop);
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  try {
    console.log(provider.model.modelId, provider.nativeProtocol, evidence);
    const report = await runCodingAcceptance(provider, {
      provenance: 'owner-model',
      scenario: 'document-format',
      evidence,
      signal: stopped.signal
    });
    console.log(
      JSON.stringify({
        passed: report.passed,
        failure: report.failure,
        cleaned: report.cleaned,
        calls: provider.calls.length
      })
    );
    if (!report.passed || !report.cleaned) process.exitCode = 1;
  } finally {
    if (worker.threadId !== -1) {
      const exit = once(worker, 'exit');
      worker.postMessage('stop');
      await exit;
    }
    if (usage)
      await writeFile(join(evidence, 'usage.json'), JSON.stringify(usage, null, 2) + '\n', {
        mode: 0o600
      });
    process.removeListener('SIGINT', stop);
    process.removeListener('SIGTERM', stop);
  }
}

if (parentPort) await relay(parentPort);
else await main();
