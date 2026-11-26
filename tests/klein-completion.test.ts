import { expect, it } from 'vitest';

const completion = () =>
  import(
    new URL('../packages/plugins/src/modules/klein/compiler/completion.mjs', import.meta.url).href
  );
const call = (...arguments_: string[]) => ({ callee: 'this.post', arguments: arguments_ });

it('shapes an extracted tool for the runtime and names what the runtime cannot execute', async () => {
  const { runtimeEntry } = await completion();
  const plain = runtimeEntry({
    name: 'post_api_records',
    description: 'one HTTP request',
    inputSchema: { type: 'object' },
    outputSchema: { type: 'object' },
    evidence: [{ path: 'api.ts', start: 3 }],
    request: {
      method: 'POST',
      path: '/records',
      body: { title: { arg: 'body_title' } },
      query: { dry: { literal: '1' } },
      query_encoding: 'scalar',
      cache_bust: true,
      response: { fields: { data: '' }, mode: 'auto' }
    }
  });
  expect(plain).toEqual({
    entry: {
      name: 'post_api_records',
      request: {
        method: 'POST',
        path: '/records',
        body: { title: { arg: 'body_title' } },
        query: { dry: { literal: '1' } }
      }
    },
    blocking: [],
    reads: false
  });
  expect(runtimeEntry({ name: 'me', request: { method: 'GET', path: '/me' } }).reads).toBe(true);
  expect(
    runtimeEntry({
      name: 'search',
      request: {
        method: 'GET',
        path: '/search',
        query: { a: { arg: 'a' } },
        query_encoding: 'jquery'
      }
    }).blocking
  ).toEqual(['query_encoding']);
  // A DOM-bound URL and request headers exist only in the compiler's vocabulary.
  const bound = runtimeEntry({
    name: 'dom',
    request: {
      method: 'GET',
      path_binding: { parts: [{ dom: {} }] },
      headers: { 'X-Request': { arg: 'x_request' } },
      csrf: { header: 'X-CSRF' }
    }
  });
  expect(bound.blocking).toEqual(['path_binding', 'headers', 'csrf']);
  expect(bound.entry.request).toEqual({ method: 'GET' });
  // The multipart contract is shared when the compiler used its exact form.
  const multipart = runtimeEntry({
    name: 'issue',
    request: {
      method: 'POST',
      path: '/issues',
      encoding: 'form-data',
      native_fields: { _token: { opaque: true } }
    }
  });
  expect(multipart.blocking).toEqual([]);
  expect(multipart.entry.request.encoding).toBe('form-data');
  expect(
    runtimeEntry({ name: 'legacy', request: { method: 'POST', path: '/issues', encoding: 'form' } })
      .blocking
  ).toEqual(['encoding']);
});

it('drafts a runtime entry from a request line the compiler kept as source text', async () => {
  const { draftEntry } = await completion();
  expect(
    draftEntry(
      call('`/api/workspaces/${workspaceSlug}/projects/${projectId}/cycles/`', 'data'),
      'POST'
    )
  ).toEqual({
    entry: {
      name: expect.stringMatching(
        /^post_api_workspaces_workspaceSlug_projects_projectId_cycles_[a-f0-9]{8}$/
      ),
      request: {
        method: 'POST',
        path: '/api/workspaces/{workspaceSlug}/projects/{projectId}/cycles/',
        body: { arg: 'body' }
      }
    }
  });
  // Template and quoted forms agree, and query arguments stay separate from the path.
  const analytics = draftEntry(
    call('`/analytics?type=${analytic_type}&mode=list&scope=${scope}`'),
    'GET'
  );
  expect(analytics.entry.request).toEqual({
    method: 'GET',
    path: '/analytics',
    query: { type: { arg: 'analytic_type' }, mode: { literal: 'list' }, scope: { arg: 'scope' } }
  });
  expect(draftEntry(call('"/api/users/me/"'), 'GET').entry.request).toEqual({
    method: 'GET',
    path: '/api/users/me/'
  });
  // Without a payload argument a write sends no body.
  expect(draftEntry(call('`/api/issues/${id}/`'), 'DELETE').entry.request).toEqual({
    method: 'DELETE',
    path: '/api/issues/{id}/'
  });
});

it('leaves anything but a plain request line to the author', async () => {
  const { draftEntry } = await completion();
  for (const line of [
    // A variable or a member expression is not a request line the author can trust.
    'url',
    '`/api/workspaces/${workspace.slug}/projects/`',
    '`/api/workspaces/${slug()}/`',
    // Only a same-origin path belongs in a task graph.
    'https://example.com/api/users/',
    '//cdn.example.com/api/users/',
    '`/api/users/${id}` + "?page=" + page',
    '<credential-related source expression; see source>',
    // Queries the runtime cannot express are left to the source as well.
    '`/search?q=${a ? b : c}`',
    '`/search?flag`',
    '`/search?bad=%E0%A4%A`'
  ])
    expect(draftEntry(call(line, 'data'), 'POST'), line).toBeNull();
  expect(draftEntry(call('`/api/users/`'), 'get')).toBeNull();
  expect(draftEntry(undefined, 'GET')).toBeNull();
  expect(draftEntry(call('`/api/users/`'), undefined)).toBeNull();
});

it('reconciles a page of extraction with the runtime contract', async () => {
  const { reconcile } = await completion();
  const validateRequest = (request: { path?: string }) => {
    if (typeof request.path !== 'string') throw Error('REQUEST_PATH');
  };
  const extracted = reconcile(
    {
      tools: [
        { name: 'me', request: { method: 'GET', path: '/me' } },
        { name: 'dom', request: { method: 'GET', path_binding: {} } },
        { name: 'bare', request: { method: 'GET' } }
      ],
      interfaces: [
        { method: 'POST', call: call('`/records`', 'data') },
        { method: 'POST', call: call('url') }
      ],
      dependencies: [{ outputPointer: '/data/id' }, { outputPointer: '/database/id' }, {}]
    },
    validateRequest
  );
  expect(extracted.tools[0].runtime).toEqual({
    entry: { name: 'me', request: { method: 'GET', path: '/me' } },
    reads: true,
    blocking: [],
    compatible: true
  });
  expect(extracted.tools[1].runtime).toMatchObject({
    compatible: false,
    blocking: ['path_binding'],
    reason: 'the runtime cannot execute path_binding'
  });
  // Nothing was dropped here; the runtime's own validator rejects the entry as it is.
  expect(extracted.tools[2].runtime).toMatchObject({
    compatible: false,
    blocking: [],
    reason: 'REQUEST_PATH'
  });
  expect(extracted.interfaces[0].draft).toMatchObject({ compatible: true });
  expect(extracted.interfaces[0].draft.entry.request.path).toBe('/records');
  expect(extracted.interfaces[1]).not.toHaveProperty('draft');
  // Entries read the response body itself, so pointers no longer start at the compiler's
  // `data` projection.
  expect(extracted.dependencies).toEqual([
    { outputPointer: '/id' },
    { outputPointer: '/database/id' },
    {}
  ]);
});
