import { Button, Modal, StatusNotice } from '@keeco/components/basic';
import { localizedAssetField } from '@keeco/contracts';
import { ApiError } from '@keeco/shared/api/errors';
import { installedSkillCatalogKey, queryKeys } from '@keeco/shared/hooks/queryKeys';
import { interfaceCopy as copy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import type { SessionSkillSelection } from '@keeco/shared/pluginUI/sessionComposerIntegration';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef } from 'react';
import { skillHubApi, type SkillHubInstalledView } from './api/skillHub';

export type UninstallRequest = { name: string } | { recent: SessionSkillSelection | undefined };

export function skillUninstallRequest(
  text: string,
  recent?: SessionSkillSelection
): UninstallRequest | undefined {
  if (text.length > 512) return;
  const name = /^(?:请)?(?:帮我)?卸载[ \t]*(?:技能[：: \t]+)?([^，,。！？!?\r\n]+?)[。！!]?$/
    .exec(text.trim())?.[1]
    ?.trim();
  if (!name || /^(?:后|前)(?:会|怎么|如何)|(?:吗|呢|怎么办|怎么做)$/.test(name)) return;
  if (/^刚(?:刚)?安?装的技能$/.test(name)) return { recent };
  return { name: name.replace(/^(?:「(.+)」|“(.+)”)$/, '$1$2') };
}

async function matchingInstallations(request: UninstallRequest, signal?: AbortSignal) {
  const { data } = await skillHubApi.listInstalled(signal);
  const found = new Map<string, SkillHubInstalledView>();
  for (const record of data) {
    const { skill, acquisitionId, revisionId, skillName } = record;
    if (!skill?.id || skill.status !== 'active' || !acquisitionId || !revisionId) continue;
    if (skill.latestRevisionId && skill.latestRevisionId !== revisionId) continue;
    if ('recent' in request) {
      if (skill.id !== request.recent?.skillId || revisionId !== request.recent.revisionId)
        continue;
    } else {
      const names = [
        skillName,
        skill.name,
        ...Object.values(skill.i18n?.translations ?? {}).map((messages) => messages.name)
      ];
      if (!names.some((name) => typeof name === 'string' && name.trim() === request.name)) continue;
    }
    found.set(skill.id, record);
  }
  return [...found.values()];
}

export function SessionSkillUninstall({
  request,
  scope,
  onClose,
  onUnmatched,
  onUninstalled
}: {
  request: UninstallRequest;
  scope: string;
  onClose(): void;
  onUnmatched(): void;
  onUninstalled(skillId: string, name: string): void;
}) {
  const language = useInterfaceLanguage();
  const queryClient = useQueryClient();
  const missingRecent = 'recent' in request && !request.recent;
  const lookup = useQuery({
    queryKey: ['session-skill-uninstall', scope, request],
    queryFn: ({ signal }) => matchingInstallations(request, signal),
    enabled: !missingRecent,
    staleTime: Infinity,
    gcTime: 0,
    retry: false
  });
  const target = lookup.data?.length === 1 ? lookup.data[0] : undefined;
  const unmatched = lookup.data?.length === 0;
  const skill = target?.skill;
  const name = localizedAssetField(skill, 'name', language);
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  useEffect(() => {
    if (unmatched) onUnmatched();
  }, [unmatched, onUnmatched]);
  const uninstall = useMutation({
    retry: false,
    mutationFn: async () => {
      if (!target || !skill) return;
      const current = await matchingInstallations(request);
      if (!mounted.current) return;
      if (
        current.length !== 1 ||
        current[0]?.skill?.id !== skill.id ||
        current[0].acquisitionId !== target.acquisitionId ||
        current[0].revisionId !== target.revisionId
      )
        return false;
      const { data } = await skillHubApi.uninstall(skill.id);
      if (data?.uninstalled !== true) throw new Error(copy('卸载未完成，请检查网络后重试。'));
      if (mounted.current) onUninstalled(skill.id, name);
      for (const queryKey of [
        installedSkillCatalogKey,
        queryKeys.skillHub.installed,
        queryKeys.selfSkills.skills
      ])
        void queryClient.invalidateQueries({ queryKey });
    }
  });
  function failureMessage() {
    const error = lookup.error ?? uninstall.error;
    if (error instanceof ApiError && (error.status === 401 || error.status === 403))
      return copy('当前账号没有卸载此技能的权限。');
    if (lookup.error) return copy('技能目录读取失败');
    if (uninstall.data === false || (error instanceof ApiError && error.isNotFound))
      return copy('技能安装已变化，请刷新后重试。');
    if (uninstall.error) return copy('卸载未完成，请检查网络后重试。');
    if (missingRecent) return copy('无法确定刚安装的技能，请指定完整的技能名称。');
    if (unmatched)
      return copy('未找到名称完全匹配的已安装社区技能。再次发送会作为普通消息交给智能体。');
    if (lookup.data && !target) return copy('有多个同名社区技能，请到技能目录核对后卸载。');
  }
  const failure = failureMessage();
  const pending = uninstall.isPending;
  return (
    <Modal
      open
      title={skill ? copy('卸载「{{name}}」？', { name }) : copy('卸载技能')}
      confirmationTone={skill ? 'danger' : undefined}
      closable={!pending}
      keyboard={!pending}
      mask={{ closable: !pending }}
      onCancel={() => !pending && onClose()}
      footer={
        <>
          <Button disabled={pending} onClick={onClose}>
            {copy('取消')}
          </Button>
          {skill && !failure && (
            <Button type="primary" danger loading={pending} onClick={() => uninstall.mutate()}>
              {copy('确认卸载')}
            </Button>
          )}
        </>
      }
    >
      {failure ? (
        <StatusNotice as="p" tone="error" role="alert">
          {failure}
        </StatusNotice>
      ) : target ? (
        <>
          <p>{[target.skillName, target.version, target.sourceKey].filter(Boolean).join(' · ')}</p>
          <p>{copy('卸载后，所有会话都将无法使用该技能的任何版本。聊天记录会保留。')}</p>
        </>
      ) : (
        <p role="status">{copy('正在读取…')}</p>
      )}
    </Modal>
  );
}
