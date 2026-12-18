import { pluginDialogSlots } from '@keeco/components/advanced/market/PluginWorkspaceDialog';
import { useId, useState } from 'react';
import { TriangleAlert } from 'lucide-react';
import { useMutation } from '@tanstack/react-query';
import type { StarmapAgentDirectory, StarmapAgentGroup } from '@keeco/contracts';
import {
  Button,
  Switch,
  ConfirmActionButton,
  Input,
  Modal,
  StatusNotice,
  UnifiedSearchInput
} from '@keeco/components/basic';
import { useManagementDraft } from '@keeco/shared/auth/managementDrafts';
import { apiRequest } from '@keeco/shared/api/client';
import { ApiError, apiProblemCode } from '@keeco/shared/api/errors';
import { useMobileForm } from '@keeco/shared/hooks/useMobileForm';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';
import { starmapGroupsPath } from './useStarmapAgentGroups';
import './StarmapGroupEditor.css';

const membersPerPage = 50;

export function StarmapGroupEditor({
  group,
  candidates,
  onSaved,
  onRemoved,
  refresh,
  onClose
}: {
  group?: StarmapAgentGroup;
  candidates: StarmapAgentDirectory['candidates'];
  onSaved(group: StarmapAgentGroup): void;
  onRemoved(groupId: string): void;
  refresh(): Promise<StarmapAgentDirectory | undefined>;
  onClose(): void;
}) {
  const nameId = useId();
  const mobile = useMobileForm();
  const [original, setOriginal] = useState(group);
  const [name, setName] = useState(group?.name ?? '');
  const [members, setMembers] = useState(() => new Set(group?.members.map((member) => member.id)));
  const [query, setQuery] = useState('');
  const [selectedOnly, setSelectedOnly] = useState(false);
  const [limit, setLimit] = useState(membersPerPage);
  const [conflictOpen, setConflictOpen] = useState(false);
  const [deleteError, setDeleteError] = useState<Error | null>(null);
  const availableIds = new Set(candidates.map((member) => member.id));
  const selected = candidates.filter((member) => members.has(member.id));
  const term = query.trim().toLocaleLowerCase();
  const matching = (selectedOnly ? selected : candidates).filter(
    (member) => !term || member.name.toLocaleLowerCase().includes(term)
  );
  const save = useMutation({
    mutationFn: () =>
      apiRequest<{ group: StarmapAgentGroup }>(
        original ? starmapGroupsPath + '/' + encodeURIComponent(original.id) : starmapGroupsPath,
        {
          method: original ? 'PATCH' : 'POST',
          body: {
            name: name.trim(),
            memberIds: [...members].filter((id) => availableIds.has(id)),
            ...(original && {
              version: original.version,
              previousMemberIds: original.members.map((member) => member.id)
            })
          }
        }
      ),
    onSuccess: ({ group: saved }) => onSaved(saved),
    onError: (error) => {
      if (error instanceof ApiError && apiProblemCode(error) === 'starmap_group_changed')
        setConflictOpen(true);
      if (error instanceof ApiError && apiProblemCode(error) === 'starmap_member_unavailable')
        void refresh().catch(() => {});
    }
  });
  const merge = useMutation({
    mutationFn: async () => {
      const directory = await refresh();
      if (!directory?.canManage) throw new Error(copy('errors.starmap_management_denied'));
      const latest = directory.groups.find((entry) => entry.id === original?.id);
      if (!latest) throw new Error(copy('errors.starmap_group_not_found'));
      return { directory, latest };
    },
    onSuccess: ({ directory, latest }) => {
      if (!original) return;
      const before = new Set(original.members.map((member) => member.id));
      const available = new Set(directory.candidates.map((member) => member.id));
      const next = new Set(latest.members.map((member) => member.id));
      for (const id of before) if (!members.has(id)) next.delete(id);
      for (const id of members) if (!before.has(id) && available.has(id)) next.add(id);
      if (name.trim() === original.name) setName(latest.name);
      setOriginal(latest);
      setMembers(next);
      save.reset();
      setDeleteError(null);
    }
  });
  const error = save.error ?? deleteError;
  const code = error instanceof ApiError ? apiProblemCode(error) : undefined;
  const conflict = code === 'starmap_group_changed';
  const busy = save.isPending || merge.isPending;
  const changed =
    name !== (original?.name ?? '') ||
    members.size !== (original?.members.length ?? 0) ||
    original?.members.some((member) => !members.has(member.id));
  useManagementDraft(Boolean(changed || busy), busy);
  return (
    <Modal
      classNames={pluginDialogSlots}
      open
      overlaySize="prompt"
      mobileFullscreen
      title={copy(group ? '编辑智能体群' : '新建智能体群')}
      okText={copy('保存')}
      cancelText={copy('取消')}
      confirmLoading={save.isPending}
      okButtonProps={{ disabled: !name.trim() || conflict || busy }}
      onOk={() => {
        if (name.trim() && !conflict && !busy) save.mutate();
      }}
      onCancel={() => {
        if (!busy) onClose();
      }}
    >
      <div className="starmap-group-editor">
        <div className="starmap-editor-name">
          <label htmlFor={nameId}>{copy('群名称')}</label>
          {name.length >= 130 && <span className="starmap-editor-count">{name.length} / 160</span>}
          <Input
            id={nameId}
            className="starmap-editor-name-input"
            disabled={busy}
            autoFocus={!mobile}
            maxLength={160}
            value={name}
            onChange={(event) => setName(event.target.value)}
          />
        </div>
        <fieldset disabled={busy}>
          <legend>{copy('群成员')}</legend>
          <div className="starmap-editor-toolbar">
            <span className="starmap-editor-count" aria-live="polite">
              {copy('已选 {{v0}} 位', { v0: selected.length })}
            </span>
            {(candidates.length > 0 || selectedOnly) && (
              <Button
                type="text"
                size={mobile ? 'middle' : 'small'}
                aria-pressed={selectedOnly}
                onClick={() => {
                  setSelectedOnly(!selectedOnly);
                  setLimit(membersPerPage);
                }}
              >
                {copy('仅看已选')}
              </Button>
            )}
          </div>
          {((!group && candidates.length > 0) || candidates.length > 6 || query) && (
            <div className="starmap-editor-name">
              {!mobile && <span>{copy('搜索智能体')}</span>}
              <UnifiedSearchInput
                presentation={mobile ? 'mobile' : 'default'}
                placeholder={copy('搜索智能体')}
                value={query}
                onChange={(value) => {
                  setQuery(value);
                  setLimit(membersPerPage);
                }}
                disabled={busy}
              />
            </div>
          )}
          {matching.length ? (
            <div className="starmap-editor-members">
              {matching.slice(0, limit).map((candidate) => (
                <label key={candidate.id} className="starmap-editor-member">
                  <span>{candidate.name}</span>
                  <Switch
                    aria-label={candidate.name}
                    checked={members.has(candidate.id)}
                    disabled={busy}
                    onChange={(checked) => {
                      setMembers((current) => {
                        const next = new Set(current);
                        if (checked) next.add(candidate.id);
                        else next.delete(candidate.id);
                        return next;
                      });
                    }}
                  />
                </label>
              ))}
              {matching.length > limit && (
                <Button
                  type="text"
                  disabled={busy}
                  onClick={() => setLimit(limit + membersPerPage)}
                >
                  {copy('加载更多结果')}
                </Button>
              )}
            </div>
          ) : (
            <p className="starmap-editor-empty" role="status">
              {copy(
                !candidates.length
                  ? '当前没有可选的智能体。'
                  : selectedOnly && !selected.length
                    ? '尚未选择成员。'
                    : '没有匹配的智能体'
              )}
            </p>
          )}
        </fieldset>
        {conflict && conflictOpen ? (
          <Modal
            classNames={pluginDialogSlots}
            open
            title={
              <>
                <span className="starmap-group-alert">
                  <TriangleAlert size={19} aria-hidden />
                </span>
                {copy('群成员已更新')}
              </>
            }
            footer={
              <Button type="primary" loading={merge.isPending} onClick={() => merge.mutate()}>
                {copy('合并最新更改')}
              </Button>
            }
            onCancel={() => {
              if (!merge.isPending) setConflictOpen(false);
            }}
          >
            {copy('此群已更新，请合并最新更改并核对后保存。')}
            {merge.isError && (
              <StatusNotice tone="warning" role="alert">
                {merge.error.message}
              </StatusNotice>
            )}
          </Modal>
        ) : error ? (
          <StatusNotice
            tone="warning"
            role="alert"
            actions={
              conflict && (
                <Button loading={merge.isPending} onClick={() => merge.mutate()}>
                  {copy('合并最新更改')}
                </Button>
              )
            }
          >
            {conflict
              ? copy('此群已更新，请合并最新更改并核对后保存。')
              : code === 'starmap_member_unavailable'
                ? copy('部分成员已不可用，请核对后保存。')
                : error.message}
            {merge.isError && <span>{merge.error.message}</span>}
          </StatusNotice>
        ) : (
          merge.isSuccess && (
            <StatusNotice role="status" tone="info">
              {copy('已合并最新更改，请核对后保存。')}
              {original &&
                group &&
                group.name !== original.name &&
                name.trim() !== original.name && (
                  <div>{copy('最新保存的群名：{{v0}}', { v0: original.name })}</div>
                )}
            </StatusNotice>
          )
        )}
        {original && (
          <RemoveStarmapGroup
            original={original}
            disabled={busy || conflict}
            onRemoved={onRemoved}
            onError={setDeleteError}
          />
        )}
      </div>
    </Modal>
  );
}

