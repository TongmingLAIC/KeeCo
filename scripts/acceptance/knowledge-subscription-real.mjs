import { knowledgeRegistration } from '../../integrations/knowledge-subscription/engine/registration.mjs';
// Explicit real-model acceptance in disposable SQLite, attachments and cookies.
// The configured desktop host is only read for the existing connected provider.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { configSchema } from '@keeco/config';
import { startPersonalLocal } from '../../apps/api/src/local-entry.ts';
import { startSystemProxyHost } from '../../tests/fixtures/system-proxy.ts';
import { openConnectedCodingModel } from './connected-coding-model.ts';

const { values } = parseArgs({
  options: {
    'connected-data-root': { type: 'string' },
    python: { type: 'string' },
    crawler: { type: 'string' },
    model: { type: 'string' },
    proxy: { type: 'string' },
    diagnostics: { type: 'boolean', default: false },
    'video-root': { type: 'string' },
    ffmpeg: { type: 'string' },
    ffprobe: { type: 'string' },
    source: { type: 'string' },
    'sources-config': { type: 'string' },
    evidence: { type: 'string', default: '.local/knowledge-subscription/real' }
  }
});
assert(
  values['connected-data-root'] && values.python && values.crawler,
  'Explicit host, Python and pinned crawler required'
);
const evidence = resolve(values.evidence);
await mkdir(evidence, { recursive: true });
const root = await mkdtemp(join(tmpdir(), 'keeco-knowledge-real-'));
const report = { passed: false, isolated: true, realModel: true, stages: [] };
const stop = new AbortController();
process.once('SIGTERM', () => stop.abort());
process.once('SIGINT', () => stop.abort());
let host, provider, systemHost;
const save = () => writeFile(join(evidence, 'report.json'), JSON.stringify(report, null, 2));
async function close() {
  const cleanup = await Promise.allSettled([save(), host?.close()]);
  cleanup.push(...(await Promise.allSettled([provider?.close(), systemHost?.close()])));
  await rm(root, { recursive: true, force: true });
  const failed = cleanup.find((result) => result.status === 'rejected');
  if (failed) throw failed.reason;
}
try {
  provider = await openConnectedCodingModel(values['connected-data-root'], values.model, {
    requireContextLength: false,
    maxOutputTokens: 8192
  });
  report.model = provider.model.name;
  const registration = await knowledgeRegistration({
    python: values.python,
    crawlerRoot: values.crawler,
    ...(values['video-root']
      ? { video: { root: values['video-root'], ffmpeg: values.ffmpeg, ffprobe: values.ffprobe } }
      : {}),
    ...(values['sources-config'] ? { sourcesPath: resolve(values['sources-config']) } : {}),
    networkHosts: [
      'techcrunch.com',
      'static001.geekbang.org',
      'static001.infoq.cn',
      'media001.geekbang.org',
      'www.qbitai.com',
      'i.qbitai.com',
      'qbitai.com',
      'www.jiqizhixin.com',
      'www.infoq.cn',
      'image.jiqizhixin.com',
      'cdn.jiqizhixin.com',
      'pic1.zhimg.com'
    ]
  });
  // Use the desktop's authenticated OS routing channel. Direct lookups can
  // return a reserved VPN address that the public-source reader must reject.
  if (!values.proxy) systemHost = await startSystemProxyHost();
  const key = randomBytes(32);
  host = await startPersonalLocal(
    configSchema.parse({
      identity: {
        mode: 'local-default',
        localOrigin: 'http://127.0.0.1',
        cookieName: 'knowledge_real'
      },
      personal: {
        dataRoot: join(root, 'data'),
        externalAgents: {
          codex: null,
          claudeCode: null,
          opencode: null,
          zcode: null,
          workbuddy: null
        }
      },
      artifacts: { directory: join(root, 'attachments') },
      logging: { level: values.diagnostics ? 'info' : 'warn' },
      ...(values.proxy ? { websearch: { proxyMode: 'proxy', proxyUrl: values.proxy } } : {}),
      // FFmpeg/FFprobe and the extra CDN allowlist are page-owned: only the
      // crawler configuration comes from the registration.
      knowledgeSubscription: { configuration: registration.configuration }
    }),
    {
      admissionRuns: true,
      userTerminalHome: join(root, 'home'),
      hostKey: {
        id: 'knowledge-real',
        ...(systemHost
          ? { resolveSystemProxy: (url) => systemHost.provider.resolveSystemProxy(url) }
          : {}),
        state: async () => 'available',
        current: async () => ({ keyId: 'isolated', key }),
        historical: async () => null,
        close: async () => {}
      }
    }
  );
  const login = await host.owners.bootstrap({ ip: '127.0.0.1', userAgent: 'knowledge-real' });
  const headers = {
    host: '127.0.0.1',
    origin: 'http://127.0.0.1',
    cookie: `knowledge_real=${login.token}`
  };
  const api = async (url, payload) => {
    const response = await host.app.inject({
      method: payload === undefined ? 'GET' : 'POST',
      url,
      headers,
      ...(payload === undefined ? {} : { payload })
    });
    assert(
      response.statusCode < 300,
      `${url}: ${response.statusCode} ${response.body.slice(0, 1200)}`
    );
    return response.json();
  };
  const providerRow = (
    await api('/api/v1/model-providers?scope=own', {
      providerKey: 'knowledge-real',
      name: '宿主真实模型验收',
      baseUrl: provider.baseUrl,
      apiKey: provider.apiKey
    })
  ).data;
  const model = (
    await api('/api/v1/models?scope=own', {
      providerId: providerRow.id,
      modelId: 'knowledge-real',
      upstreamModelId: 'knowledge-real',
      name: provider.model.name,
      protocol: 'openai.chat'
    })
  ).data;
  await api(`/api/v1/models/update?scope=own&id=${model.id}`, {
    contextLength: provider.model.contextLength,
    maxOutputTokens: 8192,
    protocolCapabilities: {
      'openai.chat': {
        parameterProfile: {
          revision: 'knowledge-real-v1',
          controls: [],
          assistantReasoning:
            provider.model.reasoningReplayProtocol === 'assistant-reasoning-v1' ? 'replay' : 'omit'
        }
      }
    }
  });
  await api('/api/self/v1/models/default', { defaultModelId: model.id });
  // Session selection identifies the package. Only the installed bundle has the
  // instance id that binds progress, delivery and the follow-up video.
  const installed = await api('/api/v1/standard-plugins/builtins/knowledge-subscription/install', {
    idempotencyKey: 'knowledge-acceptance-install'
  });
  if (installed.desiredState !== 'enabled')
    await api(`/api/v1/standard-plugins/installations/${installed.id}/enable`, {
      expectedControlVersion: installed.controlVersion
    });
  if (values['video-root'])
    await api('/api/v1/knowledge-subscription/host-settings', {
      ffmpeg: registration.configuration.ffmpeg,
      ffprobe: registration.configuration.ffprobe
    });
  const inventory = await api('/api/v1/session-plugins');
  const plugin = inventory.items.find(
    (row) => row.packageKey === 'knowledge-subscription'
  )?.selection;
  assert.ok(
    plugin?.operations.includes('knowledge.brief'),
    'Knowledge subscription plugin is unavailable'
  );
  report.stages.push('knowledge-subscription Bundle installed and selected');
  const draft = await api('/api/v1/session-drafts', {});
  // Exercise the product with an ordinary user request. Tool discovery, crawl
  // budgets and delivery formatting belong to the application, not this prompt.
  const userRequest =
    '帮我看看最近的 AI 新闻，做一份图文简报。' +
    (values.source ? `请使用 ${values.source} 作为来源。` : '');
  report.userRequest = userRequest;
  const submitted = await api('/api/v1/session-inputs', {
    submissionToken: draft.submissionToken,
    kind: 'advance',
    executionOptions: { approvalMode: 'full_access' },
    plugins: [plugin],
    text: userRequest
  });
  report.sessionId = submitted.sessionId;
  const deadline = Date.now() + 15 * 60000;
  let window;
  while (Date.now() < deadline) {
    stop.signal.throwIfAborted();
    window = await api(`/api/v1/sessions/${submitted.sessionId}/items?conversation=1&limit=200`);
    const runs = (
      await host.runtime.context.sqliteDatabase.query(
        'SELECT id,status,failure FROM agent_runs WHERE session_id=?',
        [submitted.sessionId]
      )
    ).rows;
    report.runs = runs;
    report.modelCalls = provider.calls;
    report.lastItems = window.items.map((i) => ({ kind: i.kind, payload: i.payload }));
    await save();
    const failedApp = window.items.find(
      (i) =>
        String(i.payload?.tool ?? '').startsWith('knowledge.') &&
        ['external-unknown', 'canceled'].includes(i.payload?.status)
    );
    if (failedApp) throw Error('Knowledge engine failed: ' + failedApp.payload.detail);
    if (
      runs.length &&
      runs.every((r) => ['succeeded', 'failed', 'cancelled', 'completed'].includes(r.status))
    )
      break;
    await new Promise((resolve) => setTimeout(resolve, 1500));
  }
  await writeFile(join(evidence, 'conversation.json'), JSON.stringify(window, null, 2));
  const rows = (
    await host.runtime.context.sqliteDatabase.query(
      "SELECT id,json_extract(record,'$.name') AS name FROM artifacts WHERE json_extract(record,'$.name') IN ('brief.md','evidence.json')"
    )
  ).rows;
  report.artifacts = rows;
  assert(
    rows.some((r) => r.name === 'brief.md') && rows.some((r) => r.name === 'evidence.json'),
    'Real brief and evidence must be stored by host'
  );
  for (const row of rows) {
    const response = await host.app.inject({
      url: `/api/v1/agent-attachments/download?attachmentId=${row.id}`,
      headers
    });
    assert.equal(response.statusCode, 200, response.body.slice(0, 100));
    await writeFile(join(evidence, row.name), response.rawPayload);
  }
  const articleEvidence = JSON.parse(await readFile(join(evidence, 'evidence.json'), 'utf8'));
  assert(
    articleEvidence.articles.length && articleEvidence.report.items.length,
    'Grounded report required'
  );
  const pictures = articleEvidence.articles.flatMap((a) => a.images).filter((i) => i.artifact_id);
  assert(pictures.length, 'At least one real source image must be stored');
  for (const picture of pictures) {
    const response = await host.app.inject({ url: picture.file, headers });
    assert.equal(response.statusCode, 200);
    assert(response.rawPayload.length > 100);
    await writeFile(join(evidence, picture.artifact_id + '.image'), response.rawPayload);
  }
  // A successful streamed assistant reply can finish via agent.finish without
  // emitting the optional agent.result/final_answer projection.
  assert(
    report.runs.some((run) => run.status === 'succeeded'),
    'Session run must succeed'
  );
  const delivery = window.items.find(
    (i) =>
      i.kind === 'agent_message' &&
      i.payload?.lastEventType === 'plugin.delivery' &&
      i.payload.pluginDelivery?.installationId === installed.id &&
      i.payload.pluginDelivery?.packageKey === 'knowledge-subscription' &&
      i.payload.pluginDelivery?.operation === 'knowledge.brief' &&
      i.payload.pluginDelivery?.partial === false &&
      i.payload.pluginDelivery?.artifactId === rows.find((row) => row.name === 'brief.md').id
  );
  assert(
    delivery?.process?.role === 'result',
    'Host delivery must remain visible as a result, not hidden in model reasoning'
  );
  const deliveryBrief = delivery.payload.pluginDelivery;
  assert(
    window.items.some(
      (item) =>
        item.payload?.lastEventType === 'plugin.progress' &&
        item.payload.pluginProgress?.installationId === installed.id &&
        item.payload.pluginProgress?.operation === 'knowledge.brief' &&
        item.payload.runId === delivery.payload.runId &&
        item.payload.callId === delivery.payload.callId
    ),
    'Brief delivery and progress must refer to the same installed plugin call'
  );
  const answer = delivery.payload.text ?? '';
  report.deliveryItemId = delivery.itemId;
  report.deliveredImages = pictures.filter((picture) =>
    answer.includes(picture.artifact_id)
  ).length;
  report.deliveredBrief = answer.includes(rows.find((row) => row.name === 'brief.md').id);
  await writeFile(join(evidence, 'answer.md'), answer);
  assert(
    report.deliveredImages > 0 && report.deliveredBrief,
    'Host-delivered Session result must retain image and brief links'
  );
  assert(
    JSON.stringify(window).includes('brief.md') ||
      JSON.stringify(window).includes(rows.find((r) => r.name === 'brief.md').id),
    'Conversation must retain the result'
  );
  report.stages.push('real model; real crawl; source images; owned artifacts; Session delivery');
  if (values['video-root']) {
    const started = Date.now();
    const previousRuns = new Set(window.items.map((item) => item.process?.runId).filter(Boolean));
    const request = '把这份简报做成视频';
    const videoDraft = await api('/api/v1/session-drafts', {});
    const input = await api('/api/v1/session-inputs', {
      sessionId: report.sessionId,
      submissionToken: videoDraft.submissionToken,
      kind: 'advance',
      executionOptions: { approvalMode: 'full_access' },
      plugins: [plugin],
      text: request
    });
    report.videoRequest = request;
    let delivery, settled;
    while (Date.now() - started < 660000) {
      stop.signal.throwIfAborted();
      const videoWindow = await api(
        `/api/v1/sessions/${input.sessionId}/items?conversation=1&limit=200`
      );
      await writeFile(
        join(evidence, 'video-conversation.json'),
        JSON.stringify(videoWindow, null, 2)
      );
      delivery = videoWindow.items.find(
        (i) =>
          i.payload?.lastEventType === 'plugin.delivery' &&
          i.payload.pluginDelivery?.installationId === installed.id &&
          i.payload.pluginDelivery?.packageKey === 'knowledge-subscription' &&
          i.payload.pluginDelivery?.operation === 'knowledge.video' &&
          i.payload.pluginDelivery?.mediaType === 'video/mp4'
      );
      settled = videoWindow.items.find(
        (item) =>
          item.payload?.lastEventType === 'run.settled' &&
          item.process?.runId &&
          !previousRuns.has(item.process.runId) &&
          ['succeeded', 'failed', 'cancelled'].includes(item.process.status)
      );
      if (delivery && settled) break;
      assert(!settled, 'Video run settled without a playable host result');
      await new Promise((resolve) => setTimeout(resolve, 3000));
    }
    assert(delivery?.process?.role === 'result', 'A playable host video result must be delivered');
    assert.equal(settled?.process.status, 'succeeded', 'Video run must finish successfully');
    const data = delivery.payload.pluginDelivery;
    for (const [id, name] of [
      [data.artifactId, 'brief.mp4'],
      [data.evidenceId, 'video-evidence.json']
    ]) {
      const response = await host.app.inject({
        url: `/api/v1/agent-attachments/download?attachmentId=${id}`,
        headers
      });
      assert.equal(response.statusCode, 200);
      await writeFile(join(evidence, name), response.rawPayload);
    }
    const proof = JSON.parse(await readFile(join(evidence, 'video-evidence.json'), 'utf8'));
    assert.equal(proof.briefId, deliveryBrief.artifactId);
    assert.equal(proof.evidenceId, deliveryBrief.evidenceId);
    assert(
      proof.duration > 1 &&
        proof.streams.some((s) => s.codec === 'h264') &&
        proof.streams.some((s) => s.codec === 'aac')
    );
    report.video = {
      artifactId: data.artifactId,
      duration: proof.duration,
      elapsedSeconds: Math.round((Date.now() - started) / 1000),
      speech: proof.speech
    };
    report.stages.push(
      'same-conversation short follow-up; host speech; upstream video render; playable MP4'
    );
  }
  report.passed = true;
} catch (error) {
  report.error = error.message;
  report.stack = error.stack;
  process.exitCode = 1;
} finally {
  await close();
  console.log(
    JSON.stringify({ passed: report.passed, stages: report.stages, error: report.error, evidence })
  );
}
