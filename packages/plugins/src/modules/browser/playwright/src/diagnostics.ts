/**
 * Resource-scoped diagnostics — console summaries and
 * network request METADATA only. Request/response bodies and headers are
 * never captured (secrets, tokens and page content stay out); failures carry
 * their bounded error class. An optional Playwright trace is an explicit
 * per-resource opt-in producing a zip artifact with a digest.
 */

import { createHash } from 'node:crypto';
import { stat } from 'node:fs/promises';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { BrowserContext, ConsoleMessage, Page, Request } from 'playwright';

export const DIAGNOSTICS_CONSOLE_MAX = 200;
export const DIAGNOSTICS_NETWORK_MAX = 400;
const PREVIEW_MAX = 200;

export interface ConsoleEntry {
  readonly type: string;
  readonly text: string;
  readonly truncated: boolean;
  readonly at: string;
}

export interface NetworkEntry {
  readonly method: string;
  readonly url: string;
  readonly status: number | null;
  readonly resourceType: string;
  readonly failure: string | null;
  readonly at: string;
}

export interface TraceArtifact {
  readonly path: string;
  readonly byteSize: number;
  readonly digest: string;
}

interface MutableNetworkEntry extends Omit<NetworkEntry, 'status' | 'failure'> {
  status: number | null;
  failure: string | null;
}

/**
 * One collector per browser session. Installs listeners on every page of the
 * context (popups included) and keeps bounded ring buffers. Attached sessions
 * (§10.3) pass `onlyPage`: the context belongs to the user's browser, so the
 * collector wires exactly the tab this resource created — other tabs' console
 * and request metadata are never captured.
 */
export class DiagnosticsCollector {
  private readonly consoleEntries: ConsoleEntry[] = [];
  private readonly networkEntries: MutableNetworkEntry[] = [];
  private readonly inflightRequests = new Map<Request, Page>();
  private tracing = false;

  constructor(
    private readonly context: BrowserContext,
    private readonly scope?: { onlyPage?: Page }
  ) {
    if (scope?.onlyPage) {
      this.wire(scope.onlyPage);
      return;
    }
    context.on('page', (page) => this.wire(page));
    for (const page of context.pages()) this.wire(page);
  }

  private wire(page: Page): void {
    page.on('console', (message) => this.recordConsole(message));
    page.on('request', (request) => {
      this.inflightRequests.set(request, page);
      this.recordRequest(request);
    });
    page.on('requestfinished', (request) => this.inflightRequests.delete(request));
    page.on('requestfailed', (request) => {
      this.inflightRequests.delete(request);
      this.recordFailure(request);
    });
    page.on('response', (response) => {
      const entry = this.latestMatching(response.url(), (candidate) => candidate.status === null);
      if (entry) entry.status = response.status();
    });
  }

  private recordConsole(message: ConsoleMessage): void {
    if (this.consoleEntries.length >= DIAGNOSTICS_CONSOLE_MAX) this.consoleEntries.shift();
    const text = message.text();
    this.consoleEntries.push({
      type: message.type(),
      text: text.slice(0, PREVIEW_MAX),
      truncated: text.length > PREVIEW_MAX,
      at: new Date().toISOString()
    });
  }

  private recordRequest(request: Request): void {
    if (this.networkEntries.length >= DIAGNOSTICS_NETWORK_MAX) this.networkEntries.shift();
    this.networkEntries.push({
      method: request.method(),
      url: request.url().slice(0, 2_048),
      status: null,
      resourceType: request.resourceType(),
      failure: null,
      at: new Date().toISOString()
    });
  }

  private recordFailure(request: Request): void {
    const failure = (request.failure()?.errorText ?? 'failed').slice(0, PREVIEW_MAX);
    const entry = this.latestMatching(request.url(), () => true);
    if (entry) entry.failure = failure;
  }

  private latestMatching(
    url: string,
    predicate: (entry: MutableNetworkEntry) => boolean
  ): MutableNetworkEntry | undefined {
    for (let index = this.networkEntries.length - 1; index >= 0; index -= 1) {
      const entry = this.networkEntries[index]!;
      if (entry.url === url && predicate(entry)) return entry;
    }
    return undefined;
  }

  /** Live in-flight count — the network_quiet wait condition's source. */
  inflight(page?: Page): number {
    if (page) return [...this.inflightRequests.values()].filter((owner) => owner === page).length;
    return this.inflightRequests.size;
  }

  /** Bounded snapshot; nothing here includes bodies, headers or cookies. */
  snapshot(): { console: readonly ConsoleEntry[]; network: readonly NetworkEntry[] } {
    return {
      console: this.consoleEntries.map((entry) => ({ ...entry })),
      network: this.networkEntries.map((entry) => ({ ...entry }))
    };
  }

  /**
   * Optional trace: explicit opt-in per resource. Stops into the
   * session's artifacts directory with a size + digest record. Playwright
   * traces whole contexts, so an attached session (onlyPage scope, the user's
   * shared context) refuses — a trace there would capture other tabs.
   */
  async startTrace(): Promise<boolean> {
    if (this.tracing) return false;
    if (this.scope?.onlyPage)
      throw new Error('capability_unavailable: 跟踪是上下文范围的，而此会话与用户共享浏览器上下文');
    await this.context.tracing.start({ screenshots: true, snapshots: true, sources: false });
    this.tracing = true;
    return true;
  }

  async stopTrace(artifactsDir: string, name: string): Promise<TraceArtifact | null> {
    if (!this.tracing) return null;
    this.tracing = false;
    const target = join(artifactsDir, `${name}.zip`);
    await this.context.tracing.stop({ path: target });
    const info = await stat(target);
    const digest = `sha256:${createHash('sha256')
      .update(await readFile(target))
      .digest('hex')}`;
    return { path: target, byteSize: info.size, digest };
  }
}
