// Real model through the existing authorized gateway, closed mobile bundle,
// isolated SQLite and ephemeral AES-GCM key. No model response substitutes.
import { acceptancePath } from './acceptance-location.mjs';
import assert from 'node:assert/strict';
import { receiveMobileTransferredResult } from '../../packages/contracts/src/mobile-transfer.ts';
import { acceptMobileInputPreview } from './mobile-input-preview-real.mjs';
import { officeAcceptanceFiles, acceptMobileOffice } from './mobile-office-real.mjs';
import { setImmediate } from 'node:timers';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createContext, runInContext } from 'node:vm';
import { DatabaseSync } from 'node:sqlite';
import { createHash, createCipheriv, createDecipheriv, randomBytes, webcrypto } from 'node:crypto';
import {
  adoptTrustedBundle,
  TRUSTED_HOST_ABI
} from '../../apps/mobile/host/trusted-engine-host.ts';
import { NodeSqliteBinding } from '../../tests/helpers/mobile-sqlite-binding.ts';
import { openConnectedCodingModel } from './connected-coding-model.ts';
if (process.argv.includes('--office')) {
  const material = process.env.KEECO_ACCEPTANCE_OFFICE_MATERIAL;
  if (!material)
    throw new Error(
      'Set KEECO_ACCEPTANCE_OFFICE_MATERIAL to an authorized local requirements file.'
    );
  await readFile(material, 'utf8');
}
const stop = new AbortController();
process.once('SIGINT', () => stop.abort(new Error('Acceptance interrupted')));
process.once('SIGTERM', () => stop.abort(new Error('Acceptance interrupted')));
const evidence = resolve(process.argv[2] ?? '.local/mobile-model-setup-real');
const report = {
  passed: false,
  cleaned: false,
  realModel: !process.argv.includes('--input-preview'),
  checks: [],
  calls: [],
  errors: []
};
const platform = process.argv.find((arg) => arg.startsWith('--feishu='))?.split('=')[1];
const feishu = platform
  ? (await import('./mobile-feishu-chat.mjs')).mobileFeishuScenario(platform, report)
  : undefined;
const root = await mkdtemp(join(tmpdir(), 'keeco-mobile-model-'));
const timers = new Map(),
  jobs = new Map();
let sequence = 0,
  sink,
  host,
  binding,
  relay;
