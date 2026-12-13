/** Credentials belong in the sealed field. Never persist them inside a catalog URL. */
export function isProviderEndpoint(value: string): boolean {
  return normalizedProviderEndpoint(value) !== undefined;
}

export function normalizedProviderEndpoint(value?: string): string | undefined {
  if (!value) return undefined;
  try {
    const url = new URL(value);
    const valid =
      ['https:', 'http:', 'wss:'].includes(url.protocol) &&
      !url.username &&
      !url.password &&
      !url.search &&
      !url.hash;
    return valid ? url.href.replace(/\/+$/, '') : undefined;
  } catch {
    return undefined;
  }
}

const VERSION_SEGMENT = /\/v\d+(?:[a-z]+\d*)?$/i;

export function versionedBase(baseUrl: string, fallback = '/v1'): string {
  const trimmed = baseUrl.replace(/\/+$/, '');
  return VERSION_SEGMENT.test(trimmed) ? trimmed : `${trimmed}${fallback}`;
}

export function geminiBase(baseUrl: string): string {
  let trimmed = baseUrl.replace(/\/+$/, '');
  if (/\/openai$/i.test(trimmed)) trimmed = trimmed.replace(/\/openai$/i, '');
  if (/\/v1$/i.test(trimmed)) trimmed = trimmed.replace(/\/v1$/i, '/v1beta');
  else if (!VERSION_SEGMENT.test(trimmed)) trimmed = `${trimmed}/v1beta`;
  return trimmed;
}

/** The base address the runtime calls for a protocol on a connection. */
export function runtimeProviderBase(protocol: string, baseUrl: string): string {
  return protocol.trim().toLowerCase().startsWith('gemini.')
    ? geminiBase(baseUrl)
    : versionedBase(baseUrl);
}
