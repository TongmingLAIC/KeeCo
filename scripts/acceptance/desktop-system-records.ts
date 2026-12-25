import { randomInt } from 'node:crypto';
import { tmpdir } from 'node:os';
import { createInterface } from 'node:readline/promises';
import { newEntityId } from '@keeco/ids';
import {
  HostKeyProvider,
  SocketHostControlTransport
} from '../../apps/api/src/host-key-provider.js';
import { desktopLayout } from '../../apps/desktop/src/config-bootstrap.js';
import { acceptancePath } from './acceptance-location.mjs';

if (!['win32', 'linux'].includes(process.platform) || !process.stdin.isTTY)
  throw new Error('请在 Windows 或 Linux 桌面的交互终端运行。');

const layout = desktopLayout(acceptancePath(), process.platform, tmpdir());
const host = new HostKeyProvider({
  transport: new SocketHostControlTransport({
    socketPath: layout.socketPath,
    handshakePath: layout.noncePath
  })
});
const terminal = createInterface({ input: process.stdin, output: process.stdout });
const verified: string[] = [];

// An OS handoff can succeed even if only the application chooser appears.
async function verify(label: string, show: (code: string) => Promise<void>) {
  const code = String(randomInt(100000, 1000000));
  await show(code);
  const answer = await terminal.question(`请输入${label}中的六位数字，未显示请直接按回车。`);
  if (answer.trim() !== code) throw new Error(`${label}未验证。`);
  verified.push(label);
}

try {
  const actions = await host.systemRecordActions();
  const nextDay = Date.now() + 86_400_000;
  console.log('请核对系统应用中的预览并关闭，不要保存或导入。请保持 KeeCo 在后台。');
  for (const action of ['events.open', 'contacts.open'] as const) {
    if (!actions.includes(action)) throw new Error(`桌面宿主未提供 ${action}`);
    await verify(action === 'events.open' ? '日历标题' : '联系人姓名', async (code) => {
      const label = `KeeCo ${code}`;
      const result = await host.systemRecords({
        kind: 'run',
        action,
        ...(action === 'events.open'
          ? {
              eventUid: newEntityId(),
              input: {
                title: label,
                startAt: new Date(nextDay).toISOString(),
                endAt: new Date(nextDay + 1_800_000).toISOString()
              }
            }
          : { input: { name: label } })
      });
      if (result.status !== 'opened') throw new Error(`系统应用未打开 ${action}`);
    });
  }
  if (!(await host.systemNotificationsAvailable())) throw new Error('桌面宿主无法发送系统通知。');
  await verify('系统通知', (code) =>
    host.showNotification({ id: newEntityId(), title: 'KeeCo 验收', body: code })
  );
} finally {
  terminal.close();
  await host.close();
  console.log(JSON.stringify({ platform: process.platform, verified }));
}
