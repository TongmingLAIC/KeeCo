import { expect, it } from 'vitest';
import { readGraphResponse } from './useLibraryGraph';

it('localizes graph stream failures', async () => {
  const response = new Response(null, {
    status: 200,
    headers: { 'content-type': 'application/json' }
  });
  await expect(readGraphResponse(response, new AbortController().signal, () => {})).rejects.toThrow(
    '缺少图谱响应。'
  );
});
