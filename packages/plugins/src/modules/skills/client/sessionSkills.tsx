import { useRef, useState, useEffect, useCallback, type RefObject } from 'react';
import { useLocation, useSearchParams } from 'react-router-dom';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { Button as ControlButton } from '@keeco/components/basic/Controls';
import type { AgentInputComposerCapabilityGroup } from '@keeco/components/advanced';
import { composerSkillToken, removeComposerToken } from '@keeco/components/advanced/composerTags';
import { appStoreSessionSelectionSchema } from '@keeco/contracts';
import { entityIdSchema } from '@keeco/contracts/interaction/identity';
import { spectrumIcons } from '@keeco/shared/icons/SpectrumIcon';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import type { SessionSkillSelection } from '@keeco/shared/pluginUI/sessionComposerIntegration';
import { useSessionSkills } from './useSessionSkills';
import { resolveSkillChoice, installedSkillSelections } from './sessionSkillCatalog';
import { SessionSkillInstall, type SkillInstallStart } from './SessionSkillInstall';
import {
  SessionSkillUninstall,
  skillUninstallRequest,
  type UninstallRequest
} from './SessionSkillUninstall';

function skillInstallLink(text: string) {
  const request = text
    .trim()
    .replace(/\\\r?\n/g, '\n')
    .replace('https\\://', 'https://');
  const lines = request
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  let link =
    /^(?:请)?(?:帮我)?(?:下载并)?安装(?:这个)?(?:\s*(?:技能|skill))?[：:\s]+(https:\/\/[^\s。！？]+)[。！]?$/i.exec(
      request
    )?.[1];
  if (
    lines.length === 3 &&
    /^(?:请)?下载(?:并阅读)?(?:这个)?技能[：:].+/.test(lines[0]!) &&
    /^先查看\s*SKILL\.md[^。！？?!]*[，,]再(?:协助我|帮我)?(?:在当前\s*Agent\s*中)?安装(?:使用)?[。！!]?$/i.test(
      lines[2]!
    )
  ) {
    link = /^文件地址[：:]\s*(https:\/\/\S+)$/.exec(lines[1]!)?.[1];
  }
  if (!link) return;
  const url = URL.parse(link);
  if (
    url?.pathname === '/api/skills/package' &&
    url.searchParams.has('id') &&
    url.searchParams.has('version') &&
    !url.username &&
    !url.password
  )
    return link;
}

type SkillLaunch = {
  clearSkillSelections?: boolean;
  skillReference?: SessionSkillSelection & { name: string };
  skillReferences?: (SessionSkillSelection & { name: string })[];
};

function prepareSkillLaunch(prefill: SkillLaunch, previous: SessionSkillSelection[]) {
  if (
    prefill.skillReferences &&
    (!appStoreSessionSelectionSchema.safeParse({
      skills: prefill.skillReferences.map(
        ({ skillId, revisionId, storeInstallationId, storeInstallationRevisionId }) => ({
          skillId,
          revisionId,
          storeInstallationId,
          ...(storeInstallationRevisionId ? { storeInstallationRevisionId } : {})
        })
      )
    }).success ||
      new Set(prefill.skillReferences.map((skill) => skill.storeInstallationId)).size !== 1)
  ) {
    return { error: interfaceCopy('技能安装已变化，请从技能目录重新选择。') };
  }
  const incoming =
    prefill.skillReferences ?? (prefill.skillReference ? [prefill.skillReference] : []);
  const prior = prefill.clearSkillSelections ? [] : previous;
  const incomingIds = new Set(incoming.map((skill) => skill.skillId));
  const merged = [
    ...prior.filter((skill) => !incomingIds.has(skill.skillId)),
    ...incoming.map(
      ({ skillId, revisionId, storeInstallationId, storeInstallationRevisionId }) => ({
        skillId,
        revisionId,
        ...(storeInstallationId ? { storeInstallationId } : {}),
        ...(storeInstallationRevisionId ? { storeInstallationRevisionId } : {})
      })
    )
  ];

  return {
    blocked: merged.length > 8,
    skills: incoming.length || prefill.clearSkillSelections ? merged : undefined
  };
}

export function SkillLaunchConflict({
  retry,
  discard
}: {
  retry: () => void;
  discard: () => void;
}) {
  return (
    <StatusNotice as="p" tone="error" className="sess-notice" role="alert">
      {interfaceCopy('最多选择 8 项技能；请先移除部分选择，再重试添加。')}
      <ControlButton htmlType="button" className="sess-text-button" onClick={retry}>
        {interfaceCopy('重试添加技能')}
      </ControlButton>
      <ControlButton htmlType="button" className="sess-text-button" onClick={discard}>
        {interfaceCopy('不添加')}
      </ControlButton>
    </StatusNotice>
  );
}

