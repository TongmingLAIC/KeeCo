import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { assetLocalization } from '@keeco/contracts';
import { Button, IconButton, InlineTabs, Input, Typography } from '@keeco/components/basic';
import { Check, PencilLine, Settings2 } from 'lucide-react';
import { useRef, useState, type ReactNode } from 'react';
import type { WorkflowSpec } from '@keeco/plugins/agents/client/lifecycle';
import { WORKFLOW_PLACEHOLDER_DESCRIPTION } from '../model/workflowListPresentation';
import {
  presentWorkflowSchemaFields,
  presentWorkflowTriggers
} from '../model/workflowInterfacePresentation';

import './workflowSettingsPanel.css';

const { TextArea } = Input;

function SchemaFieldList({
  title,
  fields
}: {
  title: string;
  fields: ReturnType<typeof presentWorkflowSchemaFields>;
}) {
  return (
    <section className="workflow-settings-schema">
      <h3>
        {title}
        {Array.isArray(fields) && <span className="workflow-settings-count">{fields.length}</span>}
      </h3>
      {typeof fields === 'string' ? (
        <p className="workflow-settings-summary">{fields}</p>
      ) : (
        <dl className="workflow-settings-fields">
          {fields.map((field) => (
            <div key={field.name}>
              <dt>{field.name}</dt>
              <dd>
                <span>{field.type}</span>
                <span>{field.required ? interfaceCopy('必填') : interfaceCopy('可选')}</span>
              </dd>
            </div>
          ))}
        </dl>
      )}
    </section>
  );
}

export function WorkflowSettingsPanel({
  spec,
  name,
  nameDisabled,
  onNameChange,
  onNameCommit,
  onNameCancel,
  onDescriptionChange,
  onEditInterface,
  localization
}: {
  spec: WorkflowSpec;
  name: string;
  nameDisabled?: boolean;
  onNameChange: (value: string) => void;
  onNameCommit: (value: string) => void;
  onNameCancel: () => void;
  onDescriptionChange: (value: string, beginEdit: boolean) => void;
  onEditInterface: () => void;
  localization: ReactNode;
}) {
  useInterfaceLanguage();
  const [section, setSection] = useState<'io' | 'triggers'>('io');
  const [editingGoal, setEditingGoal] = useState(false);
  const nameCommitFromEnter = useRef(false);
  const beginGoalEdit = useRef(true);
  const storedGoal = assetLocalization(spec.metadata).description ?? '';
  const goal = storedGoal === WORKFLOW_PLACEHOLDER_DESCRIPTION ? '' : storedGoal;
  const inputs = presentWorkflowSchemaFields(spec, spec.interface.inputSchemaRef);
  const outputs = presentWorkflowSchemaFields(spec, spec.interface.outputSchemaRef);
  const triggers = presentWorkflowTriggers(spec);

  return (
    <aside className="workflow-console-settings" aria-label={interfaceCopy('工作流设置')}>
      <header className="workflow-settings-heading">
        <Settings2 size={18} aria-hidden />
        <h2>{interfaceCopy('工作流设置')}</h2>
      </header>
      <div className="workflow-settings-scroll">
        <div className="workflow-settings-properties">
          <label className="workflow-settings-property">
            <span>{interfaceCopy('名称')}</span>
            <Input
              value={name}
              maxLength={256}
              aria-label={interfaceCopy('画布工作流名称')}
              disabled={nameDisabled}
              onChange={(event) => onNameChange(event.target.value)}
              onKeyDown={(event) => {
                if (event.key !== 'Escape') return;
                nameCommitFromEnter.current = true;
                onNameCancel();
                event.currentTarget.blur();
              }}
              onPressEnter={(event) => {
                if (event.nativeEvent.isComposing || event.keyCode === 229) return;
                nameCommitFromEnter.current = true;
                onNameCommit(event.currentTarget.value);
                event.currentTarget.blur();
              }}
              onBlur={(event) => {
                if (nameCommitFromEnter.current) {
                  nameCommitFromEnter.current = false;
                  return;
                }
                onNameCommit(event.currentTarget.value);
              }}
            />
          </label>
          <section className="workflow-settings-goal">
            <div className="workflow-settings-goal-heading">
              <h3>{interfaceCopy('目标')}</h3>
              {(goal || editingGoal) && (
                <IconButton
                  size="small"
                  label={editingGoal ? interfaceCopy('完成') : interfaceCopy('编辑目标')}
                  icon={
                    editingGoal ? (
                      <Check size={15} aria-hidden />
                    ) : (
                      <PencilLine size={15} aria-hidden />
                    )
                  }
                  onClick={() => setEditingGoal(!editingGoal)}
                />
              )}
            </div>
            {editingGoal ? (
              <TextArea
                autoFocus
                value={goal}
                aria-label={interfaceCopy('工作流目标')}
                autoSize={{ minRows: 3, maxRows: 5 }}
                maxLength={4_000}
                onFocus={() => {
                  beginGoalEdit.current = true;
                }}
                onChange={(event) => {
                  onDescriptionChange(event.target.value, beginGoalEdit.current);
                  beginGoalEdit.current = false;
                }}
              />
            ) : goal ? (
              <Typography.Paragraph
                className="workflow-settings-goal-copy"
                ellipsis={{
                  rows: 4,
                  expandable: 'collapsible',
                  symbol: (expanded) => (expanded ? interfaceCopy('收起') : interfaceCopy('展开'))
                }}
              >
                {goal}
              </Typography.Paragraph>
            ) : (
              <Button
                type="text"
                inline
                icon={<PencilLine size={14} aria-hidden />}
                onClick={() => setEditingGoal(true)}
              >
                {interfaceCopy('填写工作流目标')}
              </Button>
            )}
          </section>
        </div>
        <InlineTabs
          className="workflow-settings-tabs"
          activeKey={section}
          onChange={(key) => setSection(key === 'triggers' ? 'triggers' : 'io')}
          tabBarExtraContent={
            section === 'io' && (
              <IconButton
                size="small"
                label={interfaceCopy('编辑输入输出')}
                icon={<PencilLine size={16} aria-hidden />}
                onClick={onEditInterface}
              />
            )
          }
          items={[
            {
              key: 'io',
              label: interfaceCopy('输入输出'),
              children: (
                <div className="workflow-settings-schema-groups">
                  <SchemaFieldList title={interfaceCopy('输入')} fields={inputs} />
                  <SchemaFieldList title={interfaceCopy('输出')} fields={outputs} />
                </div>
              )
            },
            {
              key: 'triggers',
              label: interfaceCopy('触发方式'),
              children: (
                <ul className="workflow-settings-triggers">
                  {triggers.map((line, index) => (
                    <li key={spec.triggerContract.triggers[index]?.id ?? 'empty'}>{line}</li>
                  ))}
                </ul>
              )
            }
          ]}
        />
        <footer className="workflow-settings-footer">
          {localization}
          <p>{interfaceCopy('保存草稿不会改变已发布版本。')}</p>
        </footer>
      </div>
    </aside>
  );
}
