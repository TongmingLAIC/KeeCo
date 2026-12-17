import { ChevronRight, ShieldCheck } from 'lucide-react';
import { useId, useState } from 'react';
import type { ToolApprovalMode } from '@keeco/contracts';
import { AgentFullAccessNotice } from '@keeco/components/advanced/AgentFullAccessConfirmation';
import {
  Button,
  ChoiceCard,
  Flex,
  FormActions,
  ListItemButton,
  Modal,
  PrimaryActionButton,
  Radio,
  Select,
  StatusNotice
} from '@keeco/components/basic';
import { interfaceCopy as copy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { useUserTaskDefaults } from '@keeco/shared/userTaskDefaults';
import { agentPermissionOptions, permissionLevelsBoundary } from './options';
import './PermissionLevels.css';

export function PermissionLevels({
  canChange,
  compact = false
}: {
  canChange: boolean;
  compact?: boolean;
}) {
  useInterfaceLanguage();
  const [defaults, updateDefaults] = useUserTaskDefaults();
  const [selection, setSelection] = useState<ToolApprovalMode | null>(null);
  const [acknowledged, setAcknowledged] = useState(false);
  const [saveFailed, setSaveFailed] = useState(false);
  const optionsId = useId();
  const changed = selection !== null && selection !== defaults.permission;
  const needsAcknowledgement = changed && selection === 'full_access';

  function select(value: ToolApprovalMode) {
    setSelection(value);
    setAcknowledged(false);
    setSaveFailed(false);
  }

  function close() {
    setSelection(null);
  }

  function save() {
    if (selection === null || !changed || (needsAcknowledgement && !acknowledged)) return;
    if (updateDefaults({ permission: selection }, { requireStorage: true })) close();
    else setSaveFailed(true);
  }

  return (
    <>
      {compact ? (
        <ListItemButton
          className="permission-activity-row"
          variant="cell"
          disabled={!canChange}
          aria-haspopup="dialog"
          onClick={() => select(defaults.permission)}
        >
          <span className="permission-activity-link">
            <ShieldCheck size={17} aria-hidden />
            <span>{copy('更改默认级别')}</span>
            <small>
              {copy(
                agentPermissionOptions.find((option) => option.value === defaults.permission)
                  ?.label ?? ''
              )}
            </small>
            <ChevronRight size={16} aria-hidden />
          </span>
        </ListItemButton>
      ) : (
        <>
          <header className="permission-levels-header">
            <h2>{copy('执行权限级别')}</h2>
            {canChange && (
              <PrimaryActionButton
                aria-haspopup="dialog"
                onClick={() => select(defaults.permission)}
              >
                {copy('更改默认级别')}
              </PrimaryActionButton>
            )}
          </header>
          <ul className="permission-levels-list" role="list">
            {agentPermissionOptions.map((option) => {
              const isDefault = option.value === defaults.permission;
              return (
                <li
                  key={option.value}
                  className="permission-level-card"
                  data-default={isDefault || undefined}
                >
                  <strong>{copy(option.label)}</strong>
                  {isDefault && (
                    <span className="permission-level-default-badge">{copy('默认')}</span>
                  )}
                  <p>{copy(option.hint)}</p>
                </li>
              );
            })}
          </ul>
          <p className="permission-levels-boundary">{copy(permissionLevelsBoundary)}</p>
        </>
      )}
      {canChange && (
        <Modal
          open={selection !== null}
          destroyOnHidden
          title={copy(compact ? '默认执行权限' : '更改默认级别')}
          overlaySize={compact ? 'prompt' : 'standard'}
          mobileFullscreen
          onCancel={close}
          footer={
            <FormActions>
              <Button onClick={close}>{copy('取消')}</Button>
              <Button
                type="primary"
                danger={needsAcknowledgement}
                disabled={!changed || (needsAcknowledgement && !acknowledged)}
                onClick={save}
              >
                {copy('保存')}
              </Button>
            </FormActions>
          }
        >
          <Flex vertical gap="middle">
            {compact ? (
              <>
                <div className="permission-default-select">
                  <label htmlFor={optionsId}>{copy('执行权限级别')}</label>
                  <Select
                    id={optionsId}
                    aria-label={copy('执行权限级别')}
                    value={selection ?? defaults.permission}
                    onChange={select}
                    options={agentPermissionOptions.map((option) => ({
                      value: option.value,
                      label: copy(option.label)
                    }))}
                  />
                </div>
                <StatusNotice tone="info">
                  {copy('用于之后新建的任务。')}{' '}
                  {copy(
                    agentPermissionOptions.find(
                      (option) => option.value === (selection ?? defaults.permission)
                    )?.hint ?? ''
                  )}
                </StatusNotice>
              </>
            ) : (
              <>
                <div>{copy('用于之后新建的任务。')}</div>
                <Radio.Group
                  name={optionsId}
                  role="radiogroup"
                  aria-label={copy('默认执行权限')}
                  value={selection ?? defaults.permission}
                  onChange={(event) => select(event.target.value)}
                >
                  <Flex vertical gap="small">
                    {agentPermissionOptions.map((option) => {
                      const descriptionId = `${optionsId}-${option.value}`;
                      return (
                        <ChoiceCard
                          key={option.value}
                          value={option.value}
                          label={copy(option.label)}
                          aria-describedby={descriptionId}
                          description={<span id={descriptionId}>{copy(option.hint)}</span>}
                          badge={option.value === defaults.permission ? copy('默认') : undefined}
                        />
                      );
                    })}
                  </Flex>
                </Radio.Group>
              </>
            )}
            {needsAcknowledgement && (
              <AgentFullAccessNotice
                scope="defaults"
                acknowledged={acknowledged}
                onAcknowledgedChange={setAcknowledged}
              />
            )}
            {saveFailed && (
              <StatusNotice tone="error">
                {copy('默认级别保存失败，请检查本机存储后重试。')}
              </StatusNotice>
            )}
          </Flex>
        </Modal>
      )}
    </>
  );
}
