import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { createServer } from 'node:http';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { chromium, type BrowserContext, type WebSocketRoute } from 'playwright';
import { newEntityId } from '@keeco/ids';
import { classifyHost, EgressPolicy } from '@keeco/browser-use-playwright';
import { launchIsolatedBrowser } from '@keeco/browser-use-playwright';
import {
  mkLaunchRoot,
  rmLaunchRoot,
  siteDevService,
  startSite,
  type SyntheticSite
} from './helpers/browser-site.js';

/**
 * WP05 A14 — the egress policy. Unit verdicts first (scheme gate, loopback
 * port-mapping, private ranges, IPv6), then a REAL browser proving the
 * installed route gate: the mapped dev service loads, unmapped loopback and
 * private addresses abort with the policy's refusal. Everything stays on
 * 127.0.0.1 — no external network is touched.
 */

describe('egress policy verdicts (unit)', () => {
  it('fixture mode disables public HTTP and WebSocket access while preserving only the exact local origin', () => {
    const policy = new EgressPolicy({
      allowPublicNetwork: false,
      devServices: [{ host: '127.0.0.1', port: 4567, label: 'fixture' }]
    });
    for (const url of [
      'https://example.com',
      'wss://example.com/socket',
      'http://8.8.8.8',
      'http://127.0.0.1:4568',
      'http://192.168.1.1'
    ])
      expect(policy.check(url).allowed).toBe(false);
    expect(policy.check('http://127.0.0.1:4567').allowed).toBe(true);
  });
  it('classifies literal hosts without DNS', () => {
    expect(classifyHost('127.0.0.1')).toBe('loopback');
    expect(classifyHost('127.8.8.8')).toBe('loopback');
    expect(classifyHost('localhost')).toBe('loopback');
    expect(classifyHost('::1')).toBe('loopback');
    expect(classifyHost('0.0.0.0')).toBe('loopback');
    expect(classifyHost('10.1.2.3')).toBe('private');
    expect(classifyHost('172.16.0.1')).toBe('private');
    expect(classifyHost('172.31.255.255')).toBe('private');
    expect(classifyHost('192.168.1.1')).toBe('private');
    expect(classifyHost('169.254.169.254')).toBe('private');
    expect(classifyHost('fd00::1')).toBe('private');
    expect(classifyHost('fe80::1')).toBe('private');
    expect(classifyHost('8.8.8.8')).toBe('public');
    expect(classifyHost('example.com')).toBe('public');
    expect(classifyHost('[2001:db8::1]'.replace(/^\[|\]$/g, ''))).toBe('public');
  });

  it('allows only http/https/ws/wss schemes', () => {
    const policy = new EgressPolicy();
    expect(policy.check('http://example.com/').allowed).toBe(true);
    expect(policy.check('https://example.com/').allowed).toBe(true);
    expect(policy.check('wss://example.com/socket').allowed).toBe(true);
    expect(policy.check('file:///etc/passwd').allowed).toBe(false);
    expect(policy.check('chrome-extension://abc/x').allowed).toBe(false);
    expect(policy.check('data:text/html,<script>1</script>').allowed).toBe(false);
    expect(policy.check('about:blank').allowed).toBe(false);
  });

  it('loopback requires an exact dev-service host+port mapping', () => {
    const policy = new EgressPolicy({
      devServices: [{ host: '127.0.0.1', port: 4567, label: 'site' }]
    });
    expect(policy.check('http://127.0.0.1:4567/').allowed).toBe(true);
    const wrongPort = policy.check('http://127.0.0.1:4568/');
    expect(wrongPort.allowed).toBe(false);
    if (!wrongPort.allowed) expect(wrongPort.reason).toBe('loopback_unmapped');
    const noPort = policy.check('http://127.0.0.1/');
    expect(noPort.allowed).toBe(false); // port 80 is not the mapped 4567
    const otherHost = policy.check('http://localhost:4567/');
    expect(otherHost.allowed).toBe(false); // host must match exactly
  });

  it('private ranges are denied even though public is allowed', () => {
    const policy = new EgressPolicy();
    expect(policy.check('http://10.0.0.5:8080/').allowed).toBe(false);
    expect(policy.check('http://192.168.1.1/admin').allowed).toBe(false);
    expect(policy.check('http://169.254.169.254/latest/meta-data').allowed).toBe(false);
    expect(policy.check('http://8.8.8.8/dns').allowed).toBe(true);
  });

  it('denies IPv4-mapped/uncompressed IPv6, *.localhost, localhost., and 0.0.0.0/8 SSRF bypasses', () => {
    expect(classifyHost('::ffff:127.0.0.1')).toBe('loopback');
    expect(classifyHost('::ffff:7f00:1')).toBe('loopback');
    expect(classifyHost('0:0:0:0:0:ffff:7f00:1')).toBe('loopback');
    expect(classifyHost('0:0:0:0:0:0:0:1')).toBe('loopback');
    expect(classifyHost('0:0:0:0:0:0:0:0')).toBe('loopback');
    expect(classifyHost('::7f00:1')).toBe('loopback');
    expect(classifyHost('::ffff:169.254.169.254')).toBe('private');
    expect(classifyHost('::ffff:a9fe:a9fe')).toBe('private');
    expect(classifyHost('::a9fe:a9fe')).toBe('private');
    expect(classifyHost('fe80::1%eth0')).toBe('private');
    expect(classifyHost('::ffff:8.8.8.8')).toBe('public');
    expect(classifyHost('app.localhost')).toBe('loopback');
    expect(classifyHost('a.b.localhost')).toBe('loopback');
    expect(classifyHost('localhost.')).toBe('loopback');
    expect(classifyHost('app.localhost.')).toBe('loopback');
    expect(classifyHost('notlocalhost')).toBe('public');
    expect(classifyHost('0.1.2.3')).toBe('loopback');

    const policy = new EgressPolicy();
    for (const url of [
      'http://[::ffff:127.0.0.1]:8080/',
      'http://[::ffff:0.0.0.0]:8080/',
      'http://[0:0:0:0:0:0:0:1]:8080/',
      'http://[::127.0.0.1]:8080/',
      'http://app.localhost:8080/',
      'http://localhost.:8080/',
      'http://0.1.2.3:8080/'
    ]) {
      expect(policy.check(url)).toEqual({ allowed: false, reason: 'loopback_unmapped' });
    }
    for (const url of [
      'http://[::ffff:169.254.169.254]/latest/meta-data',
      'http://[::ffff:10.0.0.1]/',
      'http://[::ffff:172.16.0.1]/',
      'http://[::ffff:192.168.1.1]/'
    ]) {
      expect(policy.check(url)).toEqual({ allowed: false, reason: 'private_address' });
    }
    expect(policy.check('http://[::ffff:8.8.8.8]/').allowed).toBe(true);
  });

  it('denies cloud metadata, CGNAT, multicast/reserved IPv4, and NAT64/6to4/Teredo/IPv4-translated IPv6 SSRF bypasses', () => {
    expect(classifyHost('168.63.129.16')).toBe('private');
    expect(classifyHost('::ffff:168.63.129.16')).toBe('private');
    expect(classifyHost('100.64.0.1')).toBe('private');
    expect(classifyHost('100.100.100.200')).toBe('private');
    expect(classifyHost('198.18.0.1')).toBe('private');
    expect(classifyHost('192.88.99.1')).toBe('private');
    expect(classifyHost('224.0.0.1')).toBe('private');
    expect(classifyHost('240.0.0.1')).toBe('private');
    expect(classifyHost('255.255.255.255')).toBe('private');

    expect(classifyHost('::ffff:0:127.0.0.1')).toBe('loopback');
    expect(classifyHost('::ffff:0:169.254.169.254')).toBe('private');
    expect(classifyHost('64:ff9b::127.0.0.1')).toBe('loopback');
    expect(classifyHost('64:ff9b::169.254.169.254')).toBe('private');
    expect(classifyHost('64:ff9b::168.63.129.16')).toBe('private');
    expect(classifyHost('64:ff9b:1::1')).toBe('private');
    expect(classifyHost('2002:7f00:0001::')).toBe('private');
    expect(classifyHost('2002:a9fe:a9fe::')).toBe('private');
    expect(classifyHost('2001:0000::1')).toBe('private');
    expect(classifyHost('fec0::1')).toBe('private');
    expect(classifyHost('ff02::1')).toBe('private');
    expect(classifyHost('100::1')).toBe('private');

    const policy = new EgressPolicy();
    for (const url of ['http://[::ffff:0:127.0.0.1]:8080/', 'http://[64:ff9b::127.0.0.1]:8080/']) {
      expect(policy.check(url)).toEqual({ allowed: false, reason: 'loopback_unmapped' });
    }
    for (const url of [
      'http://168.63.129.16/machine/?comp=goalstate',
      'http://100.100.100.200/latest/meta-data/',
      'ws://100.64.0.1:8080/ws',
      'http://198.18.0.1/',
      'http://192.88.99.1/',
      'http://224.0.0.1/',
      'http://255.255.255.255/',
      'http://[::ffff:0:169.254.169.254]/latest/meta-data/',
      'http://[64:ff9b::169.254.169.254]/latest/meta-data/',
      'http://[64:ff9b::168.63.129.16]/machine/',
      'http://[64:ff9b:1::1]/',
      'http://[2002:a9fe:a9fe::]/latest/meta-data/',
      'http://[2001::1]/',
      'http://[fec0::1]/',
      'http://[ff02::1]/',
      'http://[100::1]/'
    ]) {
      expect(policy.check(url)).toEqual({ allowed: false, reason: 'private_address' });
    }
  });

  it('an explicit public allowlist narrows public access too', () => {
    const policy = new EgressPolicy({ allowedPublicHosts: ['docs.example.com'] });
    expect(policy.check('https://docs.example.com/x').allowed).toBe(true);
    expect(policy.check('https://other.example.com/x').allowed).toBe(false);
  });

  it('installs the WebSocket route gate even when allowPublicNetwork is true', async () => {
    let wsHandler: ((route: WebSocketRoute) => unknown) | undefined;
    const context = {
      routeWebSocket: vi.fn(
        async (_pattern: unknown, handler: (route: WebSocketRoute) => unknown) => {
          wsHandler = handler;
        }
      ),
      route: vi.fn(async () => {})
    } as unknown as BrowserContext;

    const policy = new EgressPolicy({
      devServices: [{ host: '127.0.0.1', port: 4567, label: 'site' }],
      allowedPublicHosts: ['docs.example.com']
    });
    await policy.install(context);

    expect(context.routeWebSocket).toHaveBeenCalledWith('**/*', expect.any(Function));
    expect(wsHandler).toBeDefined();

    const makeRoute = (url: string) =>
      ({
        url: () => url,
        connectToServer: vi.fn(),
        close: vi.fn(async () => {})
      }) as unknown as WebSocketRoute & {
        connectToServer: ReturnType<typeof vi.fn>;
        close: ReturnType<typeof vi.fn>;
      };

    for (const blockedUrl of [
      'ws://127.0.0.1:9222/devtools/browser',
      'ws://localhost:4567/ws',
      'ws://169.254.169.254/latest/meta-data',
      'ws://10.0.0.5:8080/internal',
      'wss://other.example.com/socket'
    ]) {
      const route = makeRoute(blockedUrl);
      await wsHandler!(route);
      expect(route.close).toHaveBeenCalledTimes(1);
      expect(route.connectToServer).not.toHaveBeenCalled();
    }

    for (const allowedUrl of ['ws://127.0.0.1:4567/ws', 'wss://docs.example.com/socket']) {
      const route = makeRoute(allowedUrl);
      await wsHandler!(route);
      expect(route.connectToServer).toHaveBeenCalledTimes(1);
      expect(route.close).not.toHaveBeenCalled();
    }
  });
});

