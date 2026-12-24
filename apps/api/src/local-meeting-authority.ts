import type { LocalPluginAdmission } from './local-plugin-authority.js';
import type { MeetingApplicationGuard } from '@keeco/plugins/composition/libraries/recordings';
import { SqliteOwnerError } from '@keeco/storage';
import { StandardPluginError } from '@keeco/plugin-platform';

const failure = (statusCode: number, message: string) =>
  Object.assign(new Error(message), { statusCode, applicationPublicMessage: message });
/** Current owner/application intersection. Native callers additionally carry their original Run/call proof. */
export function localMeetingAuthority(options: {
  plugin(): LocalPluginAdmission;
  owner(): Promise<{ ownerId: string; deviceId: string; tenantId: string; userId: string } | null>;
  policy<T>(ownerId: string, capability: string, action: () => Promise<T>): Promise<T>;
  fence(): Promise<void>;
}): MeetingApplicationGuard {
  return async (actor, permission, action) => {
    try {
      const owner = await options.owner();
      if (
        !owner ||
        actor.ownerId !== owner.ownerId ||
        actor.tenantId !== owner.tenantId ||
        actor.userId !== owner.userId
      )
        throw failure(403, '会议不属于当前本机所有者。');
      const principal = {
        tenantId: owner.tenantId,
        subjectId: owner.userId,
        subjectKind: 'user' as const
      };
      const admitted = await options.plugin().resolve(principal);
      if (!admitted) throw failure(503, '会议暂不可用，请在插件中心查看状态或重试。');
      await options.plugin().assert(principal, admitted);
      return (await options.plugin().withCommit(principal, admitted, () =>
        options.policy(owner.ownerId, permission, async () => {
          const result = await action();
          // Executes the captured SQL policy and installation predicates before disclosure.
          await options.fence();
          return result;
        })
      )) as Awaited<ReturnType<typeof action>>;
    } catch (error) {
      if (
        (error instanceof SqliteOwnerError && error.code === 'sqlite_compare_and_swap_failed') ||
        (error instanceof StandardPluginError &&
          ['conflict', 'owner_unavailable', 'unauthorized'].includes(error.code))
      )
        throw failure(409, '会议状态或权限已变更，请重试。');
      throw error;
    }
  };
}
