import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '@keeco/shared/api';
import TerminalPanel from './TerminalPanel';
import { readTerminal, terminalCommand } from './terminalApi';

const terminal = vi.hoisted(() => ({
  options: {} as Record<string, unknown>,
  writeCb: undefined as ((data: string, cb?: () => void) => void) | undefined,
  dataCb: undefined as ((data: string) => void) | undefined
}));

vi.mock('@xterm/xterm', () => {
  class FakeTerminal {
    constructor(public options: Record<string, unknown>) {
      terminal.options = options;
    }
    cols = 80;
    rows = 24;
    textarea = document.createElement('textarea');
    parser = {
      registerOscHandler: () => ({ dispose: vi.fn() }),
      registerCsiHandler: () => ({ dispose: vi.fn() }),
      registerEscHandler: () => ({ dispose: vi.fn() }),
      registerDcsHandler: () => ({ dispose: vi.fn() })
    };
    loadAddon = vi.fn();
    open = vi.fn();
    onData = vi.fn((cb: (data: string) => void) => {
      terminal.dataCb = cb;
      return { dispose: vi.fn() };
    });
    resize = vi.fn();
    reset = vi.fn();
    write = vi.fn((data: string, cb?: () => void) =>
      terminal.writeCb ? terminal.writeCb(data, cb) : cb?.()
    );
    focus = vi.fn();
    dispose = vi.fn();
  }
  return { Terminal: FakeTerminal };
});

vi.mock('@xterm/addon-fit', () => {
  class FakeFitAddon {
    proposeDimensions = () => ({ cols: 80, rows: 24 });
  }
  return { FitAddon: FakeFitAddon };
});

vi.mock('./terminalApi', () => ({
  readTerminal: vi.fn(),
  terminalCommand: vi.fn()
}));

const runningFrame = (sequence: number, writable = true) => ({
  sequence,
  writable,
  frame: null,
  info: {
    id: 'term-1',
    title: 'bash',
    shell: '/bin/bash',
    directory: '/tmp',
    cols: 80,
    rows: 24,
    state: 'running' as const,
    exitCode: null
  }
});

const renderTerminal = () =>
  render(
    <TerminalPanel
      id="term-1"
      visible
      fontSize={2}
      resolvedThemeMode="light"
      themePackageId="default"
      customThemeColor="#000000"
      onTitle={vi.fn()}
    />
  );

