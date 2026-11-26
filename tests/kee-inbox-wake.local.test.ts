import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { expect, it, vi } from 'vitest';
import { newEntityId } from '@keeco/ids';
import { KeeStore } from '../apps/api/src/kee/store.js';
import { sessionPluginHost } from './helpers/session-plugin-host.js';

/** A minimal OpenAI-compatible model so the worker's real dispatch path runs
 *  without an external provider. Every completion resolves to `quiet`. */
async function stubModel() {
  const server = createServer((request, response) => {
    request.resume();
    request.on('end', () => {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(
        JSON.stringify({
          id: 'chatcmpl-stub',
          object: 'chat.completion',
          created: 0,
          model: 'stub-model',
          choices: [
            {
              index: 0,
              message: { role: 'assistant', content: '{"action":"quiet"}' },
              finish_reason: 'stop'
            }
          ],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 }
        })
      );
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    baseUrl: 'http://127.0.0.1:' + port + '/v1',
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.closeAllConnections();
        server.close((error) => (error ? reject(error) : resolve()));
      })
  };
}

it('drains a correction committed inside an admitting plugin scope without expiring the read', async () => {
  // Keep the recovery timer outside this test's acceptance window even if
  // host setup or the API calls preceding the correction are slow in CI.
  const realSetTimeout = globalThis.setTimeout;
  vi.spyOn(globalThis, 'setTimeout').mockImplementation((<TArgs extends unknown[]>(
    callback: (...args: TArgs) => void,
    delay?: number,
    ...args: TArgs
  ) => realSetTimeout(callback, delay === 30_000 ? 300_000 : delay, ...args)) as typeof setTimeout);
  const unsubscribed = vi.fn();
  const subscribe = KeeStore.prototype.onInboxChange;
  vi.spyOn(KeeStore.prototype, 'onInboxChange').mockImplementation(function (this: KeeStore, wake) {
    const stop = subscribe.call(this, wake);
    return () => {
      stop();
      unsubscribed();
    };
  });
  let model: Awaited<ReturnType<typeof stubModel>> | undefined;
  let fixture: Awaited<ReturnType<typeof sessionPluginHost>> | undefined;
  try {
    model = await stubModel();
    fixture = await sessionPluginHost({ admissionRuns: true });
    const { host, database } = fixture;
    const boot = await host.owners.bootstrap({ ip: '127.0.0.1', userAgent: 'Kee wake' });
    const headers = {
      origin: 'http://127.0.0.1',
      host: '127.0.0.1',
      cookie: 'isolated_session_plugin=' + boot.token
    };
    const api = async (url: string, payload?: object) => {
      const r = await host.app.inject({
        method: payload ? 'POST' : 'GET',
        url,
        headers,
        ...(payload ? { payload } : {})
      });
      expect(r.statusCode, url).toBeLessThan(300);
      return r.json();
    };

    const provider = (
      await api('/api/v1/model-providers?scope=own', {
        providerKey: 'kee-wake-stub',
        name: 'Kee wake stub',
        baseUrl: model.baseUrl,
        apiKey: 'stub-key'
      })
    ).data;
    const catalog = (
      await api('/api/v1/models?scope=own', {
        providerId: provider.id,
        modelId: 'stub-model',
        upstreamModelId: 'stub-model',
        name: 'stub-model',
        protocol: 'openai.chat'
      })
    ).data;
    await api('/api/self/v1/models/default', { defaultModelId: catalog.id });

    const access = vi.spyOn(KeeStore.prototype, 'withRead');
    const sessionId = (
      await api('/api/v1/sessions', { title: '入口安排', commandKey: newEntityId() })
    ).sessionId;
    const submit = async (text: string, discussionReference?: object) => {
      const detail = await api('/api/v1/sessions/' + sessionId);
      const draft = await api('/api/v1/session-drafts', { sessionId });
      await api('/api/v1/session-inputs', {
        sessionId,
        kind: 'context',
        text,
        submissionToken: draft.submissionToken,
        discussionPolicyRevision: detail.session.policyRevision,
        ...(discussionReference ? { discussionReference } : {})
      });
      const items = (await api('/api/v1/sessions/' + sessionId + '/items')).items;
      return (items as { kind: string; payload: { text?: string }; itemId: string }[]).find(
        (i) => i.kind === 'user_message' && i.payload.text === text
      )!.itemId;
    };
    const original = await submit('周五展览从北门入场。');
    const decision = await api('/api/v1/highlights', {
      type: 'decision',
      scope: { kind: 'session', sessionId },
      source: { kind: 'session_item', sessionId, itemId: original }
    });
    await api('/api/v1/kee/events/' + decision.id + '/attention', {
      expectedRevision: null,
      guidance: '留意北门开放时间。',
      observationMode: 'represent-owner'
    });

    // The correction is accepted by the governed session admission, so Kee's
    // observer starts inside that admission's plugin commit scope.
    await submit('管理方通知周五北门全天关闭。', {
      kind: 'correction',
      inputId: original.slice('input:'.length)
    });

    // The governed read must run after the admitting call expires its scope.
    await vi.waitFor(
      async () => {
        const rows = (await database.query('SELECT state FROM kee_inbox')).rows;
        expect(rows.map((row) => row.state)).toContain('quiet');
      },
      { timeout: 20_000 }
    );
    const reads = (
      await database.query('SELECT attempt FROM kee_read_authorities WHERE attempt IS NOT NULL')
    ).rows;
    expect(reads.length).toBeGreaterThan(0);
    expect(
      access.mock.settledResults.filter(
        (result) =>
          result.type === 'rejected' &&
          result.value instanceof Error &&
          result.value.message === 'session_application_unavailable'
      )
    ).toEqual([]);

    // Hold a drain through shutdown. Its final query must still have a live
    // database when its subscription is removed, before storage disposal.
    let release!: () => void;
    let entered!: () => void;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    const draining = new Promise<void>((resolve) => {
      entered = resolve;
    });
    let readDuringShutdown: Promise<unknown> | undefined;
    vi.spyOn(KeeStore.prototype, 'next').mockImplementationOnce(async () => {
      entered();
      await pending;
      readDuringShutdown = database.query('SELECT 1');
      await readDuringShutdown;
      return undefined;
    });
    await database.query('UPDATE kee_inbox SET state=state');
    await draining;
    const closing = fixture.close();
    try {
      await vi.waitFor(() => expect(unsubscribed).toHaveBeenCalledOnce(), { timeout: 20_000 });
    } finally {
      release();
      await closing;
    }
    await expect(readDuringShutdown).resolves.toBeDefined();
  } finally {
    try {
      await fixture?.close();
    } finally {
      try {
        await model?.close();
      } finally {
        vi.restoreAllMocks();
      }
    }
  }
}, 240_000);
