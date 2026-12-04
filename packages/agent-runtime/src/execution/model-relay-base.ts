const VERSION_SEGMENT = /\/v\d+(?:[a-z]+\d*)?$/i;

/** The isolated child always calls `/v1/chat/completions`. An unversioned host base still needs that prefix. */
export function versionedRelayBase(baseUrl: string): string {
  const trimmed = baseUrl.replace(/\/+$/, '');
  return VERSION_SEGMENT.test(trimmed) ? trimmed : `${trimmed}/v1`;
}
