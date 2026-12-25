import { BriefGlyph as Glyph } from './BriefGlyph';
import expand from './video/expand.svg';
import type { SubscriptionPlan } from '@keeco/contracts';
import { Button, CatalogSelect, MultilineInput, TextInput } from '@keeco/components/basic';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';
import './PersonalPlanFields.css';

export type SchedulePreference = { weekdays: boolean; time: string };
type Draft = Pick<SubscriptionPlan, 'name' | 'sources' | 'focus' | 'days' | 'orientation'>;

export function PersonalPlanFields({
  draft,
  change,
  id,
  chooseSources,
  editing,
  available,
  orientationOptions,
  schedule,
  setSchedule,
  choosing,
  setChoosing
}: {
  draft: Draft;
  change(value: Draft): void;
  id: string;
  chooseSources(): void;
  editing: boolean;
  available: string[];
  orientationOptions: { value: Draft['orientation']; label: string }[];
  schedule: SchedulePreference | undefined;
  setSchedule(value?: SchedulePreference): void;
  choosing: boolean;
  setChoosing(value: boolean): void;
}) {
  const suffix = <img src={expand} alt="" />;
  return (
    <div className="personal-plan">
      <p>{copy('写下想关注的主题和要求，选择公开来源和回溯天数。')}</p>
      <div>
        <label htmlFor={id + '-name'}>{copy('方案名称')}</label>
        <TextInput
          presentation="catalog"
          id={id + '-name'}
          required
          maxLength={80}
          value={draft.name}
          placeholder={copy('例如，开发者晨读')}
          onChange={(e) => change({ ...draft, name: e.target.value })}
        />
      </div>
      <div>
        <label htmlFor={id + '-focus'}>{copy('关注点')}</label>
        <MultilineInput
          presentation="catalog"
          id={id + '-focus'}
          maxLength={1200}
          rows={3}
          value={draft.focus}
          placeholder={copy('例如，关注浏览器里的 AI 工具，整理可直接试用的功能并附上原文链接。')}
          onChange={(e) => change({ ...draft, focus: e.target.value })}
        />
      </div>
      <div className="personal-plan-sources">
        <div className="personal-plan-heading">
          <strong>{copy('公开来源')}</strong>
          <span>{draft.sources.length} / 12</span>
          <Button
            type="link"
            presentation="inline-link"
            aria-haspopup="dialog"
            onClick={chooseSources}
          >
            {copy('管理来源')}
            <Glyph name="more" />
          </Button>
        </div>
        <div>
          {draft.sources.length ? (
            <div className="personal-plan-chips">
              {draft.sources.map((source) => (
                <span key={source}>
                  {source}
                  {!available.includes(source) && ' · ' + copy('不可用')}
                </span>
              ))}
            </div>
          ) : (
            <Button
              type="text"
              presentation="catalog-choice"
              className="personal-plan-choose"
              onClick={chooseSources}
            >
              {copy('选择来源')}
            </Button>
          )}
        </div>
      </div>
      <div className="personal-plan-options">
        <div>
          <label htmlFor={id + '-days'}>{copy('最近天数')}</label>
          <CatalogSelect
            className="plan-control"
            suffixIcon={suffix}
            id={id + '-days'}
            value={draft.days}
            showSearch={{ optionFilterProp: 'label' }}
            options={Array.from({ length: 90 }, (_, index) => ({
              value: index + 1,
              label: copy('{{v0}} 天', { v0: index + 1 })
            }))}
            onChange={(days) => change({ ...draft, days })}
          />
        </div>
        <div>
          <label htmlFor={id + '-orientation'}>{copy('输出形式')}</label>
          <CatalogSelect
            className="plan-control"
            suffixIcon={suffix}
            id={id + '-orientation'}
            value={draft.orientation}
            options={[{ label: copy('视频画幅'), options: orientationOptions }]}
            labelRender={({ value, label }) =>
              value === 'follow' ? (
                copy('图文简报')
              ) : (
                <>
                  {copy('图文简报')} · {label}
                </>
              )
            }
            onChange={(orientation) => change({ ...draft, orientation })}
          />
        </div>
      </div>
      {!editing && (
        <div>
          <label htmlFor={id + '-time'}>{copy('生成时间')}</label>
          <div className="personal-plan-time">
            <CatalogSelect
              className="plan-control"
              id={id + '-time'}
              prefix={<Glyph name="clock" />}
              suffixIcon={suffix}
              value={!schedule ? 'manual' : schedule.weekdays ? 'weekdays' : 'daily'}
              options={[
                { value: 'manual', label: copy('手动生成') },
                { value: 'weekdays', label: copy('每周一至周五') },
                { value: 'daily', label: copy('每天') }
              ]}
              onChange={(value) =>
                setSchedule(
                  value === 'manual'
                    ? undefined
                    : { weekdays: value === 'weekdays', time: schedule?.time ?? '08:30' }
                )
              }
            />
            {schedule && (
              <TextInput
                presentation="catalog"
                type="time"
                required
                aria-label={copy('生成时间')}
                value={schedule.time}
                onChange={(e) => setSchedule({ ...schedule, time: e.target.value })}
              />
            )}
          </div>
          {schedule && (
            <small>
              {copy('保存后设置定时任务')} · {Intl.DateTimeFormat().resolvedOptions().timeZone}
            </small>
          )}
        </div>
      )}
    </div>
  );
}