const chromiumReady = existsSync(chromium.executablePath());

describe.skipIf(!chromiumReady)('WP05 egress on a real browser (A14)', () => {
  let site: SyntheticSite;
  let launchRoot: string;
  let session: Awaited<ReturnType<typeof launchIsolatedBrowser>>;

  beforeAll(async () => {
    site = await startSite();
    launchRoot = await mkLaunchRoot();
    session = await launchIsolatedBrowser({
      resourceId: newEntityId(),
      activationId: newEntityId(),
      options: { rootDir: launchRoot, devServices: [siteDevService(site.baseUrl)] }
    });
  });

  afterAll(async () => {
    await session.dispose();
    await rmLaunchRoot(launchRoot);
    await site.close();
  });

  it('loads the explicitly mapped dev service', async () => {
    const response = await session.page.goto(`${site.baseUrl}/`, { waitUntil: 'domcontentloaded' });
    expect(response?.status()).toBe(200);
    await session.page.waitForSelector('#form');
  }, 60_000);

  it('aborts unmapped loopback ports with the policy refusal', async () => {
    await expect(session.page.goto('http://127.0.0.1:1/', { timeout: 10_000 })).rejects.toThrow(
      /net::ERR_BLOCKED_BY_CLIENT|ERR_BLOCKED_BY_CLIENT/i
    );
  }, 60_000);

  it('blocks WebSocket handshakes to unmapped loopback ports when allowPublicNetwork is enabled', async () => {
    let upgradeCount = 0;
    const wsServer = createServer();
    wsServer.on('upgrade', (req, socket) => {
      upgradeCount += 1;
      const key = req.headers['sec-websocket-key'];
      const accept = createHash('sha1')
        .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
        .digest('base64');
      socket.write(
        'HTTP/1.1 101 Switching Protocols\r\n' +
          'Upgrade: websocket\r\n' +
          'Connection: Upgrade\r\n' +
          `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
      );
    });
    const unmappedPort = await new Promise<number>((resolve) => {
      wsServer.listen(0, '127.0.0.1', () => {
        const addr = wsServer.address();
        resolve(typeof addr === 'object' && addr ? addr.port : 0);
      });
    });
    const page = await session.page.context().newPage();
    try {
      await page.goto(`${site.baseUrl}/`, { waitUntil: 'domcontentloaded' });
      const opened = await page.evaluate(
        (port) =>
          new Promise<boolean>((resolve) => {
            const ws = new WebSocket(`ws://127.0.0.1:${port}/`);
            const timer = setTimeout(() => resolve(false), 3000);
            ws.onopen = () => {
              clearTimeout(timer);
              ws.close();
              resolve(true);
            };
            ws.onclose = () => {
              clearTimeout(timer);
              resolve(false);
            };
          }),
        unmappedPort
      );
      expect(opened).toBe(false);
      expect(upgradeCount).toBe(0);
    } finally {
      await page.close();
      wsServer.closeAllConnections?.();
      await new Promise<void>((resolve) => wsServer.close(() => resolve()));
    }
  }, 60_000);

  it('aborts private-range addresses outright', async () => {
    await expect(session.page.goto('http://192.168.199.199/', { timeout: 10_000 })).rejects.toThrow(
      /net::ERR_BLOCKED_BY_CLIENT|ERR_BLOCKED_BY_CLIENT/i
    );
    await expect(
      session.page.goto('http://169.254.169.254/latest/meta-data/', { timeout: 10_000 })
    ).rejects.toThrow(/net::ERR_BLOCKED_BY_CLIENT|ERR_BLOCKED_BY_CLIENT/i);
  }, 60_000);

  it('aborts forbidden schemes even as subresource navigation', async () => {
    await expect(session.page.goto('file:///etc/passwd', { timeout: 10_000 })).rejects.toThrow();
  }, 60_000);
});
