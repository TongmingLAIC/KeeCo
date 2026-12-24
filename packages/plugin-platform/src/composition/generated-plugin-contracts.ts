import type { StandardResourceContext } from '../standard-types.js';

/** The host retains admission and browser authorization; a plugin receives only an admitted call. */
export interface GeneratedPluginBrowser {
  withAdmittedPage<T>(
    context: StandardResourceContext,
    publicationId: string,
    readOnly: (operation: string) => boolean,
    work: (
      call: {
        toolName: string;
        arguments: Record<string, unknown>;
        invocation: { callId: string; runId: string };
        signal: AbortSignal;
      },
      page: unknown,
      check: () => Promise<void>
    ) => Promise<T>
  ): Promise<T>;
}

export interface GeneratedPluginEngine {
  dispose?(): Promise<void> | void;
  call(input: {
    page?: unknown;
    toolName: string;
    arguments: Record<string, unknown>;
    invocationId: string;
    runId: string;
    signal: AbortSignal;
    assertCurrent(): Promise<void>;
  }): Promise<unknown>;
}
