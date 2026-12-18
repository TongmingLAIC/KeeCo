import { afterEach, expect, it, vi } from 'vitest';
import {
  buildTrustedSessionEntries,
  type TrustedSessionStores
} from '../apps/mobile/host/trusted-session-entries.js';

const input = {
  origin: 'https://gateway.example:8443',
  ticket: 'a'.repeat(43),
  providerKey: 'setup-test',
  name: 'KeeCo'
};
const token = 'keeco-sk-' + 'a'.repeat(48);

function phone() {
  const owner = {
    kind: 'local-owner' as const,
    ownerId: 'owner',
    deviceId: 'phone',
    deviceName: 'Phone',
    scope: { tenantId: 'tenant', userId: 'member', status: 'active' as const },
    accountLinks: []
  };
  const current = vi.fn(async () => owner);
  const createProvider = vi.fn(async () => ({ id: 'saved', apiKeyPreview: 'masked' }));
  const request = vi.fn<typeof fetch>();
  vi.stubGlobal('fetch', request);
  const entries = buildTrustedSessionEntries(
    () => ({ catalogService: { createProvider } }) as unknown as TrustedSessionStores,
    current,
    vi.fn()
  );
  return {
    request,
    current,
    owner,
    createProvider,
    run: entries.get('model.provider.importGateway')!
  };
}

afterEach(() => vi.unstubAllGlobals());

it('redeems only the ticket and keeps the key and preview inside the trusted host', async () => {
  const { run, request, createProvider } = phone();
  request.mockResolvedValue(Response.json({ token }));
  const result = await run(input);
  const baseUrl = input.origin + '/api/llm/v1';
  expect(request).toHaveBeenCalledWith(baseUrl + '/key-transfer/redeem', {
    method: 'POST',
    credentials: 'omit',
    redirect: 'error',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ ticket: input.ticket }),
    signal: expect.any(AbortSignal)
  });
  expect(createProvider).toHaveBeenCalledWith(
    { tenantId: 'tenant', userId: 'member', admin: false, managementScope: 'own' },
    expect.objectContaining({
      providerKey: input.providerKey,
      name: input.name,
      baseUrl,
      apiKey: token
    })
  );
  expect(result).toEqual({
    ok: true,
    status: 201,
    body: { data: { id: 'saved', apiKeyPreview: null } }
  });
});

it('refuses invalid imports before networking and does not write across a change of owner', async () => {
  const { run, current, owner, request, createProvider } = phone();
  for (const extra of [
    { origin: 'https://gateway.example/' },
    { origin: 'https://foo@gateway.example' },
    { origin: 'http://gateway.example' },
    { ticket: 'short' },
    { apiKey: token },
    { accountId: 'other' }
  ]) {
    expect(await run({ ...input, ...extra })).toMatchObject({ ok: false, status: 400 });
  }
  expect(request).not.toHaveBeenCalled();
  request.mockImplementation(async () => {
    current.mockResolvedValue({ ...owner, ownerId: 'other' });
    return Response.json({ token });
  });
  expect(await run(input)).toMatchObject({ ok: false, status: 403 });
  expect(createProvider).not.toHaveBeenCalled();
});

it('refuses stale tickets and invalid gateway replies without exposing response content', async () => {
  const { run, request, createProvider } = phone();
  for (const [status, body, expected] of [
    [410, { token }, 410],
    [302, { token }, 502],
    [200, { token: 'invalid' }, 502],
    [200, { token, baseUrl: 'https://wrong.example' }, 502]
  ] as const) {
    request.mockResolvedValueOnce(Response.json(body, { status }));
    const result = await run(input);
    expect(result).toMatchObject({ ok: false, status: expected });
    expect(JSON.stringify(result)).not.toContain(token);
  }
  expect(createProvider).not.toHaveBeenCalled();
});
