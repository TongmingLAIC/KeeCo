import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  discardUnsentOriginal,
  downloadAgentAttachment,
  getAgentAttachment,
  getAgentAttachmentTextWindow,
  retryAgentAttachmentParsing,
  uploadAgentAttachment,
  uploadMeetingAudio
} from './agentAttachments';
import { setClientApp } from './clientApp';
import { clearSessionHint, markSessionAbsent, markSessionPresent } from './session';

const fetchMock = vi.fn();

describe('agent attachment API', () => {
  beforeEach(() => {
    vi.stubGlobal('fetch', fetchMock);
    markSessionPresent();
    setClientApp('app');
  });

  afterEach(() => {
    fetchMock.mockReset();
    markSessionAbsent();
    clearSessionHint();
    setClientApp('admin');
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('uses a one-time file grant and never retries a denied or expired selection as an upload', async () => {
    const token = 'fsel_' + 'a'.repeat(32);
    const authorizeOriginal = vi
      .fn()
      .mockResolvedValueOnce({ token })
      .mockRejectedValueOnce(new Error('local_file_denied'))
      .mockResolvedValueOnce({ token });
    vi.stubGlobal('keecoHost', {
      version: 1,
      getStatus: vi.fn(),
      onStatus: vi.fn(),
      localFiles: { authorizeOriginal }
    });
    const file = new File(['local text'], 'note.txt', { type: 'text/plain' });
    fetchMock
      .mockResolvedValueOnce(Response.json({ id: 'original' }))
      .mockResolvedValueOnce(Response.json({ error: { message: 'expired' } }, { status: 403 }));
    expect(await uploadAgentAttachment(file)).toMatchObject({ id: 'original', originalFile: true });
    expect(authorizeOriginal).toHaveBeenCalledWith(file);
    await expect(uploadAgentAttachment(file)).rejects.toThrow('已取消文件授权');
    await expect(uploadAgentAttachment(file)).rejects.toThrow();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    for (const [, init] of fetchMock.mock.calls)
      expect(JSON.parse(init.body)).toEqual({ originalToken: token, mediaType: 'text/plain' });
    fetchMock.mockResolvedValueOnce(Response.json({ status: 'deleted' }));
    await discardUnsentOriginal('original');
    expect(String(fetchMock.mock.calls[2]![0])).toContain(
      '/api/v1/artifacts/original?unreferencedOriginal=1'
    );
    expect(fetchMock.mock.calls[2]![1].method).toBe('DELETE');
  });

  it('only falls back to multipart when the desktop host confirms a memory-backed file', async () => {
    const host = { version: 1, getStatus: vi.fn(), onStatus: vi.fn(), localFiles: {} };
    vi.stubGlobal('keecoHost', host);
    const file = new File(['pasted text'], 'paste.md');
    await expect(uploadAgentAttachment(file)).rejects.toThrow('重启或更新');
    expect(fetchMock).not.toHaveBeenCalled();
    host.localFiles = { authorizeOriginal: vi.fn().mockResolvedValue(null) };
    fetchMock.mockResolvedValueOnce(Response.json({ id: 'paste' }));
    await expect(uploadAgentAttachment(file)).resolves.toEqual({ id: 'paste' });
    expect(fetchMock.mock.calls[0]?.[1].body).toBeInstanceOf(FormData);
  });

  it('does not redeem a file grant if the caller stops during authorization', async () => {
    const caller = new AbortController();
    vi.stubGlobal('keecoHost', {
      version: 1,
      getStatus: vi.fn(),
      onStatus: vi.fn(),
      localFiles: {
        authorizeOriginal: async () => {
          caller.abort();
          return { token: 'fsel_' + 'a'.repeat(32) };
        }
      }
    });
    await expect(
      uploadAgentAttachment(new File(['test'], 'note.docx'), caller.signal)
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('uploads one file as browser-owned multipart data', async () => {
    fetchMock.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          id: 'attachment-1',
          name: 'brief.md',
          mediaType: 'text/markdown',
          sizeBytes: 7,
          contentDigest: `sha256:${'a'.repeat(64)}`,
          extractedCharacters: 7,
          truncated: false,
          status: 'ready',
          preview: '# Brief',
          createdAt: '2026-08-19T03:00:00Z'
        }),
        { status: 201, headers: { 'Content-Type': 'application/json' } }
      )
    );
    const file = new File(['# Brief'], 'brief.md', { type: 'text/markdown' });

    const signal = new AbortController().signal;
    const result = await uploadAgentAttachment(file, signal);

    expect(result.id).toBe('attachment-1');
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(new URL(String(url), 'http://localhost').pathname).toBe(
      '/api/self/v1/agent-attachments'
    );
    expect(init.method).toBe('POST');
    expect(init.signal).toBe(signal);
    expect(init.body).toBeInstanceOf(FormData);
    const uploadedFile = (init.body as FormData).get('file') as File;
    expect(uploadedFile.name).toBe(file.name);
    expect(uploadedFile.type).toBe(file.type);
    expect(uploadedFile.size).toBe(file.size);
    expect((init.headers as Record<string, string>)['Content-Type']).toBeUndefined();
    expect((init.headers as Record<string, string>)['X-TLAIC-Client-App']).toBe('app');
  });

  it('carries the original meeting and capture identity on the existing multipart route', async () => {
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ id: 'server-artifact' }), {
        status: 201,
        headers: { 'Content-Type': 'application/json' }
      })
    );
    await uploadMeetingAudio(
      new File(['audio'], 'record.webm'),
      'original-session',
      'original-capture'
    );
    const url = new URL(String(fetchMock.mock.calls[0][0]), 'http://localhost');
    expect(url.pathname).toBe('/api/self/v1/agent-attachments');
    expect(url.searchParams.get('meetingSessionId')).toBe('original-session');
    expect(url.searchParams.get('meetingCaptureId')).toBe('original-capture');
  });

  it('loads parsed content through the owner-scoped query route', async () => {
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ id: 'attachment-1', content: 'parsed body' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' }
      })
    );

    await expect(getAgentAttachment('attachment-1')).resolves.toMatchObject({
      id: 'attachment-1',
      content: 'parsed body'
    });
    const url = new URL(String(fetchMock.mock.calls[0][0]), 'http://localhost');
    expect(url.pathname).toBe('/api/self/v1/agent-attachments/detail');
    expect(url.searchParams.get('attachmentId')).toBe('attachment-1');
  });

  it('requests a bounded text window pinned to source and parsing digests', async () => {
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ id: 'attachment-1', content: '后续正文', nextOffset: 104 }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' }
      })
    );
    const source = `sha256:${'a'.repeat(64)}`;
    const parsed = `sha256:${'b'.repeat(64)}`;
    await expect(
      getAgentAttachmentTextWindow('attachment-1', source, parsed, 100, 4)
    ).resolves.toMatchObject({
      content: '后续正文',
      nextOffset: 104
    });
    const url = new URL(String(fetchMock.mock.calls[0][0]), 'http://localhost');
    expect(url.pathname).toBe('/api/self/v1/agent-attachments/text');
    expect(url.searchParams.get('attachmentId')).toBe('attachment-1');
    expect(url.searchParams.get('contentDigest')).toBe(source);
    expect(url.searchParams.get('parseDigest')).toBe(parsed);
    expect(url.searchParams.get('offset')).toBe('100');
    expect(url.searchParams.get('limit')).toBe('4');
  });

  it('retries parsing the saved original through an owner-scoped command', async () => {
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ id: 'attachment-1', status: 'ready' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' }
      })
    );
    await expect(retryAgentAttachmentParsing('attachment-1')).resolves.toMatchObject({
      id: 'attachment-1',
      status: 'ready'
    });
    const [rawURL, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    const url = new URL(rawURL, 'http://localhost');
    expect(url.pathname).toBe('/api/self/v1/agent-attachments/parse/retry');
    expect(url.searchParams.get('attachmentId')).toBe('attachment-1');
    expect(init.method).toBe('POST');
  });

  it('downloads bytes through the client-scoped transport and preserves the real filename', async () => {
    vi.useFakeTimers();
    const createObjectURL = vi.fn(() => 'blob:test-file');
    const revokeObjectURL = vi.fn();
    vi.stubGlobal(
      'URL',
      class extends URL {
        static createObjectURL = createObjectURL;
        static revokeObjectURL = revokeObjectURL;
      }
    );
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (
      this: HTMLAnchorElement
    ) {
      expect(this.download).toBe('班组交接.pptx');
      expect(this.href).toBe('blob:test-file');
    });
    fetchMock
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ id: 'export-1', name: '班组交接.pptx' }), {
          headers: { 'Content-Type': 'application/json' }
        })
      )
      .mockResolvedValueOnce(new Response('actual-pptx-bytes'));
    await downloadAgentAttachment('export-1');
    const [url, init] = fetchMock.mock.calls[1] as [string, RequestInit];
    expect(new URL(url, 'http://localhost').pathname).toBe(
      '/api/self/v1/agent-attachments/download'
    );
    expect((init.headers as Record<string, string>)['X-TLAIC-Client-App']).toBe('app');
    expect(click).toHaveBeenCalledOnce();
    expect(createObjectURL).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1000);
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:test-file');
  });

  it('stops a cancelled attachment download before clicking a link', async () => {
    const controller = new AbortController();
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    const createObjectURL = vi.fn(() => 'blob:cancelled-file');
    vi.stubGlobal(
      'URL',
      class extends URL {
        static createObjectURL = createObjectURL;
      }
    );
    const response = new Response('bytes');
    vi.spyOn(response, 'blob').mockImplementation(async () => {
      controller.abort();
      return new Blob(['bytes']);
    });
    fetchMock.mockResolvedValueOnce(response);

    await expect(
      downloadAgentAttachment('attachment-1', 'report.pdf', controller.signal)
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(fetchMock.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
    expect(createObjectURL).not.toHaveBeenCalled();
    expect(click).not.toHaveBeenCalled();
  });
});
