function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Legacy frontend envelope (`OfficeDocument`): identity fields at the root,
 * inspect/render extras under `result` (capabilities reads `view.result`).
 */
export function officeHttpEnvelope(payload: unknown): Record<string, unknown> {
  if (!isPlainRecord(payload)) throw new Error('office: service returned a non-object result');
  const { documentId, version, digest, format, sourceName, metadata, proposals, ...rest } = payload;
  const inspect = isPlainRecord(metadata) ? metadata : undefined;
  const generation = rest['generation'] ?? inspect?.['generation'];
  const result = {
    ...(inspect ?? {}),
    ...rest,
    ...(inspect ? { inspect } : {})
  };
  return {
    ...(typeof documentId === 'string' ? { documentId } : {}),
    ...(typeof version === 'number' ? { version } : {}),
    ...(typeof digest === 'string' ? { digest } : {}),
    ...(typeof format === 'string' ? { format } : {}),
    ...(typeof rest['attachmentId'] === 'string' ? { attachmentId: rest['attachmentId'] } : {}),
    ...(typeof rest['name'] === 'string'
      ? { name: rest['name'] }
      : typeof sourceName === 'string'
        ? { name: sourceName }
        : {}),
    ...(isPlainRecord(generation) ? { generation } : {}),
    ...(Array.isArray(proposals) ? { proposals } : {}),
    result
  };
}
