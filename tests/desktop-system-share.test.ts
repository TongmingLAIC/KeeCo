import { afterEach, expect, it, vi } from 'vitest';
import { access } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { systemShare } from '../apps/desktop/src/system-share.js';

vi.mock('node:fs/promises', () => ({ access: vi.fn(async () => undefined) }));
vi.mock('node:child_process', () => ({
  execFile: vi.fn((_program, _args, _options, done) => done(null, ''))
}));

function host(platform: string) {
  vi.clearAllMocks();
  vi.stubEnv('KEECO_MCP_TOKEN', 'ambient-secret');
  return {
    platform,
    systemEnvironment: () => ({
      SystemRoot: 'C:\\Windows',
      PATH: 'C:\\Windows\\System32;C:\\Windows',
      HOME: '/home/example',
      KEECO_API_KEY: 'injected-secret'
    }),
    sampleFile: () => 'C:\\KeeCo\\sample.png',
    hasMailHandler: vi.fn(() => true),
    showMenu: vi.fn(async (_path: string) => {})
  };
}

afterEach(() => {
  vi.unstubAllEnvs();
});

function expectNoCredentials(options: unknown) {
  expect(options).not.toHaveProperty('env.KEECO_API_KEY');
  expect(options).not.toHaveProperty('env.KEECO_MCP_TOKEN');
}

it('hands a single file to the macOS share menu without launching a process', async () => {
  const mac = host('darwin');
  const share = await systemShare(mac);
  await share!('/docs/report.pdf');
  expect(mac.showMenu).toHaveBeenCalledWith('/docs/report.pdf');
  expect(execFile).not.toHaveBeenCalled();
});

it('checks a Windows share verb on a sample and keeps document names out of executable arguments', async () => {
  const windows = host('win32');
  const share = await systemShare(windows);
  const file = "C:\\KeeCo\\O'Connor & $report.pdf";
  await share!(file);
  const [probe, handoff] = vi.mocked(execFile).mock.calls;
  expect(probe?.[0]).toBe('C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe');
  expect(probe?.[2]).toMatchObject({
    env: { KEECO_SHARE_ACTION: 'probe', KEECO_SHARE_DOCUMENT: windows.sampleFile() }
  });
  expect(handoff?.[1]).toEqual(probe?.[1]);
  expect(JSON.stringify(handoff?.[1])).not.toContain("O'Connor");
  expect(handoff?.[2]).toMatchObject({
    env: { SystemRoot: 'C:\\Windows', KEECO_SHARE_ACTION: 'show', KEECO_SHARE_DOCUMENT: file }
  });
  for (const call of [probe, handoff]) expectNoCredentials(call?.[2]);
  expect(await systemShare({ ...windows, sampleFile: () => undefined })).toBeUndefined();
});

it('offers Linux attachment drafts only with a mail handler and revokes them when it disappears', async () => {
  const linux = host('linux');
  vi.stubEnv('WAYLAND_DISPLAY', 'wayland-3');
  vi.stubEnv('DBUS_SESSION_BUS_ADDRESS', 'unix:path=/run/user/1000/bus');
  linux.hasMailHandler.mockReturnValueOnce(false);
  expect(await systemShare(linux)).toBeUndefined();
  const share = await systemShare(linux);
  expect(access).toHaveBeenCalled();
  const file = '/docs/报告 & summary.pdf';
  await share!(file);
  expect(execFile).toHaveBeenCalledWith(
    '/usr/bin/xdg-email',
    ['--attach', file],
    expect.objectContaining({
      env: expect.objectContaining({
        HOME: '/home/example',
        PATH: '/usr/bin:/bin',
        WAYLAND_DISPLAY: 'wayland-3',
        DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/1000/bus'
      })
    }),
    expect.any(Function)
  );
  expectNoCredentials(vi.mocked(execFile).mock.calls[0]?.[2]);
  linux.hasMailHandler.mockReturnValue(false);
  await expect(share!(file)).rejects.toThrow('mail_unavailable');
  expect(execFile).toHaveBeenCalledTimes(1);
});
