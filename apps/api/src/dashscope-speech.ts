/**
 * What the two Alibaba Cloud Model Studio (DashScope) speech protocols share:
 * the address rules, the request headers and the usage reading. The wire
 * formats differ enough to live in their own modules; this one holds only what
 * is literally the same for both. Credentials never leave here.
 */
import { isProviderEndpoint } from '@keeco/contracts/provider-endpoint';
import type { VolcengineTtsResult } from './volcengine-tts.js';

/** What a synthesis answers with, whichever host protocol spoke it. */
export type SpeechTtsResult = VolcengineTtsResult;

/** One path segment: a voice or model id never carries a separator, query or fragment. */
const ID_PATTERN = /^[A-Za-z0-9_.-]{1,64}$/;
/** The prefix every Alibaba Cloud Model Studio operation path carries. */
const API_PREFIX = '/api/v1';

export const isSpeechId = (value: string): boolean => ID_PATTERN.test(value);

/**
 * The upstream endpoint. Alibaba Cloud's operation paths start with `/api/v1/`,
 * and its SDKs name the base as exactly that (`…/api/v1`), so the person may
 * type the origin, the origin up to `/api/v1`, or the full operation URL. The
 * documented address contains a `{WorkspaceId}` placeholder: one that was not
 * replaced is refused rather than sent, since a URL parser would happily encode
 * the braces into a hostname.
 */
export function dashscopeEndpoint(baseUrl: string, operationPath: string): URL {
  let url: URL;
  try {
    url = new URL(baseUrl);
  } catch {
    throw new Error('app_host_speech_endpoint_invalid');
  }
  // Same address rules as every other connection, so one form behaves alike
  // everywhere. `wss` is a websocket scheme and these protocols are HTTP only.
  if (
    baseUrl.includes('{') ||
    baseUrl.includes('}') ||
    !isProviderEndpoint(baseUrl) ||
    url.protocol === 'wss:'
  )
    throw new Error('app_host_speech_endpoint_invalid');
  const path = url.pathname.replace(/\/+$/, '');
  // A gateway in front of the upstream keeps its prefix, so the base is matched
  // by its ending rather than compared whole.
  const base = path.endsWith(API_PREFIX) ? path.slice(0, -API_PREFIX.length) : path;
  url.pathname = path === operationPath ? path : base + operationPath;
  return url;
}

/** The request headers both protocols send. */
export function dashscopeHeaders(apiKey: string, streaming: boolean): Record<string, string> {
  return {
    Authorization: `Bearer ${apiKey}`,
    'Content-Type': 'application/json',
    ...(streaming ? { 'X-DashScope-SSE': 'enable' } : {})
  };
}

const isCount = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

/**
 * Reads the usage object both protocols report at the top level of their last
 * event. Only a count the upstream actually stated is kept: an absent one is
 * left absent so the caller falls back to its estimate rather than to zero.
 * Whether stated tokens count as a token bill is the caller's to decide.
 */
export function readDashscopeUsage(
  usage: unknown,
  state: { billedChars?: number; billedTokens?: { input: number; output: number } }
): void {
  if (!usage || typeof usage !== 'object') return;
  const report = usage as Record<string, unknown>;
  const characters = report['characters'];
  if (isCount(characters)) state.billedChars = characters;
  const input = report['input_tokens'];
  const output = report['output_tokens'];
  if (isCount(input) && isCount(output)) state.billedTokens = { input, output };
}

export const speechResult = (
  state: {
    audio: Uint8Array[];
    words: VolcengineTtsResult['words'];
    billedChars?: number;
    billedTokens?: { input: number; output: number };
  },
  mediaType: string
): SpeechTtsResult => ({
  audio: Buffer.concat(state.audio),
  mediaType,
  words: state.words,
  ...(state.billedChars !== undefined ? { billedChars: state.billedChars } : {}),
  ...(state.billedTokens !== undefined ? { billedTokens: state.billedTokens } : {})
});
