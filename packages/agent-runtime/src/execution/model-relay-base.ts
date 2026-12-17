const VERSION_SEGMENT = /\/v\d+(?:[a-z]+\d*)?$/i;

/** The isolated child always calls `/v1/chat/completions`. An unversioned relay
 * base must gain `/v1` first; an explicit version, including a preview, stays. */
export function versionedRelayBase(baseUrl: string): string {
  const trimmed = baseUrl.replace(/\/+$/, '');
  return VERSION_SEGMENT.test(trimmed) ? trimmed : `${trimmed}/v1`;
}
