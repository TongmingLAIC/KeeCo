import { ConfirmActionButton } from '@keeco/components/basic';
import { skillHubApi } from './api/skillHub';
import { useSkillHubInstalled } from './hooks/skillHub';
import { installedSkillCatalogKey, queryKeys } from '@keeco/shared/hooks/queryKeys';
import { ApiError, apiProblemCode } from '@keeco/shared/api/errors';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Trash2 } from 'lucide-react';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';
/** Hub codes only; process output and remote messages are never rendered. */
function describeUninstallError(error: unknown) {
  if (error instanceof ApiError) {
    const code = apiProblemCode(error);
    if (code === 'hub_not_found' || code === 'skill_not_found')
      return copy('此技能的采集安装记录不存在，可能已被卸载。');
    if (code === 'skill_unauthorized' || code === 'skill_forbidden')
      return copy('当前账号没有卸载此技能的权限。');
  }
  return copy('卸载未完成，请检查网络后重试。');
}

export function SkillUninstall({
  skillId,
  name,
  onBack
}: {
  skillId: string;
  name: string;
  onBack: () => void;
}) {
  const queryClient = useQueryClient();
  const hubInstalled = useSkillHubInstalled({ enabled: true });
  // The hub list corroborates the row; when it is unavailable the row evidence stands.
  const showUninstall =
    !hubInstalled.data || hubInstalled.data.some((item) => item.skill?.id === skillId);
  const uninstall = useMutation({
    mutationFn: async () => {
      await skillHubApi.uninstall(skillId);
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: installedSkillCatalogKey }),
        queryClient.invalidateQueries({ queryKey: queryKeys.skillHub.installed }),
        queryClient.invalidateQueries({ queryKey: queryKeys.selfSkills.skills })
      ]);
    },
    onSuccess: onBack
  });
  if (!showUninstall) return null;
  return (
    <ConfirmActionButton
      type="default"
      icon={<Trash2 size={15} aria-hidden />}
      disabled={uninstall.isPending}
      confirmationTone="danger"
      confirmTitle={copy('卸载「{{name}}」？', { name: name })}
      confirmLabel={copy('卸载')}
      confirmContent={<p>{copy('将移除本机安装的该技能及其采集记录，社区端的原技能不受影响。')}</p>}
      describeError={describeUninstallError}
      onConfirm={() => uninstall.mutateAsync()}
    >
      {uninstall.isPending ? copy('卸载中…') : copy('卸载')}
    </ConfirmActionButton>
  );
}
