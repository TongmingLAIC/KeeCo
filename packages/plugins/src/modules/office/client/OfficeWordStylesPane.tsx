import { Drawer, ListItemButton } from '@keeco/components/basic';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import type { DocxBlock } from '@keeco/shared/api/types/office';
import { wordParagraphStyle, wordStyleLabel, wordTextStyle } from './OfficeWordStyle';
import './OfficeWordStylesPane.css';

type WordStyle = {
  id: string;
  name: string;
  default?: boolean;
  format?: DocxBlock['format'];
  note?: string;
};

/** The right-side style list: every paragraph style the document declares,
 *  previewed with its own formatting and applied to the active paragraph. */
export function OfficeWordStylesPane({
  open,
  styles,
  activeStyle,
  locked = false,
  onApply,
  onClose
}: {
  open: boolean;
  styles: WordStyle[];
  activeStyle?: string;
  locked?: boolean;
  onApply: (styleId: string) => void;
  onClose: () => void;
}) {
  useInterfaceLanguage();
  return (
    <Drawer
      open={open}
      onClose={onClose}
      placement="right"
      overlaySize="compact"
      destroyOnHidden
      title={interfaceCopy('样式')}
    >
      {styles.length === 0 ? (
        <p className="office-word-styles-empty">{interfaceCopy('此文档未声明段落样式')}</p>
      ) : (
        <div
          className="office-word-styles-list"
          role="listbox"
          aria-label={interfaceCopy('段落样式列表')}
        >
          {styles.map((style) => {
            const selected = style.id === activeStyle;
            return (
              <ListItemButton
                key={style.id}
                variant="option"
                role="option"
                aria-selected={selected}
                disabled={locked}
                onClick={() => onApply(style.id)}
              >
                <span
                  className="office-word-style-preview"
                  style={{
                    ...wordParagraphStyle(style.format ?? {}),
                    ...wordTextStyle(style.format ?? {})
                  }}
                >
                  {wordStyleLabel(style.id, style.name)}
                </span>
                {style.note || style.default ? (
                  <span className="office-word-style-note">
                    {style.default ? interfaceCopy('默认') : null}
                    {style.default && style.note ? ' · ' : null}
                    {style.note ?? null}
                  </span>
                ) : null}
              </ListItemButton>
            );
          })}
        </div>
      )}
    </Drawer>
  );
}
