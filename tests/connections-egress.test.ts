import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { Context } from '@keeco/cordis';
import type { Obligation, OperationManifest } from '@keeco/contracts';
import {
  bindPublicCatalogFetch,
  EgressError,
  EgressService,
  runWithAuthorizedFetch,
  type EgressAuditEntry,
  type ProviderDefinition
} from '@keeco/connections';

const provider: ProviderDefinition = {
  id: 'github',
  title: 'GitHub',
  appTypes: ['product'],
  clientTypes: ['public'],
  authMethods: ['device-code'],
  scopes: {},
  endpoints: { origins: ['https://api.github.com'] },
  hooks: {}
};

function operationOf(overrides: Partial<OperationManifest> = {}): OperationManifest {
  return {
    id: 'repos-list',
    title: '查看仓库',
    version: '1.0.0',
    effect: 'none',
    requiredScopes: [],
    dataClasses: [],
    resourceType: 'github.repository',
    inputSchema: {},
    timeoutMs: 5_000,
    ...overrides
  };
}

function bindFetch(
  service: EgressService,
  overrides: {
    obligations?: readonly Obligation[];
    provider?: ProviderDefinition;
    operation?: OperationManifest;
    credential?: () => Promise<unknown>;
  } = {}
) {
  return service.bind({
    tenantId: 'tenant-1',
    connectionId: 'conn-1',
    provider: overrides.provider ?? provider,
    operation: overrides.operation ?? operationOf(),
    call: { runId: 'run-1', callId: 'call-1' },
    obligations: overrides.obligations ?? [],
    credential: { read: overrides.credential ?? (async () => ({ accessToken: 'token-1' })) }
  });
}

let fetchImpl: ReturnType<typeof vi.fn>;

