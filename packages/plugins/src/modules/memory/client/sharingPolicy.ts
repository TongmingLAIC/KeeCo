import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';

type Grant = { read: boolean; write: boolean };
export const memorySharingPolicy = {
  packageKey: 'keeco.memory',
  title: '按记忆范围授权',
  description: '为每个范围单独选择读取和写入权限。',
  scopeLabel: '记忆范围',
  kindLabel: (kind: string) => (kind === 'personal' ? '个人' : kind === 'project' ? '项目' : kind),
  tools: (rights: Grant[]) => [
    ...(rights.some((row) => row.read) ? ['memory.read'] : []),
    ...(rights.some((row) => row.write) ? ['memory.write'] : [])
  ],
  selectionLabel: (rights: Grant[]) =>
    [
      copy('已选 {{count}} 个记忆范围', { count: rights.length }),
      rights.some((row) => row.read) && copy('读取'),
      rights.some((row) => row.write) && copy('写入')
    ]
      .filter(Boolean)
      .join(' · ')
};
