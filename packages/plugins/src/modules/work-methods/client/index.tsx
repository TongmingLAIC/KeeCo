import { useState, type ComponentProps } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import {
  BookMarked,
  ChartNoAxesCombined,
  ClipboardCheck,
  CodeXml,
  FileSpreadsheet,
  Files,
  FileText,
  ListChecks,
  MessageSquareText,
  Pencil,
  Plus,
  Presentation,
  Search,
  Trash2
} from 'lucide-react';
import type { CatalogWorkspace } from '@keeco/plugins/catalog/client';
import type { PersonalMemoryEntry } from '@keeco/contracts';
import {
  CapabilityList,
  CapabilityListItem
} from '@keeco/components/advanced/market/CapabilityList';
import { Button, IconButton, TextInput } from '@keeco/components/basic';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { usePersonalEntries } from '@keeco/plugins/memory/client';
import { parseWorkMethod } from '@keeco/plugins/memory/public';
import {
  catalogMethods,
  matchWorkMethods,
  parseMethodPreference,
  type CatalogMethod,
  type MatchReason,
  type WorkMethod
} from '@keeco/plugins/work-methods/public';
import { useAuth } from '@keeco/shared/auth';
import { authSubjectId } from '@keeco/shared/auth/subject';
import { interfaceCopy as copy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { CatalogMethodDialog, PersonalMethodDialog, type Feedback } from './MethodDialogs';
import { details } from './catalog-workspace';
import { WritingSkills } from './WritingSkills';
import './WorkMethods.css';

type Dialog =
  | { kind: 'personal'; entry?: PersonalMemoryEntry; template?: WorkMethod; remove?: boolean }
  | { kind: 'catalog'; method: CatalogMethod };

const icons: Record<string, typeof BookMarked> = {
  finance: ChartNoAxesCombined,
  project: ClipboardCheck,
  coding: CodeXml,
  'office-review': Files,
  research: MessageSquareText,
  operations: ListChecks,
  docx: FileText,
  xlsx: FileSpreadsheet,
  pptx: Presentation
};

const reasonLabels: Record<MatchReason, string> = {
  named: '明确点名',
  scene: '场景匹配',
  semantic: '语义相关',
  office: '文档匹配',
  continued: '沿用上轮'
};

export default function WorkMethods({
  Header,
  skills
}: ComponentProps<CatalogWorkspace['Page']> & { skills: readonly string[] }) {
  const navigate = useNavigate();
  const language = useInterfaceLanguage();
  const { user, status } = useAuth();
  const owner = authSubjectId(user);
  const authenticated = status === 'authenticated' && !!owner;
  const entries = usePersonalEntries([user?.tenantId, owner], authenticated);
  const writable = authenticated && entries.isSuccess;
  const personal = writable ? entries.data : [];
  const methods = personal.flatMap((entry) => {
    const method = entry.kind === 'workflow' && parseWorkMethod(entry.text);
    return method ? [{ ...method, entry }] : [];
  });
  const preferences = personal.flatMap((entry) => {
    const preference = entry.kind === 'preference' && parseMethodPreference(entry.text);
    return preference ? [{ ...preference, entry }] : [];
  });
  const catalog = catalogMethods(language);
  const [task, setTask] = useState('');
  const matches = task.trim()
    ? matchWorkMethods([...methods, ...catalog], task, { preferences })
    : [];
  const [dialog, setDialog] = useState<Dialog>();
  const close = () => setDialog(undefined);
  const refresh = () => entries.refetch();
  const feedbackFor = (method: CatalogMethod): Feedback[] =>
    preferences.filter((p) => p.id === method.id && p.version === method.version);
  function card(method: CatalogMethod) {
    const saved = feedbackFor(method);
    const preference = saved.length === 1 && saved[0]?.preference;
    const Icon = icons[method.format ?? method.domain] ?? BookMarked;
    return (
      <CapabilityListItem
        key={method.id}
        name={method.name}
        icon={<Icon size={20} />}
        status={
          preference && (
            <span className="work-method-badge">
              {copy(preference === 'prefer' ? '优先使用' : '避免使用')}
            </span>
          )
        }
        meta={method.scenes.join(' · ')}
        description={method.summary ?? method.steps}
        onOpen={() => setDialog({ kind: 'catalog', method })}
      />
    );
  }
  return (
    <section className="work-method-library" aria-label={copy('工作方法库')}>
      <Header
        title={copy('工作方法库')}
        back={{ label: copy('返回插件详情'), onBack: () => navigate(details) }}
        actions={<Link to="/market/methods?section=team">{copy('企业与团队方法')}</Link>}
        primaryAction={
          <Button
            type="primary"
            icon={<Plus size={16} aria-hidden />}
            disabled={!writable}
            onClick={() => setDialog({ kind: 'personal' })}
          >
            {copy('新建个人方法')}
          </Button>
        }
      />
      <WritingSkills language={language} skills={skills} />
      <div className="work-method-preview">
        <h2>{copy('组合工作方法')}</h2>
        <p className="work-method-meta">
          {copy('在会话中选择「组合工作方法」后，才会按任务匹配下方方法。预览不会启用技能。')}
        </p>
        <TextInput
          allowClear
          prefix={<Search size={16} aria-hidden />}
          aria-label={copy('预览方法匹配')}
          placeholder={copy('输入任务，预览匹配方法')}
          value={task}
          onChange={(event) => setTask(event.target.value)}
        />
        <div role="status">
          {task.trim() &&
            (matches.length
              ? matches.map(({ method, reason }) => (
                  <span
                    className="work-method-badge"
                    key={'entry' in method ? method.entry.id : method.id}
                  >
                    {method.name}
                    <span className="work-method-meta"> · {copy(reasonLabels[reason])}</span>
                  </span>
                ))
              : copy('没有匹配的方法'))}
        </div>
      </div>
      {entries.isError && (
        <StatusNotice
          tone="warning"
          actions={<Button onClick={() => void refresh()}>{copy('重试')}</Button>}
        >
          {copy('无法读取个人方法和偏好，仍可浏览方法库。')}
        </StatusNotice>
      )}
      {!!methods.length && (
        <CapabilityList title={copy('我的方法')}>
          {methods.map(({ entry, name, scenes, professional, steps }) => (
            <CapabilityListItem
              key={entry.id}
              name={name}
              icon={<BookMarked size={20} />}
              status={professional && <span className="work-method-badge">{copy('专业方法')}</span>}
              meta={scenes.join(' · ')}
              description={steps}
              onOpen={() => setDialog({ kind: 'personal', entry })}
              actions={
                <>
                  <IconButton
                    label={copy('编辑{{v0}}', { v0: name })}
                    icon={<Pencil size={16} />}
                    onClick={() => setDialog({ kind: 'personal', entry })}
                  />
                  <IconButton
                    label={copy('移除工作方法「{{v0}}」', { v0: name })}
                    icon={<Trash2 size={16} />}
                    onClick={() => setDialog({ kind: 'personal', entry, remove: true })}
                  />
                </>
              }
            />
          ))}
        </CapabilityList>
      )}
      <CapabilityList title={copy('专业方法')}>
        {catalog.filter(({ domain }) => domain !== 'office').map(card)}
      </CapabilityList>
      <CapabilityList title={copy('Office 文档方法')}>
        {catalog.filter(({ domain }) => domain === 'office').map(card)}
      </CapabilityList>
      {dialog?.kind === 'catalog' && (
        <CatalogMethodDialog
          key={writable ? 'personal' : 'readonly'}
          method={dialog.method}
          feedback={feedbackFor(dialog.method)}
          writable={writable}
          close={close}
          refresh={refresh}
          customize={() => setDialog({ kind: 'personal', template: dialog.method })}
        />
      )}
      {dialog?.kind === 'personal' && writable && (
        <PersonalMethodDialog {...dialog} refresh={refresh} close={close} />
      )}
    </section>
  );
}
