import { randomBytes } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import { join } from 'node:path';
import type { WebSocketServer, WebSocket } from 'ws';
import {
  session,
  type BrowserWindow,
  type WebPreferences,
  type Session,
  type WebContents
} from 'electron';
import {
  BrowserNetworkPolicy,
  nativeBrowserPresentSchema,
  nativeBrowserRequestSchema,
  type NativeBrowserRequest,
  type NativeBrowserPage
} from '@keeco/contracts/desktop-host';
import { HOST_IPC } from './protocol.js';
import { NativeBrowserCdp } from './native-browser-cdp.js';

interface GuestPage {
  id: string;
  resourceId: string;
  partition: string;
  src: string;
  width: number;
  height: number;
  attaching: boolean;
  contents?: WebContents;
  ready: Promise<WebContents>;
  resolve(contents: WebContents): void;
  reject(error: Error): void;
  openerId?: string;
}

interface BrowserResource {
  resourceId: string;
  activationId: string;
  session: Session;
  views: Map<string, GuestPage>;
  selected: GuestPage | undefined;
  cdp: NativeBrowserCdp;
  socket?: WebSocket;
  secret: string;
  grant?: { token: string; interactive: boolean; expiresAt: number };
  grantTimer?: NodeJS.Timeout;
  shown?: GuestPage;
  downloadPath?: string;
  creating?: Promise<unknown>;
}

/** Owns Electron pages independently of tab visibility. Each resource has its
 * own in-memory partition, CDP credential and expiring presentation grant. */
export class NativeBrowserHost {
  private readonly resources = new Map<string, BrowserResource>();
  private readonly sessions = new WeakSet<Session>();
  private server?: Server;
  private sockets?: WebSocketServer;
  private listening: Promise<number> | undefined;
  private disposed = false;

  constructor(private readonly window: () => BrowserWindow | null) {}

  owns(contents: WebContents): boolean {
    return this.sessions.has(contents.session);
  }