export function useComposerSkills({
  operationScope,
  activeScope,
  signedIn,
  remoteSession,
  showingCommands,
  catalogView,
  storage,
  prefill,
  agentId,
  setNotice,
  locked,
  tenantId
}: {
  operationScope: string;
  activeScope: RefObject<string>;
  signedIn: boolean;
  remoteSession: boolean;
  showingCommands: boolean;
  catalogView?: string;
  storage: { read(): SessionSkillSelection[]; write(values: SessionSkillSelection[]): void };
  prefill?: SkillLaunch;
  agentId?: string;
  setNotice: (notice?: string) => void;
  locked?: boolean;
  tenantId?: string;
}) {
  const [skillsSelectionDraft, setSkillsSelectionDraft] = useState(() => ({
    key: operationScope,
    values: storage.read()
  }));
  const selectedSkills =
    skillsSelectionDraft.key === operationScope ? skillsSelectionDraft.values : [];
  const skillsSelectionRef = useRef(skillsSelectionDraft);
  const setSelectedSkills = useCallback(
    (
      update:
        SessionSkillSelection[] | ((prior: SessionSkillSelection[]) => SessionSkillSelection[])
    ) => {
      const prior = skillsSelectionRef.current;
      const next = {
        key: operationScope,
        values:
          typeof update === 'function'
            ? update(prior.key === operationScope ? prior.values : [])
            : update
      };
      skillsSelectionRef.current = next;
      setSkillsSelectionDraft(next);
    },
    [operationScope]
  );

  useEffect(() => {
    setSelectedSkills(storage.read());
  }, [storage, setSelectedSkills]);
  useEffect(() => {
    if (skillsSelectionDraft.key === operationScope) storage.write(skillsSelectionDraft.values);
  }, [storage, skillsSelectionDraft, operationScope]);

  const prepareLaunch = useCallback(
    (launch: SkillLaunch) => {
      const current = skillsSelectionRef.current;
      const result = prepareSkillLaunch(
        launch,
        current.key === operationScope ? current.values : []
      );
      return {
        error: result.error,
        blocked: result.blocked,
        commit() {
          if (!result.error && !result.blocked && result.skills) setSelectedSkills(result.skills);
        }
      };
    },
    [operationScope, setSelectedSkills]
  );
  const location = useLocation();
  const reviewScope = JSON.stringify([operationScope, tenantId]);
  const [lastInstall, setLastInstall] = useState<
    SessionSkillSelection & { scope: string; pending: boolean }
  >();
  const [installParams, setInstallParams] = useSearchParams();
  const acquisitionIds = [...new Set(installParams.getAll('skillAcquisition'))];
  const oldAsset = installParams.get('hubAsset');
  const oldSource = installParams.get('hubSource');
  const oldVersion = installParams.get('hubVersion');
  const [request, setRequest] = useState<
    { scope: string; completed(): void } & (
      { url: string } | { uninstall: UninstallRequest; text: string }
    )
  >();
  const localRequest = request?.scope === reviewScope ? request : undefined;
  const unmatchedUninstall = useRef<string>(undefined);
  const requestedUninstall =
    localRequest && 'uninstall' in localRequest ? localRequest.text : undefined;
  const markUnmatched = useCallback(() => {
    unmatchedUninstall.current = requestedUninstall;
  }, [requestedUninstall]);
  const skillInstallStart: SkillInstallStart | undefined =
    localRequest && 'url' in localRequest
      ? { packageUrl: localRequest.url }
      : acquisitionIds.length &&
          acquisitionIds.length <= 32 &&
          acquisitionIds.every((id) => entityIdSchema.safeParse(id).success)
        ? { acquisitionIds }
        : oldAsset && oldSource && oldVersion && entityIdSchema.safeParse(oldAsset).success
          ? { remoteAssetId: oldAsset, sourceKey: oldSource, version: oldVersion }
          : undefined;
  const closeSkillReview = () => {
    if (localRequest) {
      setRequest(undefined);
      return;
    }
    if (acquisitionIds.length || oldAsset) {
      const next = new URLSearchParams(installParams);
      for (const key of ['skillAcquisition', 'hubAsset', 'hubSource', 'hubVersion'])
        next.delete(key);
      setInstallParams(next, { replace: true, state: location.state });
    }
  };
  const skillsCatalog = useSessionSkills(
    signedIn &&
      !remoteSession &&
      (showingCommands || catalogView === 'skill' || selectedSkills.length > 0)
  );
  const skillSourceUnavailable = (selection: SessionSkillSelection) => {
    if (!skillsCatalog.unavailable) return false;
    return (
      !skillsCatalog.data?.some(
        (row) =>
          (row.storeInstallationId ?? row.id) ===
          (selection.storeInstallationId ?? selection.skillId)
      ) &&
      (skillsCatalog.unavailable === 'partial' ||
        (selection.storeInstallationId
          ? skillsCatalog.unavailable === 'published'
          : skillsCatalog.unavailable !== 'published'))
    );
  };
  const selectedSkillSourceUnavailable = selectedSkills.some(skillSourceUnavailable);
  const blockedSkill = skillsCatalog.data?.find(
    (skill) =>
      skill.userInvocable === false &&
      selectedSkills.some(
        (pin) =>
          (pin.storeInstallationId ?? pin.skillId) === (skill.storeInstallationId ?? skill.id)
      )
  );
  const latestSkillsCatalog = useRef(skillsCatalog);
  latestSkillsCatalog.current = skillsCatalog;
  const pendingSkillSelections = useRef(new Map<string, { skills: Set<string> }>());
  const [skillSelecting, setSkillSelecting] = useState(false);
  useEffect(() => {
    setRequest(undefined);
    setLastInstall(undefined);
    pendingSkillSelections.current.clear();
    setSkillSelecting(false);
    return () => pendingSkillSelections.current.clear();
  }, [reviewScope]);
  // Only revisions admission can actually seal: active skill, ready
  // non-revoked revision. The server re-verifies regardless.
  const skillChoices = (skillsCatalog.data ?? []).filter(
    (skill) =>
      skill.status === 'active' &&
      skill.latestRevisionId &&
      !skill.latestRevisionRevoked &&
      (skill.latestRevisionStatus ?? 'ready') === 'ready'
  );
  const toggleSkill = async (installationId: string, selected: boolean) => {
    if (!selected) {
      pendingSkillSelections.current.delete(installationId);
      setSkillSelecting(pendingSkillSelections.current.size > 0);
      setSelectedSkills((prior) =>
        prior.filter((entry) => (entry.storeInstallationId ?? entry.skillId) !== installationId)
      );
      return;
    }
    const choice = skillChoices.find(
      (skill) => (skill.storeInstallationId ?? skill.id) === installationId
    );
    if (!choice || choice.userInvocable === false) return;
    const expected = installedSkillSelections(choice);
    const token = { skills: new Set(expected.map((skill) => skill.skillId)) };
    // The latest explicit choice wins when two installations contain the same skill.
    for (const [id, pending] of pendingSkillSelections.current)
      if ([...pending.skills].some((id) => token.skills.has(id)))
        pendingSkillSelections.current.delete(id);
    pendingSkillSelections.current.set(installationId, token);
    setSkillSelecting(true);
    try {
      const selections = await resolveSkillChoice(choice);
      if (
        pendingSkillSelections.current.get(installationId) !== token ||
        activeScope.current !== operationScope
      )
        return;
      const current = latestSkillsCatalog.current.data?.find(
        (entry) => (entry.storeInstallationId ?? entry.id) === installationId
      );
      if (
        !current ||
        current.userInvocable === false ||
        latestSkillsCatalog.current.error ||
        current.status !== 'active' ||
        current.latestRevisionRevoked ||
        (current.latestRevisionStatus ?? 'ready') !== 'ready' ||
        JSON.stringify(installedSkillSelections(current)) !== JSON.stringify(expected) ||
        selections.length !== token.skills.size ||
        selections.some((skill) => !token.skills.has(skill.skillId))
      )
        throw new Error(interfaceCopy('技能安装已变化，请刷新后重试。'));
      const prior =
        skillsSelectionRef.current.key === operationScope ? skillsSelectionRef.current.values : [];
      const merged = [
        ...prior.filter(
          (skill) =>
            skill.storeInstallationId !== installationId && !token.skills.has(skill.skillId)
        ),
        ...selections
      ];
      if (merged.length > 8)
        throw new Error(interfaceCopy('最多选择 8 项技能，请先移除部分技能后重试。'));
      setSelectedSkills(merged);
      setNotice(undefined);
    } catch (error) {
      if (
        pendingSkillSelections.current.get(installationId) === token &&
        activeScope.current === operationScope
      )
        setNotice(error instanceof Error ? error.message : interfaceCopy('技能读取失败，请重试。'));
    } finally {
      if (pendingSkillSelections.current.get(installationId) === token) {
        pendingSkillSelections.current.delete(installationId);
        setSkillSelecting(pendingSkillSelections.current.size > 0);
      }
    }
  };
  const skillDrift =
    !skillsCatalog.isLoading &&
    !skillsCatalog.error &&
    selectedSkills.some((selection) => {
      if (skillSourceUnavailable(selection)) return false;
      const skill = skillsCatalog.data?.find(
        (entry) =>
          (selection.storeInstallationRevisionId ||
            installedSkillSelections(entry).some((pin) => pin.skillId === selection.skillId)) &&
          entry.storeInstallationId === selection.storeInstallationId
      );
      return (
        !skill ||
        (skill.availableRevisionIds &&
          !skill.availableRevisionIds.includes(selection.revisionId)) ||
        skill.status !== 'active' ||
        (installedSkillSelections(skill).find((pin) => pin.skillId === selection.skillId)
          ?.revisionId === selection.revisionId &&
          (skill.latestRevisionRevoked || (skill.latestRevisionStatus ?? 'ready') !== 'ready'))
      );
    });
  const skillCompositionChanged =
    !skillsCatalog.isLoading &&
    !skillsCatalog.error &&
    (skillsCatalog.data ?? []).some((skill) => {
      const selected = selectedSkills.filter(
        (pin) =>
          (pin.storeInstallationId ?? pin.skillId) === (skill.storeInstallationId ?? skill.id)
      );
      if (selected.some((pin) => pin.storeInstallationRevisionId)) return false;
      const pins = installedSkillSelections(skill);
      return (
        selected.length > 0 &&
        (selected.length !== pins.length ||
          pins.some((pin) => !selected.some((prior) => prior.skillId === pin.skillId)))
      );
    });
  const skillVersionUpdated =
    !skillsCatalog.isLoading &&
    !skillsCatalog.error &&
    selectedSkills.some((selection) => {
      const skill = skillsCatalog.data?.find(
        (entry) =>
          installedSkillSelections(entry).some((pin) => pin.skillId === selection.skillId) &&
          entry.storeInstallationId === selection.storeInstallationId
      );
      return (
        skill?.status === 'active' &&
        !skill.availableRevisionIds &&
        Boolean(skill.latestRevisionId) &&
        installedSkillSelections(skill).find((pin) => pin.skillId === selection.skillId)
          ?.revisionId !== selection.revisionId
      );
    });
  const skillGroup: AgentInputComposerCapabilityGroup = {
    id: 'skill',
    label: interfaceCopy('技能'),
    description: interfaceCopy('为本轮任务启用已安装的技能'),
    icon: spectrumIcons.skill,
    limit: 8,
    loading: skillsCatalog.isLoading || skillSelecting,
    error: skillsCatalog.error
      ? interfaceCopy('技能目录读取失败')
      : skillsCatalog.unavailable
        ? interfaceCopy('部分技能加载失败')
        : undefined,
    emptyText: interfaceCopy('还没有可用的技能，可先在技能目录安装'),
    disabledReason: !signedIn
      ? interfaceCopy('登录后可选择技能')
      : agentId
        ? interfaceCopy('智能体发布自带技能，不能追加技能选择。')
        : undefined,
    onReload: () => void skillsCatalog.refetch(),
    onToggle: (item, selected) => void toggleSkill(item.id, selected),
    items: [
      ...skillChoices.map((skill) => {
        const selected = selectedSkills.filter(
          (pin) =>
            (pin.storeInstallationId ?? pin.skillId) === (skill.storeInstallationId ?? skill.id)
        );
        const selection = selected.length > 0;
        const pins = installedSkillSelections(skill);
        const compositionChanged =
          selection &&
          !selected.some((pin) => pin.storeInstallationRevisionId) &&
          (selected.length !== pins.length ||
            pins.some((pin) => !selected.some((prior) => prior.skillId === pin.skillId)));
        return {
          id: skill.storeInstallationId ?? skill.id,
          name: skill.name,
          enterpriseProvided: skill.enterpriseProvided,
          icon: skill.icon,
          userInvocable: skill.userInvocable,
          description:
            selection &&
            !skill.availableRevisionIds &&
            pins.some(
              (pin) =>
                selected.find((prior) => prior.skillId === pin.skillId)?.revisionId !==
                pin.revisionId
            )
              ? interfaceCopy(
                  selected.some((pin) => pin.storeInstallationRevisionId)
                    ? '版本已更新，保留所选版本'
                    : '版本已更新，新任务使用当前安装版本'
                )
              : skill.description || undefined,
          selected: Boolean(selection),
          warning:
            selection && agentId
              ? interfaceCopy('智能体发布自带技能，发送前请移除')
              : compositionChanged
                ? interfaceCopy('已安装的技能组合发生变化，请更新选择。')
                : undefined
        };
      }),
      ...selectedSkills
        .filter(
          (selection) =>
            !skillChoices.some(
              (skill) =>
                (skill.storeInstallationId ?? skill.id) ===
                (selection.storeInstallationId ?? selection.skillId)
            )
        )
        .filter(
          (selection, index, selections) =>
            selections.findIndex(
              (entry) =>
                (entry.storeInstallationId ?? entry.skillId) ===
                (selection.storeInstallationId ?? selection.skillId)
            ) === index
        )
        .map((selection) => ({
          id: selection.storeInstallationId ?? selection.skillId,
          name:
            skillsCatalog.data?.find((skill) => skill.id === selection.skillId)?.name ??
            (
              prefill?.skillReferences ?? (prefill?.skillReference ? [prefill.skillReference] : [])
            ).find((skill) => skill.skillId === selection.skillId)?.name ??
            interfaceCopy('已选择技能'),
          selected: true,
          userInvocable: false,
          warning: skillSourceUnavailable(selection)
            ? interfaceCopy('技能目录读取失败')
            : skillsCatalog.data
              ? interfaceCopy('该技能已不可用，请移除')
              : undefined
        }))
    ]
  };

  function validate(submittedAgentId?: string) {
    if (blockedSkill || skillCompositionChanged) return false;
    if (selectedSkillSourceUnavailable) {
      setNotice(interfaceCopy('部分技能加载失败'));
      return false;
    }
    if (submittedAgentId && selectedSkills.length) {
      setNotice(interfaceCopy('智能体发布自带技能，不能追加技能选择。'));
      return false;
    }
    if (pendingSkillSelections.current.size) {
      setNotice(interfaceCopy('正在读取技能安装，请稍后发送。'));
      return false;
    }
    if (
      selectedSkills.some((skill) =>
        skill.storeInstallationId
          ? !appStoreSessionSelectionSchema.safeParse({ skills: [skill] }).success
          : !skillsCatalog.data?.some(
              (row) =>
                !row.storeInstallationId &&
                row.id === skill.skillId &&
                (row.latestRevisionId === skill.revisionId ||
                  row.availableRevisionIds?.includes(skill.revisionId))
            )
      )
    ) {
      setNotice(interfaceCopy('所选技能缺少有效安装，请从技能目录重新选择，或移除后发送。'));
      return false;
    }

    return true;
  }
  const notices = blockedSkill ? (
    <StatusNotice as="p" tone="error" className="sess-notice" role="alert">
      {interfaceCopy('「{{name}}」不能单独使用，请移除后发送。', { name: blockedSkill.name })}
    </StatusNotice>
  ) : skillCompositionChanged || skillDrift || skillVersionUpdated ? (
    <>
      {' '}
      {skillCompositionChanged ? (
        <StatusNotice as="p" tone="error" className="sess-notice" role="alert">
          {interfaceCopy('已安装的技能组合发生变化，请更新选择。')}
          {skillChoices
            .filter((skill) =>
              selectedSkills.some(
                (pin) =>
                  (pin.storeInstallationId ?? pin.skillId) ===
                    (skill.storeInstallationId ?? skill.id) && !pin.storeInstallationRevisionId
              )
            )
            .map((skill) => (
              <ControlButton
                key={skill.storeInstallationId ?? skill.id}
                type="text"
                disabled={skillSelecting}
                onClick={() => void toggleSkill(skill.storeInstallationId ?? skill.id, true)}
              >
                {interfaceCopy('更新选择')} · {skill.name}
              </ControlButton>
            ))}
        </StatusNotice>
      ) : null}
      {skillDrift && selectedSkills.length ? (
        <StatusNotice as="p" tone="warning" className="sess-notice" role="alert">
          {interfaceCopy('所选技能暂不可用，请检查安装状态或移除后发送')}
        </StatusNotice>
      ) : null}
      {!skillDrift && skillVersionUpdated ? (
        <StatusNotice as="p" tone="info" className="sess-notice" data-tone="info">
          {interfaceCopy(
            selectedSkills.some((pin) => pin.storeInstallationRevisionId)
              ? '技能已更新，固定选择保留所选版本。'
              : '技能已更新，新任务使用当前安装版本。'
          )}
        </StatusNotice>
      ) : null}
    </>
  ) : null;
  const dialog =
    localRequest && 'uninstall' in localRequest ? (
      !locked &&
      !agentId && (
        <SessionSkillUninstall
          key={reviewScope}
          scope={reviewScope}
          request={localRequest.uninstall}
          onClose={closeSkillReview}
          onUnmatched={markUnmatched}
          onUninstalled={(skillId, name) => {
            if (activeScope.current !== operationScope) return;
            setSelectedSkills((prior) =>
              prior.filter((pin) => pin.storeInstallationId || pin.skillId !== skillId)
            );
            if (lastInstall?.skillId === skillId) setLastInstall(undefined);
            localRequest.completed();
            closeSkillReview();
            setNotice(interfaceCopy('已卸载「{{name}}」。', { name }));
          }}
        />
      )
    ) : skillInstallStart ? (
      <SessionSkillInstall
        key={JSON.stringify([operationScope, tenantId, skillInstallStart])}
        scope={reviewScope}
        start={skillInstallStart}
        disabledReason={
          locked
            ? interfaceCopy('当前会话不可操作')
            : agentId
              ? interfaceCopy('智能体发布自带技能，不能追加技能选择。')
              : undefined
        }
        onClose={closeSkillReview}
        onInstalled={async (skillId, revisionId) => {
          const result = await skillsCatalog.refetch();
          if (activeScope.current !== operationScope) return;
          if (
            result.error ||
            !result.data?.skills.some(
              (s) =>
                s.userInvocable && s.id === skillId && s.availableRevisionIds?.includes(revisionId)
            )
          )
            throw new Error(interfaceCopy('技能已安装，暂时无法载入该版本，请重试。'));
          const prior = skillsSelectionRef.current.values.filter((s) => s.skillId !== skillId);
          if (prior.length >= 8)
            throw new Error(interfaceCopy('最多选择 8 项技能，请先移除部分技能后重试。'));
          setSelectedSkills([...prior, { skillId, revisionId }]);
          localRequest?.completed();
          setLastInstall({ scope: reviewScope, skillId, revisionId, pending: true });
          setNotice(interfaceCopy('技能已加入当前会话，发送下一条消息即可使用。'));
        }}
      />
    ) : null;
  return {
    skills: selectedSkills,
    reviewSkillChange(text: string, completed: () => void) {
      if (!signedIn || remoteSession || locked || agentId) return false;
      const requestText = skillGroup.items
        .filter((item) => item.selected)
        .map((item) => composerSkillToken(item.name))
        .sort((a, b) => b.length - a.length)
        .reduce(removeComposerToken, text)
        .trim();
      const url = skillInstallLink(requestText);
      if (url) {
        setRequest({ scope: reviewScope, url, completed });
        return true;
      }
      // The words may be meant for the agent when no installed skill carries that name.
      const unmatched = unmatchedUninstall.current === requestText;
      unmatchedUninstall.current = undefined;
      if (unmatched) return false;
      const uninstall = skillUninstallRequest(
        requestText,
        lastInstall?.scope === reviewScope ? lastInstall : undefined
      );
      if (!uninstall) return false;
      setRequest({ scope: reviewScope, uninstall, text: requestText, completed });
      return true;
    },
    prepareLaunch,
    reset: () => {
      setSelectedSkills([]);
      setLastInstall(undefined);
      setRequest(undefined);
    },
    groups: [skillGroup],
    attachmentPrompt: selectedSkills.length ? '请根据所选技能处理这些材料。' : undefined,
    validate,
    notices,
    dialog,
    blocked: !!blockedSkill || skillCompositionChanged,
    requiresNextTurn:
      lastInstall?.scope === reviewScope &&
      lastInstall.pending &&
      selectedSkills.some(
        (pin) => pin.skillId === lastInstall.skillId && pin.revisionId === lastInstall.revisionId
      ),
    accepted: () => {
      if (lastInstall?.pending) setLastInstall({ ...lastInstall, pending: false });
    }
  };
}
