import type { LocalPluginAdmission } from '../../../composition/local-authority-contracts.js';
import type { WhiteboardApplicationGuard } from '@keeco/plugins/whiteboard';
import { SqliteOwnerError } from '@keeco/storage';
import { StandardPluginError } from '@keeco/plugin-platform';

const failure = (statusCode: number, message: string) =>
  Object.assign(new Error(message), { statusCode, applicationPublicMessage: message });
/** Original owner and application authority, enclosing the original native invocation when present. */
export function localWhiteboardAuthority(options: {
  plugin(): LocalPluginAdmission;
  owner(): Promise<{ ownerId: string; userId: string; tenantId: string } | null>;
  policy<T>(ownerId: string, permission: string, action: () => Promise<T>): Promise<T>;
  fence(): Promise<void>;
}): WhiteboardApplicationGuard {
  return async (actor, permission, action) => {
    try {
      const owner = await options.owner();
      if (!owner || owner.ownerId !== actor.ownerId)
        throw failure(403, '白板不属于当前本机所有者。');
      const principal = {
        tenantId: owner.tenantId,
        subjectId: owner.userId,
        subjectKind: 'user' as const
      };
      const admitted =
        actor.invocation?.kind === 'agent'
          ? actor.invocation.context.pluginComponent
          : await options.plugin().resolve(principal);
      if (!admitted) throw failure(503, '白板暂不可用，请在插件中心查看状态或重试。');
      await options.plugin().assert(principal, admitted);
      return (await options.plugin().withCommit(principal, admitted, () =>
        options.policy(owner.ownerId, permission, async () => {
          actor.signal?.throwIfAborted();
          const result = await action();
          actor.signal?.throwIfAborted();
          await options.fence();
          actor.signal?.throwIfAborted();
          return result;
        })
      )) as Awaited<ReturnType<typeof action>>;
    } catch (error) {
      if (
        (error instanceof SqliteOwnerError && error.code === 'sqlite_compare_and_swap_failed') ||
        (error instanceof StandardPluginError &&
          ['conflict', 'owner_unavailable', 'unauthorized'].includes(error.code))
      )
        throw failure(409, '白板状态或权限已变更，请重试。');
      throw error;
    }
  };
}
