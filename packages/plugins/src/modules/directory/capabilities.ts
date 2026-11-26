import { z } from 'zod';
import type { CapabilityDefinition } from '@keeco/plugin-permissions';

/** Shared with discovery, dispatch and approval matching. */
export const directorySearchSchema = z.strictObject({
  query: z.string().trim().max(1000).default(''),
  offset: z.number().int().min(0).max(100000).default(0),
  limit: z.number().int().min(1).max(50).default(20)
});

/** Module-owned catalogue entries; the host merges these into its one catalogue. */
export const directoryCapabilityDefinitions = [
  {
    id: 'organization.people.search',
    title: '查找同事',
    description: '按姓名或邮箱查询有权企业中的成员。',
    domain: '通讯录',
    delegated: true
  },
  {
    id: 'organization.teams.search',
    title: '查找团队',
    description: '查询有权企业的团队。',
    domain: '通讯录',
    delegated: true
  }
] as const satisfies readonly CapabilityDefinition[];

export const directoryCapabilityIds = directoryCapabilityDefinitions.map(
  (definition) => definition.id
);

/** Personal content and enterprise membership remain distinct consumers. */
export const personalContactCapabilityDefinitions = [
  {
    id: 'directory.read',
    title: '读取联系人',
    description: '读取当前所有者的个人联系人。',
    domain: '通讯录',
    delegated: true
  },
  {
    id: 'directory.create',
    title: '新建联系人',
    description: '为当前所有者新增个人联系人，不创建账号或企业成员。',
    domain: '通讯录',
    delegated: true
  },
  {
    id: 'directory.update',
    title: '修改联系人',
    description: '修改当前所有者的个人联系人。',
    domain: '通讯录',
    delegated: true
  },
  {
    id: 'directory.delete',
    title: '删除联系人',
    description: '从当前所有者的个人通讯录移除联系人。',
    domain: '通讯录',
    delegated: true
  }
] as const satisfies readonly CapabilityDefinition[];
