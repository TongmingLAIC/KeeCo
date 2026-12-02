import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { useState } from 'react';
import { Button, Modal, Radio } from '@keeco/components/basic';
import type { OfficeSession } from './useOfficeSession';

const LEVELS = [1, 2, 3, 4, 5, 6] as const;

/** Rebuild the static table of contents to list headings up to a chosen depth.
 *  The dialog only appears when a TOC already exists, so it always sends an
 *  update rather than inserting a second one. */
export function OfficeWordTocSettingsDialog({
  session,
  currentLevel,
  disabled = false,
  onClose
}: {
  session: OfficeSession;
  /** Deepest level currently listed, if it can be inferred from the entries. */
  currentLevel?: number;
  disabled?: boolean;
  onClose: () => void;
}) {
  useInterfaceLanguage();
  const [level, setLevel] = useState(currentLevel ?? 3);
  const locked = Boolean(
    disabled || session.busy || session.conflict || session.uncertain || session.awaitingRefresh
  );
  const apply = () => {
    if (locked) return;
    void session.run('transact', {
      commands: [{ type: 'updateTableOfContents', maxLevel: level }]
    });
    onClose();
  };
  return (
    <Modal
      title={interfaceCopy('设置目录')}
      open
      centered
      overlaySize="compact"
      onCancel={onClose}
      destroyOnHidden
      footer={
        <>
          <Button type="text" onClick={onClose}>
            {interfaceCopy('取消')}
          </Button>
          <Button
            type="primary"
            disabled={locked}
            title={locked ? interfaceCopy('请先保存当前草稿') : undefined}
            onClick={apply}
          >
            {interfaceCopy('确定')}
          </Button>
        </>
      }
    >
      <div className="office-word-toc-settings" role="group" aria-label={interfaceCopy('目录层级')}>
        <p className="office-word-toc-settings-hint">
          {interfaceCopy('选择目录中显示的标题层级，确定后按当前标题重建目录。')}
        </p>
        <Radio.Group
          aria-label={interfaceCopy('显示到标题几级')}
          value={level}
          onChange={(event) => setLevel(Number(event.target.value))}
        >
          {LEVELS.map((value) => (
            <Radio key={value} value={value}>
              {interfaceCopy('显示到标题 {{v0}} 级', { v0: value })}
            </Radio>
          ))}
        </Radio.Group>
      </div>
    </Modal>
  );
}
