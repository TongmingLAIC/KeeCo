import { afterEach, describe, expect, it, vi } from 'vitest';

const apiCommand = vi.fn();
vi.mock('@keeco/shared/api/client', () => ({ apiCommand: (...args: unknown[]) => apiCommand(...args) }));

const { closeTerminal, terminalResourcePolicy } = await import('./terminalApi');

afterEach(() => {
  apiCommand.mockReset();
});

describe('closeTerminal', () => {
  it('shares one close flight across duplicate calls', async () => {
    let settle!: () => void;
    apiCommand.mockImplementation(
      () =>
        new Promise((resolve) => {
          settle = () => resolve({ info: { state: 'closed' } });
        })
    );
    const first = closeTerminal('t1');
    const second = closeTerminal('t1');
    expect(apiCommand).toHaveBeenCalledTimes(1);
    settle();
    await expect(first).resolves.toBeUndefined();
    await expect(second).resolves.toBeUndefined();
    // A later close after the flight settled issues a fresh command.
    apiCommand.mockResolvedValue({ info: { state: 'closed' } });
    await closeTerminal('t1');
    expect(apiCommand).toHaveBeenCalledTimes(2);
  });

  it('retries a transient close failure before surfacing it', async () => {
    apiCommand
      .mockRejectedValueOnce(Object.assign(new Error('结束进程尚未确认，请重试。'), { status: 500 }))
      .mockResolvedValueOnce({ info: { state: 'closed' } });
    await expect(terminalResourcePolicy.close('t2')).resolves.toBeUndefined();
    expect(apiCommand).toHaveBeenCalledTimes(2);
  });

  it('treats 404 as already closed and stops retrying', async () => {
    apiCommand.mockRejectedValue(Object.assign(new Error('missing'), { status: 404 }));
    await expect(terminalResourcePolicy.close('t3')).resolves.toBeUndefined();
    expect(apiCommand).toHaveBeenCalledTimes(1);
  });

  it('surfaces a persistent failure after the retry budget', async () => {
    apiCommand.mockRejectedValue(Object.assign(new Error('still failing'), { status: 500 }));
    await expect(terminalResourcePolicy.close('t4')).rejects.toThrow('still failing');
    expect(apiCommand).toHaveBeenCalledTimes(3);
  });
});