export function RemoveStarmapGroup({
  original,
  disabled = false,
  onRemoved,
  onError
}: {
  original: StarmapAgentGroup;
  disabled?: boolean;
  onRemoved(id: string): void;
  onError?(reason: Error): void;
}) {
  return (
    <ConfirmActionButton
      className="starmap-editor-remove"
      inline
      disabled={disabled}
      confirmTitle={
        <>
          <span className="starmap-group-alert">
            <TriangleAlert size={19} aria-hidden />
          </span>
          {copy('删除智能体群')}
        </>
      }
      confirmLabel={copy('删除')}
      confirmContent={
        <>
          {copy('删除群及其成员关系，智能体本身仍然保留。')}
          <div className="starmap-editor-name starmap-delete-name">
            <span>{copy('群名称')}</span>
            <strong>{original.name}</strong>
          </div>
        </>
      }
      describeError={(reason) =>
        reason instanceof Error ? reason.message : copy('操作未完成，请重试。')
      }
      onConfirm={async () => {
        try {
          await apiRequest(starmapGroupsPath + '/' + encodeURIComponent(original.id) + '/remove', {
            method: 'POST',
            body: { version: original.version }
          });
          onRemoved(original.id);
        } catch (reason) {
          if (reason instanceof Error) onError?.(reason);
          throw reason;
        }
      }}
    >
      {copy('删除智能体群')}
    </ConfirmActionButton>
  );
}