let clockOffsetMs = 0;
const emit = (event) => setImmediate(() => sink?.([event]));
const key = randomBytes(32);
const secrets = {
  sealAad: (plaintext, aad) => secrets.seal(plaintext, aad),
  openAad: (reference, aad) => secrets.open(reference, aad),
  activeKeyId: () => 'acceptance-ephemeral',
  sealedByActiveKey: (reference, aad) => {
    try {
      secrets.open(reference, aad);
      return true;
    } catch {
      return false;
    }
  },
  seal(plaintext, aad = '') {
    const nonce = randomBytes(12),
      cipher = createCipheriv('aes-256-gcm', key, nonce);
    cipher.setAAD(Buffer.from(aad, 'utf8'));
    return Buffer.concat([
      nonce,
      cipher.update(plaintext, 'utf8'),
      cipher.final(),
      cipher.getAuthTag()
    ]).toString('base64');
  },
  open(reference, aad = '') {
    const bytes = Buffer.from(reference, 'base64');
    const decipher = createDecipheriv('aes-256-gcm', key, bytes.subarray(0, 12));
    decipher.setAAD(Buffer.from(aad, 'utf8'));
    decipher.setAuthTag(bytes.subarray(-16));
    return Buffer.concat([decipher.update(bytes.subarray(12, -16)), decipher.final()]).toString(
      'utf8'
    );
  }
};
const facilities = {
  ...(feishu || process.argv.includes('--office') || process.argv.includes('--input-preview')
    ? { files: officeAcceptanceFiles(join(root, 'files')) }
    : {}),
  crypto: {
    randomBytes: (length) => [...randomBytes(length)],
    getRandomValues: (bytes) => webcrypto.getRandomValues(bytes),
    sha256Hex: (text) => createHash('sha256').update(text).digest('hex'),
    randomUrlSafeToken: () => randomBytes(32).toString('base64url')
  },
  clock: { now: () => Date.now() + clockOffsetMs },
  ...feishu?.facilities,
  secrets,
  async: {
    setSink(value) {
      sink = value;
    }
  },
  timers: {
    start(kind, ms) {
      const id = ++sequence;
      const handle = (kind === 'interval' ? setInterval : setTimeout)(
        () => emit({ kind: 'timer', id }),
        ms
      );
      timers.set(id, handle);
      return id;
    },
    clear(id) {
      clearTimeout(timers.get(id));
      clearInterval(timers.get(id));
      timers.delete(id);
    }
  },
  http: {
    open(request) {
      const jobId = ++sequence,
        controller = new AbortController();
      const job = { controller };
      jobs.set(jobId, job);
      job.response = (
        feishu
          ? feishu.request(request, controller.signal)
          : fetch(request.url.replace('https://mobile-acceptance.invalid/v1', relay.baseUrl), {
              method: request.method,
              headers: request.headers,
              ...(request.body == null ? {} : { body: request.body }),
              signal: controller.signal
            })
      )
        .then((response) => {
          job.reader = response.body?.getReader();
          emit({
            kind: 'http_headers',
            jobId,
            status: response.status,
            headers: Object.fromEntries(response.headers)
          });
          return response;
        })
        .catch(() => {
          emit({ kind: 'http_error', jobId, code: 'network' });
        });
      return { jobId };
    },
    read(jobId) {
      const job = jobs.get(jobId);
      void job.response
        .then(async () => {
          const chunk = await job.reader?.read();
          if (!chunk || chunk.done) {
            emit({ kind: 'http_end', jobId });
            jobs.delete(jobId);
          } else
            emit({ kind: 'http_chunk', jobId, b: Buffer.from(chunk.value).toString('latin1') });
        })
        .catch(() => emit({ kind: 'http_error', jobId, code: 'network' }));
    },
    cancel(jobId) {
      jobs.get(jobId)?.controller.abort();
      jobs.delete(jobId);
    }
  }
};
const invokeRaw = async (entry, payload = null) => {
  const settlement = await host.invoke(entry, payload, { deadlineMs: 40_000 });
  assert.ok(settlement.ok, `${entry}: ${JSON.stringify(settlement.failure)}`);
  assert.notEqual(settlement.result?.ok, false, `${entry}: ${JSON.stringify(settlement.result)}`);
  return settlement.result;
};
const invoke = async (entry, payload = null) =>
  receiveMobileTransferredResult(JSON.parse(JSON.stringify(await invokeRaw(entry, payload))), {
    expectedEntry: entry,
    read: (payload) => invokeRaw('result.read', payload),
    release: (payload) => invokeRaw('result.release', payload)
  });
