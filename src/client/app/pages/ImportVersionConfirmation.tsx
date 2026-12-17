import { ConfirmActionButton } from '@keeco/components/basic/ConfirmActionButton';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';

export function ImportVersionConfirmation({
  name,
  skill = false,
  overwrite = false,
  busy,
  disabled,
  onConfirm
}: {
  name: string;
  skill?: boolean;
  overwrite?: boolean;
  busy: boolean;
  disabled: boolean;
  onConfirm(): Promise<void>;
}) {
  return (
    <ConfirmActionButton
      type="primary"
      loading={busy}
      disabled={busy || disabled}
      danger={overwrite}
      confirmationTone={overwrite ? 'danger' : 'warning'}
      confirmTitle={copy(overwrite ? '覆盖插件版本？' : '确认导入新版本？')}
      confirmLabel={copy(overwrite ? '覆盖' : '确认导入')}
      confirmContent={
        <>
          {overwrite && <p>{copy('覆盖后，当前安装将使用新版本。')}</p>}
          <dl className="capability-import-facts">
            <div>
              <dt>{copy(skill ? '技能' : '插件')}</dt>
              <dd>{name}</dd>
            </div>
          </dl>
        </>
      }
      onConfirm={onConfirm}
    >
      {copy(overwrite ? '覆盖导入' : '导入新版本')}
    </ConfirmActionButton>
  );
}
