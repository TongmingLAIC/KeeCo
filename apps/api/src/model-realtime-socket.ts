import { lookup } from 'node:dns';
import { isIP } from 'node:net';
import WebSocket from 'ws';
import { AsrEventQueue, AsrError, type AsrStreamClient } from '@keeco/asr';
import { modelAdapterQuerySchema } from '@keeco/contracts/model-operation-schema';
import {
  openRealtimeModel,
  modelProviderAddressAllowed,
  REALTIME_FRAME_BYTES,
  type ModelRealtimeDial
} from '@keeco/model-gateway';

const refused = () => new Error('model_provider_address_denied');

/** Resolve in the connection's lookup hook so the address checked is the one TLS uses. */
export const dialModelRealtime: ModelRealtimeDial = (url, headers, credential) => {
  const endpoint = new URL(url);
  const host = endpoint.hostname.replace(/^\[|\]$/g, '');
  const query = Object.fromEntries(endpoint.searchParams);
  const { model, ...fixed } = query;
  if (
    endpoint.protocol !== 'wss:' ||
    endpoint.username ||
    endpoint.password ||
    Object.keys(query).length !== endpoint.searchParams.size ||
    (model !== undefined && (!model.trim() || model.length > 512)) ||
    (Object.keys(fixed).length > 0 && !modelAdapterQuerySchema.safeParse(fixed).success) ||
    endpoint.hash ||
    (isIP(host) && !modelProviderAddressAllowed(host, false))
  )
    throw refused();
  return new WebSocket(url, {
    headers,
    ...(credential && {
      // Keep credentials out of the retained WebSocket URL and never forward a handshake.
      finishRequest(req: import('node:http').ClientRequest) {
        const path = req.path;
        req.path =
          path +
          (path.includes('?') ? '&' : '?') +
          'apikey=' +
          encodeURIComponent(credential.value);
        try {
          req.end();
        } finally {
          req.path = path;
        }
      }
    }),
    maxPayload: REALTIME_FRAME_BYTES,
    handshakeTimeout: 10_000,
    followRedirects: false,
    perMessageDeflate: false,
    lookup(hostname, options, callback) {
      lookup(hostname, { all: true }, (err, addresses) => {
        if (
          err ||
          !addresses.length ||
          addresses.some(({ address }) => !modelProviderAddressAllowed(address, false))
        ) {
          callback(refused(), '', 0);
          return;
        }
        if (options.all) callback(null, addresses);
        else callback(null, addresses[0]!.address, addresses[0]!.family);
      });
    }
  });
};

export async function openAdapterSpeech(
  options: Pick<
    Parameters<typeof openRealtimeModel>[0],
    'store' | 'policy' | 'credentials' | 'actor' | 'binding' | 'dial' | 'authorize'
  >
): Promise<AsrStreamClient> {
  const events = new AsrEventQueue();
  const failure = () => new AsrError('asr_upstream_unavailable', '语音识别上游连接失败。');
  let terminal = false;
  let finishing = false;
  const stream = await openRealtimeModel({
    ...options,
    receive: async (data) => {
      if (terminal || typeof data !== 'string') throw failure();
      const { kind, text, audioSeconds, ended } = JSON.parse(data);
      if (audioSeconds !== undefined) {
        if (!Number.isSafeInteger(audioSeconds) || audioSeconds < 0) throw failure();
        events.push({ kind: 'usage', audioSeconds });
      }
      if (kind === 'usage' && audioSeconds !== undefined) return;
      if (kind === 'ended' || kind === 'error') {
        terminal = true;
        events.push(kind === 'ended' ? { kind } : { kind, cause: failure() });
        events.end();
      } else if (
        (kind === 'partial' || kind === 'final') &&
        typeof text === 'string' &&
        text.length <= 65536
      ) {
        events.push({ kind, text });
        if (kind === 'final' && ended === true) {
          terminal = true;
          events.push({ kind: 'ended' });
          events.end();
        }
      } else throw failure();
    },
    settled: async (status) => {
      if (!terminal && finishing && status === 'succeeded') events.push({ kind: 'ended' });
      else if (!terminal && status !== 'cancelled')
        events.push({ kind: 'error', cause: failure() });
      events.end();
    }
  });
  return {
    sendAudio: (pcm) => stream.send(Buffer.from(pcm), true),
    finish: () => {
      finishing = true;
      return stream.finish();
    },
    events: () => events.iterator(),
    close: () => stream.close()
  };
}