const open = async () => {
  const context = createContext(Object.create(null));
  runInContext(await readFile('apps/mobile/dist-trusted/trusted-identity.js', 'utf8'), context);
  binding = new NodeSqliteBinding(
    join(root, 'data.sqlite3'),
    new DatabaseSync(join(root, 'data.sqlite3'))
  );
  host = adoptTrustedBundle(runInContext('keecoTrusted', context), TRUSTED_HOST_ABI, {
    setTimeout,
    clearTimeout
  }).host;
  await host.engine.initialize({
    facilities: { ...facilities, sqlite: binding },
    settings: { sessionTtlMs: 600_000, rememberMeTtlMs: 600_000 }
  });
  await invoke('owner.bootstrap');
};
await mkdir(evidence, { recursive: true });
try {
  await open();
  if (feishu) {
    await feishu.run(invoke, stop.signal);
  } else if (process.argv.includes('--input-preview')) {
    await acceptMobileInputPreview({ invoke: invokeRaw, engine: host.engine, evidence, report });
  } else {
    const firstProjection = JSON.parse(JSON.stringify(await invoke('runtime.ui.snapshot', null)));
    assert.deepEqual(firstProjection.bindings.map((row) => row.pluginKey).sort(), [
      'keeco.meeting',
      'keeco.memory'
    ]);
    assert.ok(firstProjection.bindings.every((row) => row.active && row.generation));
    assert.deepEqual(
      JSON.parse(JSON.stringify(await invoke('runtime.ui.snapshot', null))),
      firstProjection
    );
    assert.equal((await invoke('model.check', {})).status, 'empty');
    report.checks.push('empty default is empty');
    relay = await openConnectedCodingModel(
      acceptancePath(),
      process.argv[3] ?? 'sophnet/qwen3.7-max',
      { maxOutputTokens: process.argv.includes('--office') ? 4096 : 512 }
    );
    const { provider } = await invoke('model.provider.save', {
      providerKey: 'mobile-setup',
      name: 'Isolated model setup',
      baseUrl: 'https://mobile-acceptance.invalid/v1',
      apiKey: relay.apiKey
    });
    const directory = await invoke('model.provider.discover', {
      providerId: provider.id,
      protocol: 'openai.chat'
    });
    assert.ok(directory.data.length);
    const upstreamModelId = directory.data[0].id;
    const { model } = await invoke('model.model.save', {
      providerId: provider.id,
      modelId: 'mobile-setup',
      upstreamModelId,
      protocol: 'openai.chat',
      displayName: upstreamModelId
    });
    assert.equal(model.upstreamModelId, upstreamModelId);
    const [first, duplicate] = await Promise.all([
      invoke('model.check', { modelId: model.id }),
      invoke('model.check', { modelId: model.id })
    ]);
    assert.equal(first.status, 'available');
    assert.equal(duplicate.status, 'available');
    assert.equal(relay.calls.length, 1, 'concurrent checks coalesce');
    await invoke('model.default.save', { defaultModelId: model.id });
    const update = await invoke('model.model.save', {
      id: model.id,
      providerId: provider.id,
      modelId: 'mobile-setup',
      upstreamModelId,
      protocol: 'openai.chat',
      displayName: upstreamModelId
    });
    assert.equal(update.model.id, model.id);
    report.checks.push(
      'discovery, actual upstream ID, real check, duplicate check coalescing, default save and retry update'
    );
    if (process.argv.includes('--office'))
      await acceptMobileOffice({
        invoke,
        invokeNative: invokeRaw,
        engine: host.engine,
        binding,
        report,
        evidence,
        signal: stop.signal,
        ...(process.argv.includes('--office-background')
          ? {
              lifecycle: {
                pending: () => relay.calls.findIndex((call) => call.status === 'pending'),
                suspend: () => host.engine.suspend(),
                resume: () => host.engine.resume()
              }
            }
          : {})
      });
    if (process.argv.includes('--lifecycle')) {
      const completedRuns = new Set();
      const completeInput = async (submitted, allowedStatuses = ['succeeded']) => {
        const deadline = Date.now() + 120_000;
        while (Date.now() < deadline) {
          let page = await invoke('session.events.poll', { sessionId: submitted.sessionId });
          const events = [...page.events];
          while (page.eventsPending) {
            page = await invoke('session.events.poll', {
              sessionId: submitted.sessionId,
              cursor: page.cursor,
              previewSeq: page.nextPreviewSeq
            });
            events.push(...page.events);
          }
          const result = events.find(
            (event) => event.type === 'run.settled' && !completedRuns.has(event.payload.runId)
          );
          if (result) {
            assert.ok(
              allowedStatuses.includes(result.payload.status),
              JSON.stringify(result.payload)
            );
            completedRuns.add(result.payload.runId);
            return result.payload;
          }
          await new Promise((resolve) => setTimeout(resolve, 250));
        }
        throw new Error(`mobile lifecycle input did not settle: ${submitted.inputId}`);
      };
      const draft = await invoke('session.draft.create');
      const firstInput = await invoke('session.input.submit', {
        submissionToken: draft.submissionToken,
        kind: 'advance',
        text: 'Reply with only: ready'
      });
      report.lifecycle = { before: await completeInput(firstInput) };
      await host.engine.suspend();
      const refused = await host.invoke('session.draft.create', null, { deadlineMs: 40000 });
      assert.equal(refused.ok, false);
      assert.equal(refused.failure.code, 'trusted_admission_suspended');
      clockOffsetMs += 90_000;
      report.lifecycle.nativeClockAdvanceMs = 90_000;
      await host.engine.resume();
      const nextDraft = await invoke('session.draft.create');
      const secondInput = await invoke('session.input.submit', {
        submissionToken: nextDraft.submissionToken,
        sessionId: firstInput.sessionId,
        kind: 'advance',
        text: 'Reply with only: resumed'
      });
      report.lifecycle.after = await completeInput(secondInput);
      assert.notEqual(report.lifecycle.before.runId, report.lifecycle.after.runId);
      await host.engine.suspend();
      await host.engine.resume();
      const thirdDraft = await invoke('session.draft.create');
      const thirdInput = await invoke('session.input.submit', {
        submissionToken: thirdDraft.submissionToken,
        kind: 'advance',
        text: 'Reply with only: new session ready'
      });
      report.lifecycle.newSession = await completeInput(thirdInput);
      assert.notEqual(thirdInput.sessionId, firstInput.sessionId);
      report.checks.push(
        'closed mobile bundle: two suspend/resume cycles, admission refusal, native clock advances 90 seconds, real runs settle in the same session and a new session'
      );
      if (process.argv.includes('--active-suspend')) {
        const activeDraft = await invoke('session.draft.create');
        const beforeCalls = relay.calls.length;
        const activeInput = await invoke('session.input.submit', {
          submissionToken: activeDraft.submissionToken,
          sessionId: thirdInput.sessionId,
          kind: 'advance',
          text: 'Reply with only: interrupted request recovered. Do not use tools.'
        });
        const deadline = Date.now() + 30_000;
        while (relay.calls.length === beforeCalls && Date.now() < deadline)
          await new Promise((resolve) => setTimeout(resolve, 10));
        assert.equal(relay.calls.length, beforeCalls + 1);
        assert.equal(
          relay.calls[beforeCalls].status,
          'pending',
          'suspend while the real gateway request is pending'
        );
        await host.engine.suspend();
        const executionEvidence = () => ({
          calls: binding
            .execute(
              'SELECT run_id,call_id,dispatch_state,receipt FROM agent_call_correlations',
              []
            )
            .rows.map((row) => ({
              runId: row.run_id,
              callId: row.call_id,
              state: row.dispatch_state,
              receipt: row.receipt
                ? {
                    outcome: JSON.parse(row.receipt).outcome,
                    reason: JSON.parse(row.receipt).reason
                  }
                : null
            })),
          events: binding
            .execute(
              'SELECT runtime_session_id AS session_id,seq,event FROM agent_session_events ORDER BY runtime_session_id,seq',
              []
            )
            .rows.map((row) => {
              const event = JSON.parse(row.event);
              return {
                sessionId: row.session_id,
                seq: row.seq,
                type: event.type,
                reason: event.data?.reason,
                ...(event.type === 'user/message' && event.data.source.kind === 'host-recovery'
                  ? { source: event.data.source }
                  : {})
              };
            })
        });
        report.lifecycle.suspendedEvidence = executionEvidence();
        clockOffsetMs += 90_000;
        await host.engine.resume();
        report.lifecycle.interrupted = await completeInput(activeInput);
        report.lifecycle.recoveredEvidence = executionEvidence();
        // A confirmed cancellation without tools permits a new, causal model
        // continuation. It is not receipt replay and must not duplicate a call
        // boundary or invent a tool result. Unknown outcomes remain blocked.
        const runId = report.lifecycle.interrupted.runId;
        const interruptedCalls = report.lifecycle.recoveredEvidence.calls.filter(
          (call) => call.runId === runId && call.callId.startsWith('dsh:')
        );
        assert.equal(interruptedCalls.length, 2);
        assert.deepEqual(interruptedCalls.map((call) => call.receipt?.outcome).sort(), [
          'cancelled',
          'succeeded'
        ]);
        const cancelled = interruptedCalls.find((call) => call.receipt.outcome === 'cancelled');
        const continuation = report.lifecycle.recoveredEvidence.events.filter(
          (event) =>
            event.source?.kind === 'host-recovery' && event.source.callId === cancelled.callId
        );
        assert.equal(continuation.length, 1);
        assert.equal(
          relay.calls.length,
          beforeCalls + 2,
          'one cancelled request and one authorized continuation'
        );
        report.lifecycle.interruptedModelCall = beforeCalls;
        const recoveryDraft = await invoke('session.draft.create');
        const recoveryInput = await invoke('session.input.submit', {
          submissionToken: recoveryDraft.submissionToken,
          sessionId: thirdInput.sessionId,
          kind: 'advance',
          text: 'Reply with only: recovered'
        });
        report.lifecycle.recovered = await completeInput(recoveryInput);
        report.checks.push(
          'suspend during a real pending model request: one cancellation receipt, one causal authorized continuation, successful terminal result and next message'
        );
      }
    }
    await host.engine.close();
    binding.close();
    for (const id of timers.keys()) facilities.timers.clear(id);
    await open();
    const reopenedProjection = JSON.parse(
      JSON.stringify(await invoke('runtime.ui.snapshot', null))
    );
    assert.deepEqual(reopenedProjection.bindings.map((row) => row.pluginKey).sort(), [
      'keeco.meeting',
      'keeco.memory'
    ]);
    assert.ok(
      reopenedProjection.bindings.every(
        (row) =>
          row.active &&
          row.generation !==
            firstProjection.bindings.find((before) => before.pluginKey === row.pluginKey).generation
      )
    );
    report.checks.push(
      'real Cordis memory/meeting projection is stable within the host and replaced after reopen'
    );
    for (const saved of report.office?.documents ?? []) {
      const reopened = await invoke('office.read', {
        operation: 'inspect',
        input: { documentId: saved.documentId }
      });
      assert.equal(reopened.version, saved.version);
      assert.equal(reopened.documentId, saved.documentId);
    }
    assert.equal((await invoke('model.default.get')).defaultModelId, model.id);
    assert.equal((await invoke('model.check', {})).status, 'available');
    await invoke('model.provider.save', { providerId: provider.id, status: 'disabled' });
    assert.equal((await invoke('model.check', {})).status, 'unavailable');
    report.checks.push(
      'restart preserves default; real check after restart; disabled provider remains unavailable'
    );
    report.calls = relay.calls;
    assert.ok(
      report.calls.every(
        (call, index) =>
          (call.status === 'succeeded' && call.billingReceipts > 0) ||
          ((index === report.lifecycle?.interruptedModelCall ||
            index === report.office?.background?.interruptedModelCall) &&
            call.status === 'acceptance_client_disconnected')
      )
    );
  }
  report.passed = true;
} catch (error) {
  report.errors.push(
    feishu
      ? String(error.message)
          .split('\n')[0]
          .replaceAll(process.env.KEECO_ACCEPTANCE_MODEL_KEY, '[redacted]')
      : error.message
  );
  process.exitCode = 1;
} finally {
  if (relay) report.calls = relay.calls;
  await host?.engine.close().catch(() => {});
  binding?.close();
  for (const id of timers.keys()) facilities.timers.clear(id);
  for (const id of jobs.keys()) facilities.http.cancel(id);
  await relay?.close();
  await rm(root, { recursive: true, force: true });
  report.cleaned = true;
  await writeFile(join(evidence, 'report.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
}