describe('TerminalPanel visibility throttling', () => {
  afterEach(() => {
    terminal.writeCb = undefined;
    cleanup();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.clearAllMocks();
    Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
  });

  it('pauses 200ms readTerminal polling while hidden without dropping the lease and resumes on visible', async () => {
    vi.useFakeTimers();
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
        disconnect() {}
      }
    );
    vi.mocked(terminalCommand).mockImplementation(async (_id, cmd) => {
      if (cmd.action === 'attach') return { lease: 'lease-1' };
      return { info: runningFrame(1).info };
    });
    let seq = 1;
    vi.mocked(readTerminal).mockImplementation(async () => runningFrame(seq++));

    render(
      <TerminalPanel
        id="term-1"
        visible
        fontSize={2}
        resolvedThemeMode="light"
        themePackageId="default"
        customThemeColor="#000000"
        onTitle={vi.fn()}
      />
    );

    await act(async () => {});
    expect(vi.mocked(readTerminal)).toHaveBeenCalledTimes(1);

    Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
    fireEvent(document, new Event('visibilitychange'));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000);
    });
    expect(vi.mocked(readTerminal)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(terminalCommand)).not.toHaveBeenCalledWith(
      'term-1',
      expect.objectContaining({ action: 'detach' })
    );

    Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
    fireEvent(document, new Event('visibilitychange'));
    await act(async () => {});
    expect(vi.mocked(readTerminal)).toHaveBeenCalledTimes(2);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(200);
    });
    expect(vi.mocked(readTerminal)).toHaveBeenCalledTimes(3);
  });

  it('defers the initial read-only poll until a terminal mounted hidden becomes visible', async () => {
    vi.useFakeTimers();
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
        disconnect() {}
      }
    );
    Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
    vi.mocked(terminalCommand).mockResolvedValue({ lease: null });
    vi.mocked(readTerminal).mockResolvedValue(runningFrame(1, false));

    render(
      <TerminalPanel
        id="term-1"
        visible
        fontSize={2}
        resolvedThemeMode="light"
        themePackageId="default"
        customThemeColor="#000000"
        onTitle={vi.fn()}
      />
    );

    await act(async () => {});
    expect(vi.mocked(readTerminal)).not.toHaveBeenCalled();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(5000);
    });
    expect(vi.mocked(readTerminal)).not.toHaveBeenCalled();

    Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
    fireEvent(document, new Event('visibilitychange'));
    await act(async () => {});
    expect(vi.mocked(readTerminal)).toHaveBeenCalledTimes(1);
  });

  it('keeps writable 15s input lease alive at 5s intervals across 30s hidden without dropping control', async () => {
    vi.useFakeTimers();
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
        disconnect() {}
      }
    );
    let seq = 1;
    let leaseId: string | null = null;
    let leaseUntil = 0;
    vi.mocked(terminalCommand).mockImplementation(async (_id, cmd) => {
      if (cmd.action === 'attach') {
        leaseId = 'lease-1';
        leaseUntil = Date.now() + 15_000;
        return { lease: leaseId };
      }
      return { info: runningFrame(1).info };
    });
    vi.mocked(readTerminal).mockImplementation(async (_id, _after, lease) => {
      const writable = !!lease && lease === leaseId && leaseUntil > Date.now();
      if (writable) leaseUntil = Date.now() + 15_000;
      return runningFrame(seq++, writable);
    });

    render(
      <TerminalPanel
        id="term-1"
        visible
        fontSize={2}
        resolvedThemeMode="light"
        themePackageId="default"
        customThemeColor="#000000"
        onTitle={vi.fn()}
      />
    );

    await act(async () => {});
    expect(vi.mocked(readTerminal)).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('button', { name: '接管输入' })).toBeNull();

    // Hide for 30s (>15s server lease TTL): 5s keepalive heartbeats sustain control (6 calls vs 150 at 200ms).
    Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
    fireEvent(document, new Event('visibilitychange'));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(30_000);
    });
    expect(vi.mocked(readTerminal)).toHaveBeenCalledTimes(7);
    expect(screen.queryByRole('button', { name: '接管输入' })).toBeNull();
    expect(screen.queryByText('只读')).toBeNull();

    // Returning to visible resumes immediately and restores 200ms cadence with writable still true.
    Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
    fireEvent(document, new Event('visibilitychange'));
    await act(async () => {});
    expect(vi.mocked(readTerminal)).toHaveBeenCalledTimes(8);
    expect(screen.queryByRole('button', { name: '接管输入' })).toBeNull();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(200);
    });
    expect(vi.mocked(readTerminal)).toHaveBeenCalledTimes(9);
  });

  it.each([false, true])('renews after takeover (read failure: %s)', async (readFails) => {
    vi.useFakeTimers();
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
        disconnect() {}
      }
    );
    let finishTakeover!: (value: { lease: string }) => void;
    let leaseUntil = 0;
    const keepalives: number[] = [];
    vi.mocked(terminalCommand).mockImplementation(async (_id, cmd) => {
      if (cmd.action !== 'attach') return { info: runningFrame(1).info };
      if (!cmd.takeControl) return { lease: null };
      return new Promise((resolve) => {
        finishTakeover = resolve;
      });
    });
    vi.mocked(readTerminal).mockImplementation(async (_id, after, lease) => {
      const writable = lease === 'lease-1' && Date.now() < leaseUntil;
      if (writable) {
        keepalives.push(Date.now());
        leaseUntil = Date.now() + 15_000;
      }
      return runningFrame((after ?? 0) + 1, writable);
    });
    let rejectRead!: (error: Error) => void;

    render(
      <TerminalPanel
        id="term-1"
        visible
        fontSize={2}
        resolvedThemeMode="light"
        themePackageId="default"
        customThemeColor="#000000"
        onTitle={vi.fn()}
      />
    );
    await act(async () => {});
    if (readFails) {
      vi.mocked(readTerminal).mockImplementationOnce(
        () =>
          new Promise((_resolve, reject) => {
            rejectRead = reject;
          })
      );
      await act(async () => vi.advanceTimersByTimeAsync(200));
    }
    fireEvent.click(screen.getByRole('button', { name: '接管输入' }));
    Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
    fireEvent(document, new Event('visibilitychange'));
    await act(async () => vi.advanceTimersByTimeAsync(5000));
    expect(readTerminal).toHaveBeenCalledTimes(readFails ? 2 : 1);
    if (readFails) {
      await act(async () => rejectRead(new Error('read-only poll failed')));
      expect(screen.getByText('read-only poll failed')).toBeTruthy();
    }

    const acquiredAt = Date.now();
    await act(async () => {
      leaseUntil = acquiredAt + 15_000;
      finishTakeover({ lease: 'lease-1' });
    });
    const stdinDisabledAfterTakeover = terminal.options.disableStdin;
    await act(async () => vi.advanceTimersByTimeAsync(30_000));
    expect(keepalives.map((time) => time - acquiredAt)).toEqual([
      5000, 10000, 15000, 20000, 25000, 30000
    ]);
    expect(stdinDisabledAfterTakeover).toBe(false);
    expect(terminal.options.disableStdin).toBe(false);
    expect(screen.queryByRole('button', { name: '接管输入' })).toBeNull();
    expect(screen.queryByText('只读')).toBeNull();
  });

  it('schedules zero hidden timers in read-only mode and refreshes immediately after an in-flight read on return', async () => {
    vi.useFakeTimers();
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
        disconnect() {}
      }
    );
    vi.mocked(terminalCommand).mockImplementation(async (_id, cmd) => {
      if (cmd.action === 'attach') return { lease: null };
      return { info: runningFrame(1).info };
    });
    let resolveInFlight: ((frame: ReturnType<typeof runningFrame>) => void) | undefined;
    let seq = 1;
    vi.mocked(readTerminal).mockImplementation(async () => runningFrame(seq++, false));

    render(
      <TerminalPanel
        id="term-1"
        visible
        fontSize={2}
        resolvedThemeMode="light"
        themePackageId="default"
        customThemeColor="#000000"
        onTitle={vi.fn()}
      />
    );

    await act(async () => {});
    expect(vi.mocked(readTerminal)).toHaveBeenCalledTimes(1);

    // Read-only mode must schedule zero timers while hidden.
    Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
    fireEvent(document, new Event('visibilitychange'));
    expect(vi.getTimerCount()).toBe(0);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(30_000);
    });
    expect(vi.mocked(readTerminal)).toHaveBeenCalledTimes(1);

    // Returning to visible while an in-flight read is still pending triggers an immediate follow-up read.
    vi.mocked(readTerminal).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveInFlight = resolve;
        })
    );
    Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
    fireEvent(document, new Event('visibilitychange'));
    expect(vi.mocked(readTerminal)).toHaveBeenCalledTimes(2);

    Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
    fireEvent(document, new Event('visibilitychange'));
    Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
    fireEvent(document, new Event('visibilitychange'));

    await act(async () => {
      resolveInFlight!(runningFrame(seq++, false));
    });
    expect(vi.mocked(readTerminal)).toHaveBeenCalledTimes(3);
  });

  it('keeps the new lease writable after a pending read-only poll fails during hidden takeover', async () => {
    vi.useFakeTimers();
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
        disconnect() {}
      }
    );
    vi.mocked(terminalCommand).mockImplementation(async (_id, cmd) => {
      if (cmd.action === 'attach') return { lease: cmd.takeControl ? 'lease-1' : null };
      return { info: runningFrame(1).info };
    });
    let rejectRead!: (cause: Error) => void;
    vi.mocked(readTerminal)
      .mockResolvedValue(runningFrame(2))
      .mockResolvedValueOnce(runningFrame(1, false))
      .mockImplementationOnce(
        () =>
          new Promise((_resolve, reject) => {
            rejectRead = reject;
          })
      );

    renderTerminal();
    await act(async () => {});
    await act(async () => vi.advanceTimersByTimeAsync(200));
    expect(readTerminal).toHaveBeenNthCalledWith(
      2,
      'term-1',
      1,
      undefined,
      expect.any(AbortSignal)
    );
    Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
    fireEvent(document, new Event('visibilitychange'));
    await act(async () => vi.advanceTimersByTimeAsync(1000));
    await act(async () => fireEvent.click(screen.getByRole('button', { name: '接管输入' })));
    expect(screen.queryByText('只读')).toBeNull();

    await act(async () => vi.advanceTimersByTimeAsync(4000));
    await act(async () => rejectRead(new Error('read-only poll failed')));
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.queryByText('只读')).toBeNull();
    expect(readTerminal).toHaveBeenCalledTimes(2);

    await act(async () => vi.advanceTimersByTimeAsync(999));
    expect(readTerminal).toHaveBeenCalledTimes(2);
    await act(async () => vi.advanceTimersByTimeAsync(1));
    expect(readTerminal).toHaveBeenNthCalledWith(
      3,
      'term-1',
      1,
      'lease-1',
      expect.any(AbortSignal)
    );
    await act(async () => vi.advanceTimersByTimeAsync(5000));
    expect(readTerminal).toHaveBeenNthCalledWith(
      4,
      'term-1',
      2,
      'lease-1',
      expect.any(AbortSignal)
    );
  });

  it('aborts an obsolete stalled read on takeover so the new lease keeps renewing while hidden', async () => {
    vi.useFakeTimers();
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
        disconnect() {}
      }
    );
    let leaseUntil = 0;
    const signals: (AbortSignal | undefined)[] = [];
    vi.mocked(terminalCommand).mockImplementation(async (_id, cmd) => {
      if (cmd.action === 'attach') return { lease: cmd.takeControl ? 'lease-1' : null };
      return { info: runningFrame(1).info };
    });
    vi.mocked(readTerminal).mockImplementation((_id, after, lease, signal) => {
      signals.push(signal);
      if (after === 1 && lease === undefined) {
        // Stalled read-only request that never resolves unless aborted.
        return new Promise(() => {});
      }
      const writable = lease === 'lease-1' && Date.now() < leaseUntil;
      if (writable) leaseUntil = Date.now() + 15_000;
      return Promise.resolve(runningFrame((after ?? 0) + 1, writable));
    });

    renderTerminal();
    await act(async () => {});
    await act(async () => vi.advanceTimersByTimeAsync(200));
    expect(signals[1]?.aborted).toBe(false);

    leaseUntil = Date.now() + 15_000;
    await act(async () => fireEvent.click(screen.getByRole('button', { name: '接管输入' })));
    expect(signals[1]?.aborted).toBe(true);
    expect(readTerminal).toHaveBeenNthCalledWith(
      3,
      'term-1',
      1,
      'lease-1',
      expect.any(AbortSignal)
    );

    Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
    fireEvent(document, new Event('visibilitychange'));
    await act(async () => vi.advanceTimersByTimeAsync(15_000));
    expect(readTerminal).toHaveBeenCalledTimes(6);
    expect(screen.queryByText('只读')).toBeNull();
  });

  it.each([false, true])('renews slow reads (hide in flight: %s)', async (hideWhilePending) => {
    vi.useFakeTimers();
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
        disconnect() {}
      }
    );
    let leaseUntil = Date.now() + 15_000;
    vi.mocked(terminalCommand).mockResolvedValue({ lease: 'lease-1' });
    const read = vi.mocked(readTerminal).mockImplementation(async (_id, after, lease) => {
      const writable = lease === 'lease-1' && Date.now() < leaseUntil;
      if (writable) leaseUntil = Date.now() + 15_000;
      return runningFrame((after ?? 0) + 1, writable);
    });
    let finishRead!: (frame: ReturnType<typeof runningFrame>) => void;
    read.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishRead = resolve;
        })
    );

    renderTerminal();
    await act(async () => {});
    expect(read).toHaveBeenNthCalledWith(
      1,
      'term-1',
      undefined,
      'lease-1',
      expect.any(AbortSignal)
    );
    const hide = () => {
      Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
      fireEvent(document, new Event('visibilitychange'));
    };
    if (hideWhilePending) hide();
    await act(async () => vi.advanceTimersByTimeAsync(11_000));
    expect(read).toHaveBeenCalledTimes(1);

    await act(async () => finishRead(runningFrame(1)));
    if (!hideWhilePending) {
      await act(async () => vi.advanceTimersByTimeAsync(50));
      expect(read).toHaveBeenCalledTimes(1);
      hide();
    }
    await act(async () => vi.advanceTimersByTimeAsync(0));
    expect(read).toHaveBeenNthCalledWith(2, 'term-1', 1, 'lease-1', expect.any(AbortSignal));
    expect(screen.queryByText('只读')).toBeNull();
    await act(async () => vi.advanceTimersByTimeAsync(5000));
    expect(read).toHaveBeenNthCalledWith(3, 'term-1', 2, 'lease-1', expect.any(AbortSignal));
    expect(screen.queryByText('只读')).toBeNull();
  });

  it('advances sequence once term.write queues a frame so takeover does not replay async writes', async () => {
    vi.useFakeTimers();
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
        disconnect() {}
      }
    );
    const pendingCallbacks: Array<() => void> = [];
    const written: string[] = [];
    terminal.writeCb = (data, cb) => {
      written.push(data);
      if (cb) pendingCallbacks.push(cb);
    };
    vi.mocked(terminalCommand).mockImplementation(async (_id, cmd) => {
      if (cmd.action === 'attach') return { lease: cmd.takeControl ? 'lease-1' : null };
      return { info: runningFrame(1).info };
    });
    const afterCursors: (number | undefined)[] = [];
    let pollCount = 0;
    vi.mocked(readTerminal).mockImplementation(async (_id, after, lease) => {
      afterCursors.push(after);
      pollCount++;
      if (pollCount === 1) {
        return {
          ...runningFrame(1, false),
          frame: { type: 'snapshot', data: 'boot\r\n' }
        };
      }
      if (pollCount === 2) {
        return {
          ...runningFrame(2, false),
          frame: { type: 'data', data: 'once-only' }
        };
      }
      return runningFrame(2, lease === 'lease-1');
    });

    renderTerminal();
    await act(async () => {});
    expect(written).toEqual(['boot\r\n']);
    await act(async () => pendingCallbacks.shift()?.());

    await act(async () => vi.advanceTimersByTimeAsync(200));
    expect(written).toEqual(['boot\r\n', 'once-only']);
    expect(pendingCallbacks).toHaveLength(1);

    // Takeover aborts activeRead while xterm's async write callback is still pending.
    await act(async () => fireEvent.click(screen.getByRole('button', { name: '接管输入' })));
    await act(async () => pendingCallbacks.shift()?.());

    expect(afterCursors).toEqual([undefined, 1, 2]);
  });

  it('continues renewing a valid hidden lease after a transient command failure clears local control', async () => {
    vi.useFakeTimers();
    try {
      let commandCalls = 0;
      vi.mocked(terminalCommand).mockImplementation(async (_id, cmd) => {
        commandCalls++;
        if (cmd.action === 'attach') return { lease: 'lease-1' };
        if (cmd.action === 'write') throw new Error('temporary network failure');
        return { info: runningFrame(1).info };
      });
      const read = vi
        .mocked(readTerminal)
        .mockImplementation(async (_id, after, lease) =>
          runningFrame((after ?? 0) + 1, lease === 'lease-1')
        );

      renderTerminal();
      await act(async () => {});
      expect(read).toHaveBeenCalledTimes(1);

      // Simulate a transient command failure right before the renderer becomes hidden.
      terminal.dataCb?.('ls\n');
      await act(async () => {});
      expect(commandCalls).toBeGreaterThanOrEqual(2);
      expect(screen.getByText('只读')).toBeTruthy();

      Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
      fireEvent(document, new Event('visibilitychange'));
      await act(async () => vi.advanceTimersByTimeAsync(5000));

      // Hidden lease keepalive must continue renewing the still-valid server lease.
      expect(read).toHaveBeenCalledTimes(2);
      expect(read).toHaveBeenLastCalledWith('term-1', 1, 'lease-1', expect.any(AbortSignal));
    } finally {
      vi.useRealTimers();
      Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
    }
  });

  it('resets unavailable state when switching to a new terminal id after a 404', async () => {
    vi.useFakeTimers();
    try {
      vi.mocked(terminalCommand).mockImplementation(async (id, cmd) => {
        if (id === 'term-gone' && cmd.action === 'attach') {
          throw new ApiError(404, 'not found');
        }
        if (cmd.action === 'attach') return { lease: 'lease-new' };
        return { info: runningFrame(1).info };
      });
      const read = vi
        .mocked(readTerminal)
        .mockImplementation(async (_id, after, lease) =>
          runningFrame((after ?? 0) + 1, lease === 'lease-new')
        );

      const view = render(
        <TerminalPanel
          id="term-gone"
          visible
          fontSize={2}
          resolvedThemeMode="light"
          themePackageId="default"
          customThemeColor="#000000"
          onTitle={vi.fn()}
        />
      );
      await act(async () => {});
      expect(screen.getByText(/请在工作区新建终端。/)).toBeTruthy();

      view.rerender(
        <TerminalPanel
          id="term-live"
          visible
          fontSize={2}
          resolvedThemeMode="light"
          themePackageId="default"
          customThemeColor="#000000"
          onTitle={vi.fn()}
        />
      );
      await act(async () => {});
      expect(screen.queryByText(/请在工作区新建终端。/)).toBeNull();
      expect(read).toHaveBeenCalledWith(
        'term-live',
        undefined,
        'lease-new',
        expect.any(AbortSignal)
      );

      // Verify hidden keepalive works for the newly attached terminal.
      Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
      fireEvent(document, new Event('visibilitychange'));
      await act(async () => vi.advanceTimersByTimeAsync(5000));
      expect(read).toHaveBeenLastCalledWith('term-live', 1, 'lease-new', expect.any(AbortSignal));
    } finally {
      vi.useRealTimers();
      Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
    }
  });

  it('hides the frozen xterm grid behind a create-entry empty state when attach 404s', async () => {
    vi.useFakeTimers();
    try {
      vi.stubGlobal(
        'ResizeObserver',
        class {
          observe() {}
          disconnect() {}
        }
      );
      vi.mocked(terminalCommand).mockImplementation(async () => {
        throw new ApiError(404, 'terminal gone');
      });
      const createRequests = vi.fn();
      window.addEventListener('keeco:terminal-create', createRequests);
      try {
        const view = renderTerminal();
        await act(async () => {});
        const grid = view.container.querySelector(
          '.workspace-terminal-screen'
        ) as HTMLElement;
        // The grid element stays mounted for the xterm ref but must be hidden.
        expect(grid).toBeTruthy();
        expect(grid.hasAttribute('hidden')).toBe(true);
        expect(screen.getByText('终端已不可用')).toBeTruthy();
        expect(screen.getByRole('button', { name: '新建终端' })).toBeTruthy();
        expect(screen.queryByText('只读')).toBeNull();
        fireEvent.click(screen.getByRole('button', { name: '新建终端' }));
        expect(createRequests).toHaveBeenCalledTimes(1);
      } finally {
        window.removeEventListener('keeco:terminal-create', createRequests);
      }
    } finally {
      vi.useRealTimers();
      Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
    }
  });
});
