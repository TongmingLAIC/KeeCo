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
