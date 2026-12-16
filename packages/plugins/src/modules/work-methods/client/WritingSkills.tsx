import { useState } from 'react';
import { Link } from 'react-router-dom';
import { ArrowRight, ClipboardList, FileChartColumn, Mail } from 'lucide-react';
import {
  CapabilityList,
  CapabilityListItem
} from '@keeco/components/advanced/market/CapabilityList';
import { Button, CopyButton, Modal } from '@keeco/components/basic';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { writingSkills } from '@keeco/plugins/work-methods/public';
import { details } from './catalog-workspace';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';

type WritingSkill = ReturnType<typeof writingSkills>[number];
const icons: Record<string, typeof Mail> = {
  'decision-brief': FileChartColumn,
  'field-brief': ClipboardList,
  'customer-letter': Mail
};
function ProofreadingPrompt() {
  const [failed, setFailed] = useState(false);
  const text = copy(
    '请按原任务和材料做一次定稿校对。检查每个判断是否有充分证据，删去重复，补上影响读者行动的遗漏。只交付可直接使用的完整终稿。'
  );
  return (
    <>
      <div className="work-writing-actions">
        <strong>{copy('定稿校对（可选）')}</strong>
        <CopyButton
          value={text}
          onCopied={() => setFailed(false)}
          onCopyError={() => setFailed(true)}
        >
          {copy('复制校对文本')}
        </CopyButton>
      </div>
      <p>{text}</p>
      {failed && (
        <StatusNotice tone="warning" role="alert">
          {copy('复制失败，请选中上面的校对文本手动复制。')}
        </StatusNotice>
      )}
      <p className="work-method-meta">
        {copy('收到初稿后，可将这段话粘贴到原会话中发送。复制不会自动发送。')}
      </p>
    </>
  );
}

export function WritingSkills({
  language,
  skills
}: {
  language: string;
  skills: readonly string[];
}) {
  const [selected, select] = useState<WritingSkill>();
  const pluginLink = (
    <Link to={details} className="work-method-link">
      {copy('插件详情')}
      <ArrowRight size={15} aria-hidden />
    </Link>
  );
  return (
    <div className="work-writing-skills">
      <CapabilityList
        title={copy('写作技能')}
        controls={pluginLink}
        notice={
          <p className="work-method-meta">
            {copy(
              '安装后不会自动套用。在未绑定智能体的普通会话中，打开「技能」选择或移除写作技能。'
            )}
          </p>
        }
      >
        {writingSkills(language).map((skill) => {
          const Icon = icons[skill.key] ?? Mail;
          return (
            <CapabilityListItem
              key={skill.key}
              name={skill.name}
              icon={<Icon size={20} />}
              status={
                skills.includes(skill.key) && (
                  <span className="work-method-badge">{copy('会话可选')}</span>
                )
              }
              description={skill.description}
              meta={
                <span className="work-method-link">
                  {copy('查看样文')}
                  <ArrowRight size={14} aria-hidden />
                </span>
              }
              onOpen={() => select(skill)}
            />
          );
        })}
      </CapabilityList>
      {selected && (
        <Modal
          open
          title={selected.name}
          overlaySize="standard"
          mobileFullscreen
          onCancel={() => select(undefined)}
          footer={
            <div className="work-writing-actions">
              {pluginLink}
              <Button onClick={() => select(undefined)}>{copy('关闭')}</Button>
            </div>
          }
        >
          <div className="work-method-form">
            <strong>{copy('适用场景')}</strong>
            <p>{selected.description}</p>
            <strong>{copy('样文')}</strong>
            <blockquote className="work-method-steps">{selected.example}</blockquote>
            <ProofreadingPrompt />
            <p className="work-method-meta">
              {skills.includes(selected.key)
                ? copy('在普通会话的「技能」中选择「{{v0}}」，可随时移除。', { v0: selected.name })
                : copy('这项技能暂不可用，请在插件详情中检查启用状态。')}
            </p>
          </div>
        </Modal>
      )}
    </div>
  );
}
