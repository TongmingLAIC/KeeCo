import { lookup } from 'node:dns/promises';
import { isIP, type Socket } from 'node:net';
import { Agent as HttpAgent, request as httpRequest, type ClientRequest } from 'node:http';
import { Agent as HttpsAgent, request as httpsRequest } from 'node:https';
import {
  parseJSONRPCMessage,
  serializeMessage,
  type JSONRPCMessage,
  type Transport,
  type FetchLike
} from '@modelcontextprotocol/client';
import {
  McpBoundaryError,
  type ApprovedMcpConnection,
  type McpLimits,
  type McpOwnedProcess
} from './types.js';

/** Uses a host-owned child; the SDK never spawns a disposable probe or inherits environment. */
export class McpStdioTransport implements Transport {
  // SDK negotiation recognizes stdio by these accessors. The host drains diagnostics
  // and does not expose a PID; no spawn parameters are supplied, so probes stay in
  // this already-owned process rather than creating a disposable sibling.
  readonly stderr = null;
  readonly pid = undefined;
  onclose?: () => void;
  onerror?: (error: Error) => void;
  onmessage?: (message: JSONRPCMessage) => void;
  private started = false;
  private closed = false;
  private closing: Promise<void> | undefined;
  private reading: Promise<void> | undefined;
  private writing: Promise<void> = Promise.resolve();
  private readonly pendingWrites = new Set<Promise<void>>();
  constructor(
    private readonly child: McpOwnedProcess,
    private readonly limit: number
  ) {}
  async start() {
    if (this.started) throw new McpBoundaryError('transport_already_started');
    this.started = true;
    // Drain diagnostics without retaining or forwarding untrusted text/secrets.
    this.child.stderr.resume();
    this.reading = this.readLoop();
    void this.child.exited.then(
      () => {
        if (!this.closed) this.onclose?.();
      },
      () => this.onerror?.(new McpBoundaryError('process_failure'))
    );
  }
  private async readLoop() {
    let pending = Buffer.alloc(0);
    try {
      for await (const bytes of this.child.stdout) {
        const chunk = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
        let offset = 0;
        for (;;) {
          const newline = chunk.indexOf(10, offset);
          const end = newline < 0 ? chunk.length : newline;
          if (pending.length + end - offset > this.limit) throw new McpBoundaryError('frame_limit');
          pending = Buffer.concat([pending, chunk.subarray(offset, end)]);
          if (newline < 0) break;
          if (pending.length === 0) throw new McpBoundaryError('stdout_pollution');
          const message = parseJSONRPCMessage(
            JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(pending))
          );
          this.onmessage?.(message);
          pending = Buffer.alloc(0);
          offset = newline + 1;
        }
      }
      if (pending.length > 0 && !this.closed) throw new McpBoundaryError('truncated_frame');
      if (!this.closed) this.onclose?.();
    } catch {
      if (!this.closed) {
        this.onerror?.(new McpBoundaryError('stdio_protocol_failure'));
        // Do not await our own readLoop through close().
        void this.close().catch(() => this.onerror?.(new McpBoundaryError('cleanup_failed')));
      }
    }
  }
  async send(message: JSONRPCMessage) {
    if (this.closed) throw new McpBoundaryError('closed');
    if (this.pendingWrites.size >= 16) throw new McpBoundaryError('write_queue_limit');
    const bytes = serializeMessage(message);
    if (Buffer.byteLength(bytes) > this.limit) throw new McpBoundaryError('frame_limit');
    const writing = this.writing.then(
      () =>
        new Promise<void>((resolve, reject) => {
          if (this.closed) {
            reject(new McpBoundaryError('closed'));
            return;
          }
          this.child.stdin.write(bytes, (error) =>
            error ? reject(new McpBoundaryError('stdio_write_failure')) : resolve()
          );
        })
    );
    this.pendingWrites.add(writing);
    this.writing = writing.catch(() => undefined);
    try {
      await writing;
    } finally {
      this.pendingWrites.delete(writing);
    }
  }
  close(): Promise<void> {
    return (this.closing ??= (async () => {
      this.closed = true;
      // The trusted host must actively abort owned pipes and confirm process containment exit.
      try {
        await this.child.close();
        await Promise.allSettled([...this.pendingWrites]);
        await this.reading;
        await this.child.exited;
      } finally {
        // Terminate SDK requests even when ownership cleanup fails. The close
        // Promise still rejects; onclose is never a resource-release receipt.
        this.onclose?.();
      }
    })());
  }
}

