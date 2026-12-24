import { useState, type ComponentProps } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { BookMarked, Pencil, Plus, Trash2 } from 'lucide-react';
import type { CatalogWorkspace } from '@keeco/shared/pluginUI/catalogWorkspaces';
import type { PersonalMemoryEntry } from '@keeco/contracts';
import {
  CapabilityList,
  CapabilityListItem
} from '@keeco/components/advanced/market/CapabilityList';
import { Button, IconButton } from '@keeco/components/basic';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { usePersonalEntries } from '@keeco/shared/pluginUI/workspacePersonalEntries';
import { memoryMethods } from '@keeco/shared/pluginUI/memoryMethods';
import { useAuth } from '@keeco/shared/auth';
import { authSubjectId } from '@keeco/shared/auth/subject';
import { interfaceCopy as copy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { PersonalMethodDialog } from './MethodDialogs';
import { details } from './catalog-workspace';
import { WritingSkills } from './WritingSkills';
import './WorkMethods.css';

type Dialog = { entry?: PersonalMemoryEntry; remove?: boolean };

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
  const writable = authenticated && !!entries?.isSuccess && !!memoryMethods;
  const methods = (writable ? entries.data : []).flatMap((entry) => {
    const method = entry.kind === 'workflow' && memoryMethods?.parseWorkMethod(entry.text);
    return method ? [{ ...method, entry }] : [];
  });
  const [dialog, setDialog] = useState<Dialog>();
  const close = () => setDialog(undefined);
  const refresh = async () => entries?.refetch();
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
            onClick={() => setDialog({})}
          >
            {copy('新建个人方法')}
          </Button>
        }
      />
      <WritingSkills language={language} skills={skills} />
      {(!memoryMethods || !entries || entries.isError) && (
        <StatusNotice
          tone="warning"
          actions={<Button onClick={() => void refresh()}>{copy('重试')}</Button>}
        >
          {copy('无法读取个人方法，仍可查看写作技能。')}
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
              onOpen={() => setDialog({ entry })}
              actions={
                <>
                  <IconButton
                    label={copy('编辑{{v0}}', { v0: name })}
                    icon={<Pencil size={16} />}
                    onClick={() => setDialog({ entry })}
                  />
                  <IconButton
                    label={copy('移除工作方法「{{v0}}」', { v0: name })}
                    icon={<Trash2 size={16} />}
                    onClick={() => setDialog({ entry, remove: true })}
                  />
                </>
              }
            />
          ))}
        </CapabilityList>
      )}
      {dialog && writable && <PersonalMethodDialog {...dialog} refresh={refresh} close={close} />}
    </section>
  );
}