  private async listen(): Promise<number> {
    const { WebSocketServer } = await import('ws');
    if (this.disposed) throw Error('native_browser_closed');
    const sockets = new WebSocketServer({ noServer: true, maxPayload: 16 * 1024 * 1024 });
    const server = createServer((_request, response) => {
      response.writeHead(404);
      response.end();
    });
    this.server = server;
    this.sockets = sockets;
    server.on('upgrade', (request, socket, head) => {
      const resource = [...this.resources.values()].find(
        (entry) => request.url === '/' + entry.secret
      );
      if (!resource || resource.socket || request.headers.origin) {
        socket.destroy();
        return;
      }
      sockets.handleUpgrade(request, socket, head, (ws) => {
        resource.socket = ws;
        resource.cdp.connect((message) => {
          if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(message));
        });
        ws.on('message', (data) => {
          try {
            void resource.cdp.dispatch(JSON.parse(data.toString()));
          } catch {
            ws.close(1008, 'invalid_cdp_message');
          }
        });
        ws.on('error', () => {});
        ws.once('close', () => {
          void this.closeResource(resource);
        });
      });
    });
    return new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => {
        const address = server.address();
        if (!address || typeof address === 'string') reject(Error('native_browser_listen_failed'));
        else resolve(address.port);
      });
    });
  }

  async request(value: NativeBrowserRequest): Promise<unknown> {
    const input = nativeBrowserRequestSchema.parse(value);
    if (input.action === 'open') {
      if (this.resources.has(input.resourceId))
        await this.closeResource(this.resources.get(input.resourceId)!);
      const partition = session.fromPartition(
        `keeco-browser-${input.resourceId}-${input.activationId}`,
        { cache: false }
      );
      this.sessions.add(partition);
      const network = new BrowserNetworkPolicy({
        ...(input.allowPublicNetwork === undefined
          ? {}
          : { allowPublicNetwork: input.allowPublicNetwork }),
        ...(input.devServices ? { devServices: input.devServices } : {})
      });
      partition.webRequest.onBeforeRequest({ urls: ['<all_urls>'] }, (details, done) => {
        done({
          cancel: !/^about:blank(?:$|[?#])/.test(details.url) && !network.check(details.url).allowed
        });
      });
      partition.setPermissionRequestHandler((_contents, permission, callback) =>
        callback(permission === 'clipboard-sanitized-write')
      );
      partition.setPermissionCheckHandler(
        (_contents, permission) => permission === 'clipboard-sanitized-write'
      );
      const resource: BrowserResource = {
        ...input,
        session: partition,
        views: new Map(),
        selected: undefined,
        secret: randomBytes(32).toString('hex'),
        cdp: new NativeBrowserCdp({
          create: (url) => this.createPage(resource, url),
          close: (contents) => {
            contents.close({ waitForBeforeUnload: false });
          },
          select: (contents) => {
            if (resource.selected?.contents !== contents) this.hide(resource);
            resource.selected = [...resource.views.values()].find(
              (page) => page.contents === contents
            );
          },
          focus: async (contents) => {
            const page = [...resource.views.values()].find((entry) => entry.contents === contents);
            if (!page) throw Error('native_browser_page_missing');
            await this.window()?.webContents.executeJavaScript(
              `document.querySelector('webview[data-native-page="${page.id}"]')?.focus()`
            );
          },
          disconnected: () => {
            void this.closeResource(resource);
          },
          downloads: (params) => {
            if (typeof params.downloadPath === 'string')
              resource.downloadPath = params.downloadPath;
          }
        })
      };
      this.resources.set(input.resourceId, resource);
      partition.on('will-download', (event, item, contents) => {
        if (
          !resource.downloadPath ||
          ![...resource.views.values()].some((page) => page.contents === contents)
        ) {
          event.preventDefault();
          return;
        }
        const guid = randomBytes(16).toString('hex');
        item.setSavePath(join(resource.downloadPath, guid));
        const announced = contents.debugger
          .sendCommand('Page.getFrameTree')
          .then(({ frameTree }) => {
            resource.cdp.emit({
              method: 'Browser.downloadWillBegin',
              params: {
                guid,
                frameId: frameTree.frame.id,
                url: item.getURL(),
                suggestedFilename: item.getFilename()
              }
            });
          });
        item.on('done', (_event, state) => {
          void announced
            .then(() =>
              resource.cdp.emit({
                method: 'Browser.downloadProgress',
                params: {
                  guid,
                  state: state === 'completed' ? 'completed' : 'canceled',
                  totalBytes: item.getTotalBytes(),
                  receivedBytes: item.getReceivedBytes()
                }
              })
            )
            .catch(() => {});
        });
      });
      try {
        await this.createPage(resource, 'about:blank');
        this.listening ??= this.listen();
        return { endpoint: `ws://127.0.0.1:${await this.listening}/${resource.secret}` };
      } catch (error) {
        await this.closeResource(resource);
        throw error;
      }
    }
    const resource = this.resources.get(input.resourceId);
    if (!resource) {
      if (input.action === 'close' || input.action === 'inhibit') return {};
      throw Error('native_browser_closed');
    }
    if ('activationId' in input && input.activationId !== resource.activationId)
      throw Error('native_browser_activation_stale');
    switch (input.action) {
      case 'audible': {
        const page = [...resource.views.values()].find(
          (entry) => entry.contents && resource.cdp.targetId(entry.contents) === input.targetId
        );
        return (
          !!page?.contents && !page.contents.isDestroyed() && page.contents.isCurrentlyAudible()
        );
      }
      case 'close':
        await this.closeResource(resource);
        return {};
      case 'select':
        resource.cdp.select(input.targetId);
        return {};
      case 'inhibit':
        this.inhibit(resource);
        return {};
      case 'suspend-input':
        if (resource.grant)
          resource.grant = {
            ...resource.grant,
            token: randomBytes(32).toString('hex'),
            interactive: false
          };
        this.publish();
        return {};
      case 'resize':
        if (!resource.selected) throw Error('native_browser_page_missing');
        resource.selected.width = input.width;
        resource.selected.height = input.height;
        this.publish();
        return {};
      case 'grant': {
        const expiresAt = Math.min(input.expiresAt, Date.now() + 10_000);
        if (expiresAt <= Date.now()) throw Error('native_browser_grant_expired');
        resource.grant = {
          token: randomBytes(32).toString('hex'),
          interactive: input.interactive,
          expiresAt
        };
        clearTimeout(resource.grantTimer);
        resource.grantTimer = setTimeout(() => this.inhibit(resource), expiresAt - Date.now());
        resource.grantTimer.unref();
        return resource.grant;
      }
    }
  }

  /** Only the managed shell can create a host-requested guest. Ordinary webviews
   * and renderer-supplied preferences are rejected before any navigation. */
  allowWebview(
    embedder: WebContents,
    preferences: WebPreferences,
    params: Record<string, string>
  ): boolean {
    if (embedder !== this.window()?.webContents) return false;
    const page = [...this.resources.values()]
      .flatMap((resource) => [...resource.views.values()])
      .find((entry) => entry.src === params.src && entry.partition === params.partition);
    if (!page || page.attaching || page.contents) return false;
    // Serialize guest attachment within a resource so did-attach maps unambiguously.
    if (
      [...this.resources.get(page.resourceId)!.views.values()].some(
        (entry) => entry.attaching && !entry.contents
      )
    )
      return false;
    page.attaching = true;
    delete preferences.preload;
    Object.assign(preferences, {
      session: this.resources.get(page.resourceId)!.session,
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      nodeIntegrationInWorker: false,
      nodeIntegrationInSubFrames: false,
      webSecurity: true,
      allowRunningInsecureContent: false,
      webviewTag: false,
      backgroundThrottling: false
    });
    return true;
  }

  attachGuest(contents: WebContents): void {
    const resource = [...this.resources.values()].find(
      (entry) => entry.session === contents.session
    );
    const page =
      resource && [...resource.views.values()].find((entry) => entry.attaching && !entry.contents);
    if (!resource || !page) {
      contents.close({ waitForBeforeUnload: false });
      return;
    }
    page.contents = contents;
    contents.on('before-input-event', (event) => {
      if (
        (resource.shown !== page || !this.interactive(resource)) &&
        !resource.cdp.injecting(contents)
      )
        event.preventDefault();
    });
    contents.on('before-mouse-event', (event) => {
      if (
        (resource.shown !== page || !this.interactive(resource)) &&
        !resource.cdp.injecting(contents)
      )
        event.preventDefault();
    });
    const guard = (event: { preventDefault(): void }, url: string) => {
      if (!/^(https?:|about:blank(?:$|[?#]))/.test(url)) event.preventDefault();
    };
    contents.on('will-navigate', guard);
    contents.on('will-redirect', (event, url) => guard(event, url));
    contents.setWindowOpenHandler((details) => {
      if (/^https?:/.test(details.url)) {
        void this.createPage(resource, details.url, resource.cdp.targetId(contents), {
          httpReferrer: details.referrer,
          ...(details.postBody ? { postData: details.postBody.data } : {})
        }).catch(() => {});
      }
      // A page opens in another managed webview, never a separate native window.
      // Electron cannot attach the popup's pending WebContents to a <webview>;
      // URL popups work, but a synchronous WindowProxy/window.opener is unavailable.
      return { action: 'deny' };
    });
    contents.on('destroyed', () => {
      resource.views.delete(page.id);
      if (resource.shown === page) this.hide(resource);
      if (resource.selected === page) resource.selected = resource.views.values().next().value;
      this.publish();
    });
    void resource.cdp.add(contents, page.openerId).then(() => page.resolve(contents), page.reject);
  }

  pages(): NativeBrowserPage[] {
    return [...this.resources.values()].flatMap((resource) =>
      [...resource.views.values()].map((page) => ({
        id: page.id,
        resourceId: page.resourceId,
        partition: page.partition,
        src: page.src,
        width: page.width,
        height: page.height,
        presented: resource.shown === page && (resource.grant?.expiresAt ?? 0) > Date.now(),
        interactive: resource.shown === page && this.interactive(resource),
        expiresAt: resource.grant?.expiresAt ?? 0
      }))
    );
  }

  private publish(): void {
    const contents = this.window()?.webContents;
    if (contents && !contents.isDestroyed())
      contents.send(HOST_IPC.nativeBrowserPagesChanged, this.pages());
  }

  private createPage(
    resource: BrowserResource,
    url: string,
    openerId?: string,
    options?: Electron.LoadURLOptions
  ): Promise<WebContents> {
    const work = (resource.creating ?? Promise.resolve()).then(() =>
      this.createGuest(resource, url, openerId, options)
    );
    resource.creating = work.catch(() => {});
    return work;
  }

  private async createGuest(
    resource: BrowserResource,
    url: string,
    openerId?: string,
    options?: Electron.LoadURLOptions
  ): Promise<WebContents> {
    if (this.resources.get(resource.resourceId) !== resource) throw Error('native_browser_closed');
    if (!this.window() || this.window()!.isDestroyed())
      throw Error('native_browser_window_unavailable');
    // This is an ephemeral attachment capability, not a persisted entity ID.
    const id = randomBytes(24).toString('hex');
    const page: GuestPage = {
      id,
      resourceId: resource.resourceId,
      partition: `keeco-browser-${resource.resourceId}-${resource.activationId}`,
      src: 'about:blank#keeco-guest-' + id,
      width: 1280,
      height: 800,
      attaching: false,
      ready: undefined!,
      resolve: undefined!,
      reject: undefined!,
      ...(openerId ? { openerId } : {})
    };
    page.ready = new Promise((resolve, reject) => {
      page.resolve = resolve;
      page.reject = reject;
    });
    resource.views.set(id, page);
    resource.selected ??= page;
    this.publish();
    const timeout = setTimeout(
      () => page.reject(Error('native_browser_webview_attach_timeout')),
      15_000
    );
    try {
      const contents = await page.ready;
      if (url !== 'about:blank') await contents.loadURL(url, options);
      return contents;
    } catch (error) {
      resource.views.delete(id);
      if (resource.selected === page) resource.selected = resource.views.values().next().value;
      page.contents?.close({ waitForBeforeUnload: false });
      this.publish();
      throw error;
    } finally {
      clearTimeout(timeout);
    }
  }

  private interactive(resource: BrowserResource): boolean {
    return (
      !!resource.shown && !!resource.grant?.interactive && resource.grant.expiresAt > Date.now()
    );
  }

  present(value: unknown): boolean {
    const parsed = nativeBrowserPresentSchema.safeParse(value);
    if (!parsed.success) return false;
    const input = parsed.data;
    const resource = [...this.resources.values()].find(
      (entry) => entry.grant?.token === input.token
    );
    const window = this.window();
    if (!resource || !window || window.isDestroyed()) return false;
    if (!input.viewport) {
      this.hide(resource);
      return true;
    }
    const page = resource.selected;
    if (!page?.contents || !resource.grant || resource.grant.expiresAt <= Date.now()) return false;
    // Only the controller changes layout. Observers scale the same webview in CSS.
    if (resource.grant.interactive) {
      page.width = input.viewport.width;
      page.height = input.viewport.height;
    }
    for (const other of this.resources.values()) if (other !== resource) this.hide(other);
    resource.shown = page;
    this.publish();
    return true;
  }

  hideAll(): void {
    for (const resource of this.resources.values()) this.hide(resource);
  }
  expireGrants(): void {
    const now = Date.now();
    for (const resource of this.resources.values()) {
      if (resource.grant && resource.grant.expiresAt <= now) this.inhibit(resource);
    }
  }
  private hide(resource: BrowserResource): void {
    if (!resource.shown) return;
    delete resource.shown;
    this.publish();
  }
  private inhibit(resource: BrowserResource): void {
    clearTimeout(resource.grantTimer);
    delete resource.grantTimer;
    delete resource.grant;
    this.hide(resource);
  }

  private async closeResource(resource: BrowserResource): Promise<void> {
    if (this.resources.get(resource.resourceId) !== resource) return;
    this.resources.delete(resource.resourceId);
    this.inhibit(resource);
    resource.socket?.close();
    for (const page of [...resource.views.values()]) {
      page.reject(Error('native_browser_closed'));
      if (page.contents && !page.contents.isDestroyed())
        page.contents.close({ waitForBeforeUnload: false });
    }
    this.publish();
    await resource.session.clearStorageData();
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    for (const resource of [...this.resources.values()]) await this.closeResource(resource);
    this.sockets?.close();
    this.server?.close();
  }
}