function privateIpv4Octets(a: number, b: number, c: number, d: number): boolean {
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    a >= 224 ||
    (a === 168 && b === 63 && c === 129 && d === 16) || // Azure WireServer / IMDS
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 0 && (c === 0 || c === 2)) || // 192.0.0.0/24, 192.0.2.0/24 (TEST-NET-1)
    (a === 192 && b === 168) ||
    (a === 198 && (b === 18 || b === 19)) || // 198.18.0.0/15 (Benchmarking)
    (a === 198 && b === 51 && c === 100) || // 198.51.100.0/24 (TEST-NET-2)
    (a === 203 && b === 0 && c === 113) || // 203.0.113.0/24 (TEST-NET-3)
    (a === 100 && b >= 64 && b <= 127)
  );
}

function parseIpv6Groups(address: string): number[] | null {
  const bare = address.split('%', 1)[0]!.toLowerCase();
  const halves = bare.split('::');
  if (halves.length > 2) return null;
  const expand = (part: string): number[] | null => {
    if (!part) return [];
    const tokens = part.split(':');
    const out: number[] = [];
    for (let i = 0; i < tokens.length; i++) {
      const token = tokens[i]!;
      if (token.includes('.')) {
        if (i !== tokens.length - 1) return null;
        const octets = token.split('.').map(Number);
        if (octets.length !== 4 || octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255))
          return null;
        out.push((octets[0]! << 8) | octets[1]!, (octets[2]! << 8) | octets[3]!);
      } else {
        if (!/^[0-9a-f]{1,4}$/.test(token)) return null;
        out.push(Number.parseInt(token, 16));
      }
    }
    return out;
  };
  const left = expand(halves[0]!);
  const right = halves.length === 2 ? expand(halves[1]!) : [];
  if (!left || !right) return null;
  if (halves.length === 1) return left.length === 8 ? left : null;
  const missing = 8 - (left.length + right.length);
  if (missing < 1) return null;
  return [...left, ...new Array<number>(missing).fill(0), ...right];
}

function privateAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 6) {
    const groups = parseIpv6Groups(address);
    if (!groups) return true;
    const [g0, g1, g2, g3, g4, g5, g6, g7] = groups as [
      number,
      number,
      number,
      number,
      number,
      number,
      number,
      number
    ];
    if (g0 === 0x0064 && g1 === 0xff9b && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0)
      return privateIpv4Octets(g6 >> 8, g6 & 0xff, g7 >> 8, g7 & 0xff); // 64:ff9b::/96 well-known NAT64
    if ((g0 & 0xe000) !== 0x2000) return true; // non-global-unicast (::/96, ::ffff:0:0/96, 100::/64, 64:ff9b:1::/48, fc00::/7, fe80::/10, fec0::/10, ff00::/8, etc.)
    if (g0 === 0x2002) return true; // 2002::/16 6to4
    if (g0 === 0x2001 && g1 === 0x0000) return true; // 2001::/32 Teredo
    if (g0 === 0x2001 && g1 === 0x0002 && g2 === 0x0000) return true; // 2001:2::/48 benchmarking
    if (g0 === 0x2001 && ((g1 & 0xfff0) === 0x0010 || (g1 & 0xfff0) === 0x0020)) return true; // 2001:10::/28 ORCHID, 2001:20::/28 ORCHIDv2
    if (g0 === 0x2001 && g1 === 0x0db8) return true; // 2001:db8::/32 documentation
    return false;
  }
  if (family !== 4) return true;
  const octets = address.split('.').map(Number);
  if (octets.length !== 4 || octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255))
    return true;
  return privateIpv4Octets(octets[0]!, octets[1]!, octets[2]!, octets[3]!);
}
/** Address inspection only: no HTTP request, credentials, MCP connection or tool call. */
export async function inspectMcpHttpEndpoint(endpoint: string) {
  const url = new URL(endpoint);
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.hash)
    throw new McpBoundaryError('invalid_endpoint');
  const hostname = url.hostname.replace(/^\[|\]$/g, '');
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const addresses = [
      ...new Set(
        isIP(hostname)
          ? [hostname]
          : await Promise.race([
              lookup(hostname, { all: true }).then(
                (rows) => rows.map((row) => row.address),
                () => {
                  throw new McpBoundaryError('invalid_endpoint');
                }
              ),
              new Promise<never>((_resolve, reject) => {
                timer = setTimeout(() => reject(new McpBoundaryError('invalid_endpoint')), 5000);
                timer.unref();
              })
            ])
      )
    ];
    if (!addresses.length || addresses.length > 64 || addresses.some((address) => !isIP(address)))
      throw new McpBoundaryError('invalid_endpoint');
    return { url: url.href, addresses, privateNetwork: addresses.some(privateAddress) };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function readBoundedRequestBody(
  stream: ReadableStream<Uint8Array>,
  maxBytes: number,
  combinedSignal: AbortSignal,
  isClosed: () => boolean
): Promise<Uint8Array> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let done = false;
  try {
    for (;;) {
      if (isClosed()) throw new McpBoundaryError('closed');
      if (combinedSignal.aborted) throw new McpBoundaryError('http_transport_failure');
      let onAbort: (() => void) | undefined;
      let next: ReadableStreamReadResult<Uint8Array>;
      try {
        next = await Promise.race([
          reader.read(),
          new Promise<never>((_resolve, reject) => {
            onAbort = () =>
              reject(new McpBoundaryError(isClosed() ? 'closed' : 'http_transport_failure'));
            combinedSignal.addEventListener('abort', onAbort, { once: true });
          })
        ]);
      } finally {
        if (onAbort) combinedSignal.removeEventListener('abort', onAbort);
      }
      if (next.done) {
        done = true;
        break;
      }
      const chunk = next.value;
      if (chunk.byteLength === 0) continue;
      if (total + chunk.byteLength > maxBytes) throw new McpBoundaryError('frame_limit');
      total += chunk.byteLength;
      chunks.push(chunk);
    }
    return Buffer.concat(chunks, total);
  } catch (error) {
    if (error instanceof McpBoundaryError) throw error;
    throw new McpBoundaryError(isClosed() ? 'closed' : 'http_transport_failure');
  } finally {
    if (!done) void reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

/** DNS checked then socket pinned to the verified address, preventing lookup/use rebinding. */
export class McpPinnedHttp {
  readonly fetch: FetchLike;
  private readonly requests = new Map<ClientRequest, Promise<void>>();
  private readonly sockets = new Map<Socket, Promise<void>>();
  private readonly agent?: HttpAgent;
  private readonly closeController = new AbortController();
  private closed = false;
  constructor(
    private readonly approved: Extract<ApprovedMcpConnection['transport'], { kind: 'http' }>,
    private readonly limits: McpLimits,
    private readonly beforeRequest: () => Promise<Readonly<Record<string, string>>>,
    private readonly signal: AbortSignal,
    keepAlive = false
  ) {
    const endpoint = new URL(approved.url);
    if (
      !['http:', 'https:'].includes(endpoint.protocol) ||
      endpoint.username ||
      endpoint.password ||
      endpoint.hash ||
      approved.addresses.length === 0 ||
      approved.addresses.some((a) => !isIP(a))
    )
      throw new McpBoundaryError('invalid_endpoint');
    const Agent = endpoint.protocol === 'https:' ? HttpsAgent : HttpAgent;
    // Each transport owns its sockets. DNS admission still precedes every checkout by pinned IP.
    if (keepAlive) this.agent = new Agent({ keepAlive: true, maxFreeSockets: 1 });
    this.fetch = async (input, init) => {
      if (this.closed || signal.aborted) throw new McpBoundaryError('closed');
      const req = new Request(input, init);
      const url = new URL(req.url);
      if (
        url.origin !== endpoint.origin ||
        url.pathname !== endpoint.pathname ||
        url.username ||
        url.password
      )
        throw new McpBoundaryError('egress_denied');
      const leaseHeaders = await this.beforeRequest();
      const hostname = url.hostname.replace(/^\[|\]$/g, '');
      let addresses: string[];
      if (isIP(hostname)) {
        addresses = [hostname];
      } else {
        if (this.closed || signal.aborted) throw new McpBoundaryError('closed');
        if (req.signal.aborted) throw new McpBoundaryError('http_transport_failure');
        const lookupSignal = AbortSignal.any([signal, req.signal, this.closeController.signal]);
        let lookupTimer: ReturnType<typeof setTimeout> | undefined;
        let onLookupAbort: (() => void) | undefined;
        try {
          const resolved = await Promise.race([
            lookup(hostname, { all: true }).then(
              (rows) => rows.map((item) => item.address),
              () => {
                throw new McpBoundaryError(
                  this.closed || signal.aborted ? 'closed' : 'http_transport_failure'
                );
              }
            ),
            new Promise<never>((_resolve, reject) => {
              onLookupAbort = () =>
                reject(
                  new McpBoundaryError(
                    this.closed || signal.aborted ? 'closed' : 'http_transport_failure'
                  )
                );
              lookupSignal.addEventListener('abort', onLookupAbort, { once: true });
              lookupTimer = setTimeout(
                () => reject(new McpBoundaryError('http_transport_failure')),
                Math.min(5000, limits.timeoutMs)
              );
              lookupTimer.unref?.();
            })
          ]);
          addresses = [...new Set(resolved)];
        } finally {
          if (lookupTimer) clearTimeout(lookupTimer);
          if (onLookupAbort) lookupSignal.removeEventListener('abort', onLookupAbort);
        }
      }
      if (
        addresses.length === 0 ||
        addresses.length > 64 ||
        addresses.some(
          (a) =>
            !isIP(a) ||
            !approved.addresses.includes(a) ||
            (!approved.allowPrivateNetwork && privateAddress(a))
        )
      )
        throw new McpBoundaryError('network_not_approved');
      const address = addresses[0]!;
      const headers = new Headers(req.headers);
      for (const [name, value] of Object.entries(leaseHeaders)) headers.set(name, value);
      headers.set('host', url.host);
      const combined = AbortSignal.any([signal, req.signal, this.closeController.signal]);
      const body = req.body
        ? await readBoundedRequestBody(
            req.body,
            limits.maxFrameBytes,
            combined,
            () => this.closed || signal.aborted
          )
        : undefined;
      // The complete bounded body is already buffered. Match fetch's fixed-length
      // framing; some remote MCP gateways reset chunked JSON POST requests.
      if (body) {
        headers.delete('transfer-encoding');
        headers.set('content-length', String(body.byteLength));
      }
      if (this.closed || signal.aborted) throw new McpBoundaryError('closed');
      return new Promise<Response>((resolve, reject) => {
        const request = (url.protocol === 'https:' ? httpsRequest : httpRequest)(
          {
            hostname: address,
            port: url.port || (url.protocol === 'https:' ? 443 : 80),
            path: url.pathname + url.search,
            method: req.method,
            headers: Object.fromEntries(headers),
            signal: combined,
            ...(url.protocol === 'https:' && !isIP(hostname) ? { servername: hostname } : {}),
            agent: this.agent ?? false
          },
          (response) => {
            const status = response.statusCode ?? 500;
            if (status >= 300 && status < 400) {
              response.destroy();
              reject(new McpBoundaryError('redirect_denied'));
              return;
            }
            const responseHeaders = new Headers();
            for (const [name, value] of Object.entries(response.headers))
              if (value !== undefined)
                responseHeaders.set(name, Array.isArray(value) ? value.join(', ') : value);
            let bytes = 0;
            let lineBytes = 0;
            const iterator = response[Symbol.asyncIterator]();
            const bounded = new ReadableStream<Uint8Array>({
              async pull(controller) {
                try {
                  const next = await iterator.next();
                  if (next.done) {
                    controller.close();
                    return;
                  }
                  const chunk = Buffer.isBuffer(next.value) ? next.value : Buffer.from(next.value);
                  bytes += chunk.length;
                  for (const byte of chunk) {
                    if (byte === 10) lineBytes = 0;
                    else if (++lineBytes > limits.maxFrameBytes)
                      throw new McpBoundaryError('frame_limit');
                  }
                  if (bytes > limits.maxResultBytes * 4)
                    throw new McpBoundaryError('http_response_limit');
                  controller.enqueue(chunk);
                } catch {
                  response.destroy();
                  controller.error(new McpBoundaryError('http_stream_failure'));
                }
              },
              async cancel() {
                response.destroy();
                await iterator.return?.();
              }
            });
            if ([204, 205, 304].includes(status)) response.resume();
            resolve(
              new Response([204, 205, 304].includes(status) ? null : bounded, {
                status,
                headers: responseHeaders
              })
            );
          }
        );
        request.on('socket', (socket) => {
          if (!this.sockets.has(socket)) {
            const closed = new Promise<void>((done) => socket.once('close', done));
            this.sockets.set(socket, closed);
            void closed.then(() => this.sockets.delete(socket));
          }
        });
        const settled = new Promise<void>((done) => request.once('close', done));
        this.requests.set(request, settled);
        void settled.then(() => this.requests.delete(request));
        request.on('error', () => reject(new McpBoundaryError('http_transport_failure')));
        if (body) request.write(body);
        request.end();
      });
    };
  }
  async close() {
    this.closed = true;
    this.closeController.abort();
    const pending = [...this.requests];
    for (const [request] of pending) request.destroy();
    this.agent?.destroy();
    await Promise.all([...pending.map(([, settled]) => settled), ...this.sockets.values()]);
  }
}
