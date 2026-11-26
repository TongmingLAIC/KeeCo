import { expect, it, vi } from 'vitest';
import type { AuthorizedFetch, ConnectorExec } from '@keeco/connections';
import { httpRequestConnectorDefinition } from './helpers/http-request-connector.js';

function execution(response: Response) {
  const sent: Request[] = [];
  const fetch = Object.assign(
    async (input: string | URL | Request, init?: RequestInit) => {
      sent.push(new Request(input, init));
      return response;
    },
    { boundOrigins: [] }
  ) as AuthorizedFetch;
  const secret = vi.fn(async () => {
    throw new Error('Connector must not read credentials');
  });
  const markEffectStarted = vi.fn();
  const exec: ConnectorExec = {
    fetch,
    secret,
    markEffectStarted,
    signal: new AbortController().signal,
    authority: { runId: 'isolated-run', callId: 'isolated-call' }
  };
  return { exec, sent, secret, markEffectStarted };
}

it('sends HTTP operations through authorized fetch without giving the connector a secret', async () => {
  const connector = httpRequestConnectorDefinition();
  const f = execution(
    new Response('{"count":2}', { headers: { 'content-type': 'application/json' } })
  );
  expect(
    await connector.invoke('get', { url: 'https://service.example/items' }, f.exec)
  ).toMatchObject({ status: 200, json: { count: 2 } });
  expect(f.sent[0]!.url).toBe('https://service.example/items');
  expect(f.sent[0]!.method).toBe('GET');
  expect(f.sent[0]!.headers.has('authorization')).toBe(false);
  expect(f.secret).not.toHaveBeenCalled();
  expect(f.markEffectStarted).not.toHaveBeenCalled();
});

it('sends the selected JSON body and leaves write marking to the actual gateway send boundary', async () => {
  const connector = httpRequestConnectorDefinition({ protocolHeaders: { 'user-agent': 'KeeCo' } });
  const f = execution(new Response('accepted', { status: 202 }));
  expect(
    await connector.invoke(
      'post',
      { url: 'https://service.example/items', body: { title: 'item' } },
      f.exec
    )
  ).toMatchObject({ status: 202, text: 'accepted' });
  expect(f.sent[0]!.method).toBe('POST');
  expect(await f.sent[0]!.json()).toEqual({ title: 'item' });
  expect(f.sent[0]!.headers.get('content-type')).toBe('application/json');
  expect(f.sent[0]!.headers.get('user-agent')).toBe('KeeCo');
  expect(f.markEffectStarted).not.toHaveBeenCalled();
  expect(f.secret).not.toHaveBeenCalled();
});

it.each([
  ['delete', { url: 'https://service.example' }],
  ['get', null],
  ['get', { url: 'http://service.example' }]
])('refuses malformed HTTP invocation %s before fetch', async (operation, input) => {
  const f = execution(new Response('{}'));
  await expect(
    httpRequestConnectorDefinition().invoke(operation as string, input, f.exec)
  ).rejects.toThrow();
  expect(f.sent).toEqual([]);
});