beforeEach(() => {
  fetchImpl = vi.fn();
  vi.stubGlobal('fetch', fetchImpl);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('anonymous public catalog', () => {
  const baseUrl = 'https://catalog.example/vendor/registry/';
  const url = baseUrl + 'manifest.json';
  const input = {
    tenantId: 'tenant-1',
    connectionId: 'conn-1',
    provider,
    signal: new AbortController().signal,
    call: { runId: null, callId: 'permissions' },
    validate: async () => undefined
  };

  it('confines reads to a canonical HTTPS directory without user-controlled headers or redirects', async () => {
    const egress = new EgressService(new Context());
    const send = vi.fn(async () => new Response(null, { status: 302, headers: { location: url } }));
    const prepare = vi.fn(async () => ({ send }));
    const source = { baseUrl, transport: { prepare } };
    for (const base of [
      'http://catalog.example/vendor/',
      'https://a@catalog.example/vendor/',
      baseUrl + '?x',
      baseUrl + '../'
    ])
      expect(() => bindPublicCatalogFetch(egress, { ...source, baseUrl: base }, input)).toThrow(
        EgressError
      );
    const fetch = bindPublicCatalogFetch(egress, source, input);
    for (const target of [
      'https://api.github.com/manifest.json',
      baseUrl.replace('registry/', 'registry-extra/') + 'manifest.json',
      baseUrl + '../manifest.json',
      baseUrl + '%2e%2e/manifest.json',
      baseUrl + 'services/%2Fname.json',
      url + '?',
      url + '#secret'
    ])
      await expect(fetch(target)).rejects.toMatchObject({ code: 'egress_origin_refused' });
    for (const init of [
      { method: 'POST', body: 'x' },
      { credentials: 'include' },
      { headers: { cookie: 'session' } },
      { headers: { authorization: 'Bearer private' } },
      { headers: { 'x-api-key': 'secret' } }
    ] satisfies RequestInit[])
      await expect(fetch(url, init)).rejects.toMatchObject({ code: 'egress_request_failed' });
    expect(prepare).not.toHaveBeenCalled();
    await expect(fetch(url)).rejects.toMatchObject({ code: 'egress_redirect_refused' });
    expect(send).toHaveBeenCalledOnce();
    expect(egress.auditLog()[0]).toMatchObject({
      activity: 'application-read',
      activityId: 'permissions',
      runId: null,
      callId: null,
      operation: 'public-catalog',
      url: 'https://catalog.example'
    });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it.each(['network', 'authorization', 'audit'])(
    'only permits fallback on a network failure (%s)',
    async (failure) => {
      const denied = new Error('disconnected');
      const egress = new EgressService(new Context(), {
        auditSink: (entry) => {
          if (failure === 'audit' && entry.outcome === 'response')
            throw new Error('audit unavailable');
        }
      });
      const send = vi.fn(async () => {
        if (failure === 'network') throw new Error('offline');
        return new Response('{}');
      });
      const fetch = bindPublicCatalogFetch(
        egress,
        { baseUrl, transport: { prepare: async () => ({ send }) } },
        {
          ...input,
          validate: async () => {
            if (failure === 'authorization') throw denied;
          }
        }
      );
      const result = runWithAuthorizedFetch(fetch, () => fetch(url).catch(() => 'fallback'));
      if (failure === 'network') await expect(result).resolves.toBe('fallback');
      if (failure === 'authorization') {
        await expect(result).rejects.toBe(denied);
        expect(send).not.toHaveBeenCalled();
      }
      if (failure === 'audit')
        await expect(result).rejects.toMatchObject({ code: 'egress_audit_failed' });
      await expect(fetch(url)).rejects.toMatchObject({ code: 'egress_request_failed' });
    }
  );
});

describe('egress gateway origin control (§4.5)', () => {
  it.each(['redirect', 'refresh'] as const)(
    'revalidates credential authority before a %s request',
    async (kind) => {
      fetchImpl
        .mockResolvedValueOnce(
          kind === 'redirect'
            ? new Response(null, { status: 307, headers: { location: '/next' } })
            : new Response(null, { status: 401 })
        )
        .mockResolvedValue(new Response('{}'));
      const revoked = new Error('connection_revoked');
      const read = vi.fn().mockResolvedValueOnce({ token: 'old' }).mockRejectedValue(revoked);
      const service = new EgressService(new Context(), {
        refresh: { refresh: async () => ({ token: 'new' }) }
      });
      await expect(
        bindFetch(service, { credential: read })('https://api.github.com/start')
      ).rejects.toBe(revoked);
      expect(fetchImpl).toHaveBeenCalledTimes(1);
    }
  );
  it('refuses targets outside the provider-declared origins without sending anything', async () => {
    const service = new EgressService(new Context());
    const fetch = bindFetch(service);
    await expect(fetch('https://evil.example/user')).rejects.toMatchObject({
      code: 'egress_origin_refused'
    });
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(fetch.boundOrigins).toEqual(['https://api.github.com']);
  });

  it('injects the credential server-side; the connector never sees the token', async () => {
    fetchImpl.mockResolvedValue(new Response('{}', { status: 200 }));
    const service = new EgressService(new Context());
    const fetch = bindFetch(service);
    const response = await fetch('https://api.github.com/user');
    expect(response.status).toBe(200);
    const sent = fetchImpl.mock.calls[0]![0] as Request;
    expect(sent.url).toBe('https://api.github.com/user');
    expect(sent.headers.get('authorization')).toBe('Bearer token-1');
  });

  it('honors a provider-specific credential injector instead of the default bearer', async () => {
    fetchImpl.mockResolvedValue(new Response('{}'));
    const service = new EgressService(new Context());
    const fetch = bindFetch(service, {
      provider: {
        ...provider,
        hooks: {
          injectCredential: (credential, request) =>
            new Request(request, {
              headers: {
                'x-provider-token': String((credential as { accessToken: string }).accessToken)
              }
            })
        }
      }
    });
    await fetch('https://api.github.com/user');
    const sent = fetchImpl.mock.calls[0]![0] as Request;
    expect(sent.headers.get('x-provider-token')).toBe('token-1');
    expect(sent.headers.get('authorization')).toBeNull();
  });

  it('refuses cross-origin redirects hop by hop and audits the refusal', async () => {
    fetchImpl.mockResolvedValue(
      new Response(null, { status: 302, headers: { location: 'https://evil.example/next' } })
    );
    const entries: EgressAuditEntry[] = [];
    const service = new EgressService(new Context(), {
      auditSink: (entry) => entries.push(entry)
    });
    const fetch = bindFetch(service);
    await expect(fetch('https://api.github.com/user')).rejects.toMatchObject({
      code: 'egress_redirect_refused'
    });
    expect(entries.at(-1)).toMatchObject({
      outcome: 'refused',
      reason: 'cross-origin redirect',
      status: 302
    });
  });

  it('follows same-origin redirects as GET and returns the final response', async () => {
    fetchImpl
      .mockResolvedValueOnce(new Response(null, { status: 302, headers: { location: '/final' } }))
      .mockResolvedValueOnce(new Response('{"ok":true}', { status: 200 }));
    const service = new EgressService(new Context());
    const fetch = bindFetch(service);
    const response = await fetch('https://api.github.com/user');
    expect(response.status).toBe(200);
    expect((fetchImpl.mock.calls[1]![0] as Request).url).toBe('https://api.github.com/final');
    expect((fetchImpl.mock.calls[1]![0] as Request).method).toBe('GET');
  });

  it('refuses redirects between two declared origins without forwarding credentials', async () => {
    fetchImpl.mockResolvedValue(
      new Response(null, {
        status: 302,
        headers: { location: 'https://github.com/next' }
      })
    );
    const fetch = bindFetch(new EgressService(new Context()), {
      provider: {
        ...provider,
        endpoints: { origins: ['https://api.github.com', 'https://github.com'] }
      }
    });
    await expect(fetch('https://api.github.com/user')).rejects.toMatchObject({
      code: 'egress_redirect_refused'
    });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('preserves Request input and 307 method/body when following same-origin redirects', async () => {
    const sent: Array<{ url: string; method: string; body: string; accept: string | null }> = [];
    fetchImpl.mockImplementation(async (request: Request) => {
      sent.push({
        url: request.url,
        method: request.method,
        body: await request.text(),
        accept: request.headers.get('accept')
      });
      return sent.length === 1
        ? new Response(null, { status: 307, headers: { location: '/next' } })
        : new Response('{}');
    });
    const fetch = bindFetch(new EgressService(new Context()));
    await fetch(
      new Request('https://api.github.com/repos', {
        method: 'POST',
        body: 'repository-data',
        headers: { accept: 'application/json' }
      })
    );
    expect(sent).toEqual([
      {
        url: 'https://api.github.com/repos',
        method: 'POST',
        body: 'repository-data',
        accept: 'application/json'
      },
      {
        url: 'https://api.github.com/next',
        method: 'POST',
        body: 'repository-data',
        accept: 'application/json'
      }
    ]);
  });

  it('does not send an already aborted Request or read its credential', async () => {
    const read = vi.fn(async () => ({ token: 'secret' }));
    fetchImpl.mockResolvedValue(new Response('{}'));
    const fetch = bindFetch(new EgressService(new Context()), { credential: read });
    await expect(
      fetch(
        new Request('https://api.github.com/user', {
          signal: AbortSignal.abort()
        })
      )
    ).rejects.toBeDefined();
    expect(read).not.toHaveBeenCalled();
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe('egress data-class obligations (§4.5 step 5)', () => {
  it('enforces every egress-check obligation, including delegation restrictions', () => {
    expect(() =>
      bindFetch(new EgressService(new Context()), {
        operation: operationOf({ dataClasses: ['enterprise-read'] }),
        obligations: [
          { kind: 'egress-check', dataClasses: ['enterprise-read'] },
          { kind: 'egress-check', dataClasses: ['personal-read'] }
        ]
      })
    ).toThrowError(EgressError);
  });
  it('refuses at bind time when approved classes do not cover the operation', () => {
    const service = new EgressService(new Context());
    expect(() =>
      bindFetch(service, {
        operation: operationOf({ dataClasses: ['enterprise-read', 'external-write'] }),
        obligations: [{ kind: 'egress-check', dataClasses: ['enterprise-read'] }]
      })
    ).toThrowError(EgressError);
    try {
      bindFetch(service, {
        operation: operationOf({ dataClasses: ['external-write'] }),
        obligations: [{ kind: 'egress-check', dataClasses: ['personal-read'] }]
      });
      expect.unreachable();
    } catch (error) {
      expect((error as EgressError).code).toBe('egress_data_class_refused');
    }
  });

  it('sends when every data class of the operation is approved', async () => {
    fetchImpl.mockResolvedValue(new Response('{}'));
    const service = new EgressService(new Context());
    const fetch = bindFetch(service, {
      operation: operationOf({ dataClasses: ['enterprise-read'] }),
      obligations: [{ kind: 'egress-check', dataClasses: ['enterprise-read', 'personal-read'] }]
    });
    expect((await fetch('https://api.github.com/orgs/x')).status).toBe(200);
  });
});

describe('egress 401 refresh coordination (§4.5 step 4)', () => {
  it.each(['idempotent', 'external-unknown'] as const)(
    'returns 401 without refreshing or replaying an operation with effect %s',
    async (effect) => {
      fetchImpl.mockImplementation(async () => new Response('unauthorized', { status: 401 }));
      const refresh = vi.fn(async () => ({ accessToken: 'token-2' }));
      const entries: EgressAuditEntry[] = [];
      const service = new EgressService(new Context(), {
        refresh: { refresh },
        auditSink: (entry) => entries.push(entry)
      });
      const fetch = bindFetch(service, { operation: operationOf({ effect }) });
      try {
        const response = await fetch('https://api.github.com/user', {
          method: 'POST',
          body: 'change'
        });
        expect(response.status).toBe(401);
        expect(await response.text()).toBe('unauthorized');
        expect(fetchImpl).toHaveBeenCalledTimes(1);
        expect(refresh).not.toHaveBeenCalled();
        expect(entries.map((entry) => entry.outcome)).toEqual(['prepared', 'response']);
      } finally {
        fetch.close?.();
      }
    }
  );

  it('refreshes exactly once and retries with the refreshed credential', async () => {
    fetchImpl
      .mockResolvedValueOnce(new Response('unauthorized', { status: 401 }))
      .mockResolvedValueOnce(new Response('{"ok":true}'));
    const refresh = vi.fn(async () => ({ accessToken: 'token-2' }));
    const entries: EgressAuditEntry[] = [];
    const service = new EgressService(new Context(), {
      refresh: { refresh },
      auditSink: (entry) => entries.push(entry)
    });
    const fetch = bindFetch(service);
    const response = await fetch('https://api.github.com/user');
    expect(response.status).toBe(200);
    expect(refresh).toHaveBeenCalledWith({
      tenantId: 'tenant-1',
      connectionId: 'conn-1',
      signal: expect.any(AbortSignal)
    });
    expect((fetchImpl.mock.calls[0]![0] as Request).headers.get('authorization')).toBe(
      'Bearer token-1'
    );
    expect((fetchImpl.mock.calls[1]![0] as Request).headers.get('authorization')).toBe(
      'Bearer token-2'
    );
    expect(entries.map((entry) => entry.outcome)).toEqual([
      'prepared',
      'response',
      'prepared',
      'response'
    ]);
    expect(entries.at(-1)?.status).toBe(200);
  });

  it('passes the revision actually sent and rereads the committed credential before retry', async () => {
    let revision = 1;
    const refresh = vi.fn(async () => ({ accessToken: 'outdated-hook-result' }));
    fetchImpl
      .mockImplementationOnce(async () => {
        revision = 2;
        return new Response(null, { status: 401 });
      })
      .mockResolvedValue(new Response('{}'));
    const fetch = new EgressService(new Context()).bind({
      tenantId: 'tenant-1',
      connectionId: 'conn-1',
      provider,
      operation: operationOf(),
      call: { runId: 'run', callId: 'call' },
      obligations: [],
      refresh: { refresh },
      credential: {
        read: async () => null,
        readSnapshot: async () => ({ credential: { accessToken: `token-${revision}` }, revision })
      }
    });
    expect((await fetch('https://api.github.com/user')).status).toBe(200);
    expect(refresh).toHaveBeenCalledWith(expect.objectContaining({ expectedRevision: 1 }));
    expect((fetchImpl.mock.calls[1]![0] as Request).headers.get('authorization')).toBe(
      'Bearer token-2'
    );
  });

  it('disables recursive refresh for token and authorization requests', async () => {
    fetchImpl.mockResolvedValue(new Response(null, { status: 401 }));
    const refresh = vi.fn(async () => ({ token: 'new' }));
    const fetch = new EgressService(new Context(), { refresh: { refresh } }).bind({
      tenantId: 'tenant-1',
      connectionId: 'conn-1',
      provider,
      operation: operationOf(),
      call: { runId: 'run', callId: 'call' },
      obligations: [],
      refresh: false,
      credential: { read: async () => null }
    });
    expect((await fetch('https://api.github.com/user')).status).toBe(401);
    expect(refresh).not.toHaveBeenCalled();
  });

  it('returns the 401 response honestly when no refresh is possible', async () => {
    fetchImpl.mockResolvedValue(new Response('unauthorized', { status: 401 }));
    const service = new EgressService(new Context(), {
      refresh: { refresh: async () => null }
    });
    const fetch = bindFetch(service);
    const response = await fetch('https://api.github.com/user');
    expect(response.status).toBe(401);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });
});

describe('egress failure and audit boundaries (§4.5 step 6)', () => {
  it('keeps the operation deadline connected after intermediate Requests are garbage-collected', async () => {
    const { stdout } = await promisify(execFile)(
      process.execPath,
      [
        '--expose-gc',
        '--input-type=module',
        '-e',
        `
      import { Context } from '@keeco/cordis';
      import { EgressService } from '@keeco/connections';
      globalThis.fetch = (request) => new Promise((resolve, reject) => {
        request.signal.addEventListener('abort', () => reject(new Error('timeout')));
        setTimeout(() => globalThis.gc(), 5);
        setTimeout(() => resolve(new Response('deadline lost')), 200);
      });
      const service = new EgressService(new Context());
      try {
        await service.bind({
          tenantId: 'tenant', connectionId: 'connection',
          provider: { id: 'provider', endpoints: { origins: ['https://example.com'] }, hooks: {} },
          operation: { id: 'operation', timeoutMs: 60, dataClasses: [] },
          call: { runId: 'run', callId: 'call' }, obligations: [],
          credential: { read: async () => ({ token: 'fixture' }) }
        })('https://example.com');
        console.log('deadline lost');
      } catch (error) { console.log(error.code); }
    `
      ],
      { timeout: 5_000 }
    );
    expect(stdout.trim()).toBe('egress_request_failed');
  });
  it('does not retain query tokens or fragments in audit URLs', async () => {
    fetchImpl.mockResolvedValue(new Response('{}'));
    const service = new EgressService(new Context());
    await bindFetch(service)('https://api.github.com/user?access_token=secret#private');
    expect(service.auditLog()[0]?.url).toBe('https://api.github.com');
  });
  it('maps network failures to egress_request_failed with a network-error audit entry', async () => {
    fetchImpl.mockRejectedValue(new TypeError('fetch failed'));
    const entries: EgressAuditEntry[] = [];
    const service = new EgressService(new Context(), {
      auditSink: (entry) => entries.push(entry)
    });
    const fetch = bindFetch(service);
    await expect(fetch('https://api.github.com/user')).rejects.toMatchObject({
      code: 'egress_request_failed'
    });
    expect(entries.at(-1)).toMatchObject({ outcome: 'network-error', status: null });
  });

  it('enforces the operation deadline from the trusted manifest', async () => {
    fetchImpl.mockImplementation(
      (request: Request) =>
        new Promise<Response>((_resolve, reject) => {
          request.signal.addEventListener('abort', () =>
            reject(new DOMException('Timeout', 'TimeoutError'))
          );
        })
    );
    const service = new EgressService(new Context());
    const fetch = bindFetch(service, { operation: operationOf({ timeoutMs: 30 }) });
    await expect(fetch('https://api.github.com/user')).rejects.toMatchObject({
      code: 'egress_request_failed'
    });
  }, 10_000);

  it('keeps a bounded diagnostic ring while durable sink failures refuse requests', async () => {
    fetchImpl.mockResolvedValue(new Response('{}'));
    const service = new EgressService(new Context(), {
      auditCapacity: 2,
      auditSink: () => {
        throw new Error('sink down');
      }
    });
    const fetch = bindFetch(service);
    for (const path of ['a', 'b', 'c'])
      await expect(fetch(`https://api.github.com/${path}`)).rejects.toMatchObject({
        code: 'egress_audit_failed'
      });
    const log = service.auditLog();
    expect(log).toHaveLength(2);
    expect(log[0]!.url).toBe('https://api.github.com');
    expect(log[1]!.url).toBe('https://api.github.com');
  });
});
