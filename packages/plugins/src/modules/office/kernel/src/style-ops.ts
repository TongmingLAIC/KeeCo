import { THEME_COLOR_ROLES } from './theme-ids.js';
import { drawingXml } from './drawing.js';
import { utf8Decode, utf8Encode } from './bytes.js';
import { findElement, scalarCount, scalarSlice, type DocumentModel } from './model.js';
import { nativeElement } from './package-ops.js';
import {
  OfficeError,
  type ApplyThemeCommand,
  type DeleteElementCommand,
  type InsertTextBoxCommand,
  type InsertDrawingCommand,
  type SetElementStyleCommand,
  type SetElementOrderCommand,
  type SetTextRangeStyleCommand,
  type SetMasterBackgroundCommand,
  type SetSlideSizeCommand,
  type SetParagraphPropsCommand,
  type SetThemeColorsCommand,
  type SetThemeFontsCommand
} from './protocol.js';
import {
  DECK_THEMES,
  themeWithColors,
  themeWithFonts,
  themeXml,
  type DeckThemeDefinition,
  type ThemeFonts,
  type ThemeScheme
} from './templates.js';
import {
  applyBytePatches,
  attr,
  directChildren,
  elementsByNs,
  escapeXmlText,
  NS,
  parseXml,
  type XmlElement
} from './xml.js';

type Parts = Map<string, Uint8Array>;
const escape = (text: string) =>
  text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
const drawing = (name: string, body: string) =>
  `<a:${name} xmlns:a="${NS.drawing}">${body}</a:${name}>`;
/** OOXML alpha runs 0..100000 (100% opaque); transparency percent inverts it. */
const fillAlpha = (transparency: number) =>
  transparency <= 0 ? '' : `<a:alpha val="${Math.round((100 - transparency) * 1000)}"/>`;
const fill = (color: string, transparency = 0) =>
  color === 'transparent'
    ? `<a:noFill xmlns:a="${NS.drawing}"/>`
    : drawing(
        'solidFill',
        `<a:srgbClr val="${color.slice(1).toUpperCase()}">${fillAlpha(transparency)}</a:srgbClr>`
      );
/** An spPr/ln outline element; 'none' writes noFill (no visible line).
 * prstDash follows the fill in CT_LineProperties ("solid" is the default and
 * needs no node). Arrowheads render as medium triangular headEnd/tailEnd. */
const outline = (
  color: string,
  widthPt?: number,
  dash?: string,
  startArrow = false,
  endArrow = false,
  transparency = 0
) => {
  if (color === 'none') return `<a:ln xmlns:a="${NS.drawing}"><a:noFill/></a:ln>`;
  const dashXml = dash && dash !== 'solid' ? `<a:prstDash val="${dash}"/>` : '';
  const arrows =
    (startArrow ? '<a:headEnd type="triangle" w="med" len="med"/>' : '') +
    (endArrow ? '<a:tailEnd type="triangle" w="med" len="med"/>' : '');
  return `<a:ln xmlns:a="${NS.drawing}"${widthPt ? ` w="${Math.round(widthPt * 12700)}"` : ''}>${fill(color, transparency).replace(/ xmlns:a="[^"]*"/g, '')}${dashXml}${arrows}</a:ln>`;
};

/** Read an explicit rgb colour from an element carrying a solidFill; theme
 * scheme colours return undefined (not round-trippable without the theme). */
function solidFillHex(element: XmlElement): string | undefined {
  const srgb = elementsByNs(element, NS.drawing, 'srgbClr')[0];
  const hex = srgb && attr(srgb, 'val');
  return hex && /^[a-f0-9]{6}$/i.test(hex) ? `#${hex.toUpperCase()}` : undefined;
}

/** Only the requested XML property is rewritten; unrelated style children,
 * runs, extension nodes and package parts remain intact. */
function replaceChild(
  bytes: Uint8Array,
  parent: XmlElement,
  names: string[],
  fragment: string
): Uint8Array {
  const found = parent.children.filter(
    (node): node is XmlElement =>
      node.kind === 'element' && node.ns === NS.drawing && names.includes(node.localName)
  );
  if (found.length)
    return applyBytePatches(
      bytes,
      found.map((node, index) => ({
        start: node.start,
        end: node.end,
        bytes: utf8Encode(index ? '' : fragment)
      }))
    );
  const opening = utf8Decode(bytes.slice(parent.start, parent.openEnd));
  if (opening.endsWith('/>'))
    return applyBytePatches(bytes, [
      {
        start: parent.start,
        end: parent.end,
        bytes: utf8Encode(opening.slice(0, -2) + '>' + fragment + `</${parent.rawName}>`)
      }
    ]);
  if (['rPr', 'defRPr', 'endParaRPr'].includes(parent.localName) && names.includes('solidFill'))
    return insertBeforeChild(
      bytes,
      parent,
      [
        'effectLst',
        'effectDag',
        'highlight',
        'uLnTx',
        'uLn',
        'uFillTx',
        'uFill',
        'latin',
        'ea',
        'cs',
        'sym',
        'hlinkClick',
        'hlinkMouseOver',
        'rtl',
        'extLst'
      ],
      fragment
    );
  // Style property children precede extLst; do not insert after extension data.
  const end = directChildren(parent, NS.drawing, 'extLst')[0]?.start ?? parent.closeStart;
  return applyBytePatches(bytes, [{ start: end, end, bytes: utf8Encode(fragment) }]);
}

/** Insert a fragment before the first child named in stopNames so OOXML child
 * ordering stays schema-valid (e.g. latin/ea must precede cs/sym/hlink). */
function insertBeforeChild(
  bytes: Uint8Array,
  parent: XmlElement,
  stopNames: string[],
  fragment: string
): Uint8Array {
  const stop = parent.children.find(
    (node): node is XmlElement =>
      node.kind === 'element' && node.ns === NS.drawing && stopNames.includes(node.localName)
  );
  const offset = stop ? stop.start : parent.closeStart;
  return applyBytePatches(bytes, [{ start: offset, end: offset, bytes: utf8Encode(fragment) }]);
}

function patchAttributes(
  bytes: Uint8Array,
  node: XmlElement,
  values: Record<string, string>
): Uint8Array {
  const opening = utf8Decode(bytes.slice(node.start, node.openEnd));
  const patches = Object.entries(values).map(([key, value]) => {
    const existing = node.attrs.find(
      (item) => !item.rawName.includes(':') && item.localName === key
    );
    return existing
      ? {
          start: existing.valueStart,
          end: existing.valueEnd,
          bytes: utf8Encode(value)
        }
      : {
          start: node.openEnd - (opening.endsWith('/>') ? 2 : 1),
          end: node.openEnd - (opening.endsWith('/>') ? 2 : 1),
          bytes: utf8Encode(` ${key}="${value}"`)
        };
  });
  // Multiple missing attributes share an offset: combine them before patching.
  const merged = new Map<string, (typeof patches)[number]>();
  for (const patch of patches) {
    const key = `${patch.start}:${patch.end}`,
      prior = merged.get(key);
    merged.set(
      key,
      prior
        ? {
            ...patch,
            bytes: utf8Encode(utf8Decode(prior.bytes) + utf8Decode(patch.bytes))
          }
        : patch
    );
  }
  return applyBytePatches(bytes, [...merged.values()]);
}

/** Highlight follows fills/effects and precedes underline properties and fonts. */
function patchHighlight(bytes: Uint8Array, properties: XmlElement, color: string): Uint8Array {
  // Clearing needs an explicit transparent color; simply removing this child
  // would expose a highlight inherited from paragraph/master properties.
  const value = color === 'transparent' ? 'FFFFFF' : color.slice(1).toUpperCase();
  const alpha = color === 'transparent' ? '<a:alpha val="0"/>' : '';
  const fragment = drawing('highlight', `<a:srgbClr val="${value}">${alpha}</a:srgbClr>`);
  if (
    directChildren(properties, NS.drawing, 'highlight').length ||
    utf8Decode(bytes.subarray(properties.start, properties.openEnd)).endsWith('/>')
  )
    return replaceChild(bytes, properties, ['highlight'], fragment);
  return insertBeforeChild(
    bytes,
    properties,
    [
      'uLnTx',
      'uLn',
      'uFillTx',
      'uFill',
      'latin',
      'ea',
      'cs',
      'sym',
      'hlinkClick',
      'hlinkMouseOver',
      'rtl',
      'extLst'
    ],
    fragment
  );
}

export function applySetElementStyle(
  parts: Parts,
  model: DocumentModel,
  command: SetElementStyleCommand
): void {
  const { element } = findElement(model, command.elementId);
  if (element.kind !== 'shape' || element.parentId)
    throw new OfficeError('unsupportedFeature', 'Style editing requires an ungrouped shape.');
  const shape = () => nativeElement(parts, element);
  const mutate = (fn: (bytes: Uint8Array) => Uint8Array) =>
    parts.set(element.partName, fn(parts.get(element.partName)!));
  if (command.fillColor !== undefined || command.fillTransparency !== undefined) {
    const properties = directChildren(shape(), NS.presentation, 'spPr')[0];
    if (!properties) throw new OfficeError('unsupportedFeature', 'Shape properties are missing.');
    if (command.fillColor !== undefined) {
      mutate((bytes) =>
        replaceChild(
          bytes,
          properties,
          ['noFill', 'solidFill', 'gradFill', 'blipFill', 'pattFill', 'grpFill'],
          fill(command.fillColor!, command.fillTransparency)
        )
      );
    } else {
      // Transparency alone rewrites the existing solid fill's alpha; a theme,
      // gradient or transparent fill has no explicit rgb to attenuate.
      const solid = directChildren(properties, NS.drawing, 'solidFill')[0];
      const existingColor = solid && solidFillHex(solid);
      if (existingColor) {
        mutate((bytes) =>
          replaceChild(
            bytes,
            properties,
            ['solidFill'],
            fill(existingColor, command.fillTransparency)
          )
        );
      }
    }
  }
  // Vertical anchor is a body-level property (`a:bodyPr@anchor`), independent of
  // run styling; set it before the text-style early return so it applies alone.
  if (command.textAnchor !== undefined) {
    const body = directChildren(shape(), NS.presentation, 'txBody')[0];
    const bodyPr = body && directChildren(body, NS.drawing, 'bodyPr')[0];
    if (!body || !bodyPr)
      throw new OfficeError('unsupportedFeature', 'This shape has no editable text body.');
    mutate((bytes) =>
      patchAttributes(bytes, bodyPr, {
        anchor: { top: 't', center: 'ctr', bottom: 'b' }[command.textAnchor!]
      })
    );
  }
  // Text inner margins are bodyPr lIns/tIns/rIns/bIns, each an EMU attribute.
  if (command.textInsets !== undefined) {
    const body = directChildren(shape(), NS.presentation, 'txBody')[0];
    const bodyPr = body && directChildren(body, NS.drawing, 'bodyPr')[0];
    if (!body || !bodyPr)
      throw new OfficeError('unsupportedFeature', 'This shape has no editable text body.');
    const values: Record<string, string> = {};
    if (command.textInsets.left !== undefined) values.lIns = String(command.textInsets.left);
    if (command.textInsets.top !== undefined) values.tIns = String(command.textInsets.top);
    if (command.textInsets.right !== undefined) values.rIns = String(command.textInsets.right);
    if (command.textInsets.bottom !== undefined) values.bIns = String(command.textInsets.bottom);
    if (Object.keys(values).length) mutate((bytes) => patchAttributes(bytes, bodyPr, values));
  }
  // Auto-fit is a body-level child of bodyPr (noAutofit/normAutofit/spAutoFit);
  // setting it replaces whichever fit node exists, like textAnchor above.
  if (command.autoFit !== undefined) {
    const body = directChildren(shape(), NS.presentation, 'txBody')[0];
    const bodyPr = body && directChildren(body, NS.drawing, 'bodyPr')[0];
    if (!body || !bodyPr)
      throw new OfficeError('unsupportedFeature', 'This shape has no editable text body.');
    const fitNode =
      command.autoFit === 'shrinkText'
        ? '<a:normAutofit xmlns:a="' + NS.drawing + '"/>'
        : command.autoFit === 'resizeShape'
          ? '<a:spAutoFit xmlns:a="' + NS.drawing + '"/>'
          : '<a:noAutofit xmlns:a="' + NS.drawing + '"/>';
    mutate((bytes) =>
      replaceChild(bytes, bodyPr, ['noAutofit', 'normAutofit', 'spAutoFit'], fitNode)
    );
  }
  if (
    command.lineColor !== undefined ||
    command.lineWidthPt !== undefined ||
    command.lineDash !== undefined ||
    command.lineStartArrow !== undefined ||
    command.lineEndArrow !== undefined ||
    command.lineTransparency !== undefined
  ) {
    const properties = directChildren(shape(), NS.presentation, 'spPr')[0];
    if (!properties) throw new OfficeError('unsupportedFeature', 'Shape properties are missing.');
    const existing = directChildren(properties, NS.drawing, 'ln')[0];
    const existingVisible =
      existing &&
      !directChildren(existing, NS.drawing, 'noFill').length &&
      directChildren(existing, NS.drawing, 'solidFill').length;
    // Each of colour/width/dash keeps the other two when not supplied, so a
    // bare dash or width change never silently drops the current outline. A
    // line that is absent or noFill has no colour to keep, so width/dash alone
    // is ignored (there is no visible line to restyle).
    const color = command.lineColor ?? (existingVisible ? solidFillHex(existing!) : undefined);
    if (color) {
      const existingWidth = existing && Number(attr(existing, 'w'));
      const widthPt =
        command.lineWidthPt ??
        (Number.isFinite(existingWidth) && existingWidth! > 0 ? existingWidth! / 12700 : undefined);
      const existingDash = existing && directChildren(existing, NS.drawing, 'prstDash')[0];
      const dash = command.lineDash ?? (existingDash ? attr(existingDash, 'val') : undefined);
      // Arrow changes keep whichever end this command does not address.
      const startArrow =
        command.lineStartArrow ??
        Boolean(existing && directChildren(existing, NS.drawing, 'headEnd').length);
      const endArrow =
        command.lineEndArrow ??
        Boolean(existing && directChildren(existing, NS.drawing, 'tailEnd').length);
      // A transparency-only change keeps the existing alpha unless overridden.
      const solid = existing && directChildren(existing, NS.drawing, 'solidFill')[0];
      const srgb = solid && directChildren(solid, NS.drawing, 'srgbClr')[0];
      const existingAlpha = srgb && directChildren(srgb, NS.drawing, 'alpha')[0];
      const alphaValue = existingAlpha && Number(attr(existingAlpha, 'val'));
      const existingTransparency =
        alphaValue && alphaValue < 100000 ? Math.round((100 - alphaValue / 1000) * 100) / 100 : 0;
      const transparency = command.lineTransparency ?? existingTransparency;
      mutate((bytes) =>
        replaceChild(
          bytes,
          properties,
          ['ln'],
          outline(color, widthPt, dash, startArrow, endArrow, transparency)
        )
      );
    }
  }
  // A shadow is one child of spPr/effectLst. Toggling it only touches the
  // outerShdw node so a co-existing glow or soft edge survives.
  if (command.shadow !== undefined) {
    const properties = directChildren(shape(), NS.presentation, 'spPr')[0];
    if (!properties) throw new OfficeError('unsupportedFeature', 'Shape properties are missing.');
    const effects = directChildren(properties, NS.drawing, 'effectLst')[0];
    const shadowXml = `<a:outerShdw xmlns:a="${NS.drawing}" blurRad="63500" dist="38100" dir="2700000" algn="tl"><a:srgbClr val="000000"><a:alpha val="35000"/></a:srgbClr></a:outerShdw>`;
    if (command.shadow) {
      const existing = effects && directChildren(effects, NS.drawing, 'outerShdw')[0];
      if (existing) {
        mutate((bytes) => replaceChild(bytes, effects, ['outerShdw'], shadowXml));
      } else if (effects) {
        mutate((bytes) =>
          insertBeforeChild(bytes, effects, ['prstShdw', 'reflection', 'softEdge'], shadowXml)
        );
      } else {
        mutate((bytes) =>
          insertBeforeChild(
            bytes,
            properties,
            ['scene3d', 'sp3d', 'extLst'],
            `<a:effectLst xmlns:a="${NS.drawing}">${shadowXml}</a:effectLst>`
          )
        );
      }
    } else if (effects) {
      const existing = directChildren(effects, NS.drawing, 'outerShdw')[0];
      if (existing) {
        const remaining = effects.children.some(
          (node) =>
            node.kind === 'element' &&
            node.ns === NS.drawing &&
            !['outerShdw'].includes(node.localName)
        );
        mutate((bytes) =>
          applyBytePatches(bytes, [
            remaining
              ? { start: existing.start, end: existing.end, bytes: utf8Encode('') }
              : { start: effects.start, end: effects.end, bytes: utf8Encode('') }
          ])
        );
      }
    }
  }
  // A glow is one child of spPr/effectLst; CT_EffectList orders glow before the
  // shadow children, so a new glow inserts ahead of innerShdw/outerShdw.
  if (command.glow !== undefined) {
    const properties = directChildren(shape(), NS.presentation, 'spPr')[0];
    if (!properties) throw new OfficeError('unsupportedFeature', 'Shape properties are missing.');
    const effects = directChildren(properties, NS.drawing, 'effectLst')[0];
    if (command.glow) {
      const glowXml = `<a:glow xmlns:a="${NS.drawing}" rad="50800"><a:srgbClr val="4F81BD"><a:alpha val="60000"/></a:srgbClr></a:glow>`;
      if (effects) {
        // Replace only the glow node so shadow/softEdge survive.
        const glowNode = directChildren(effects, NS.drawing, 'glow')[0];
        if (glowNode)
          mutate((bytes) =>
            applyBytePatches(bytes, [
              { start: glowNode.start, end: glowNode.end, bytes: utf8Encode(glowXml) }
            ])
          );
        else
          mutate((bytes) =>
            insertBeforeChild(
              bytes,
              effects,
              ['innerShdw', 'outerShdw', 'prstShdw', 'reflection', 'softEdge'],
              glowXml
            )
          );
      } else {
        mutate((bytes) =>
          replaceChild(
            bytes,
            properties,
            ['effectLst'],
            `<a:effectLst xmlns:a="${NS.drawing}">${glowXml}</a:effectLst>`
          )
        );
      }
    } else if (effects) {
      const glowNode = directChildren(effects, NS.drawing, 'glow')[0];
      if (glowNode) {
        const remaining = effects.children.filter(
          (node): node is XmlElement => node.kind === 'element' && node !== glowNode
        );
        // A lone glow collapses the now-empty effectLst; other effects keep it.
        mutate((bytes) =>
          remaining.length
            ? applyBytePatches(bytes, [
                { start: glowNode.start, end: glowNode.end, bytes: new Uint8Array() }
              ])
            : replaceChild(bytes, properties, ['effectLst'], '')
        );
      }
    }
  }
  // A soft edge is one child of spPr/effectLst. Only the softEdge node is
  // touched so a co-existing shadow or glow survives; radius 0 removes it.
  if (command.softEdgePt !== undefined) {
    const properties = directChildren(shape(), NS.presentation, 'spPr')[0];
    if (!properties) throw new OfficeError('unsupportedFeature', 'Shape properties are missing.');
    const effects = directChildren(properties, NS.drawing, 'effectLst')[0];
    if (command.softEdgePt > 0) {
      const softEdgeXml = `<a:softEdge xmlns:a="${NS.drawing}" rad="${Math.round(command.softEdgePt * 12700)}"/>`;
      const existing = effects && directChildren(effects, NS.drawing, 'softEdge')[0];
      if (existing) {
        mutate((bytes) => replaceChild(bytes, effects, ['softEdge'], softEdgeXml));
      } else if (effects) {
        // softEdge is the last CT_EffectList child (after prstShdw/reflection),
        // so appending keeps the schema order valid.
        mutate((bytes) => insertBeforeChild(bytes, effects, [], softEdgeXml));
      } else {
        mutate((bytes) =>
          insertBeforeChild(
            bytes,
            properties,
            ['scene3d', 'sp3d', 'extLst'],
            `<a:effectLst xmlns:a="${NS.drawing}">${softEdgeXml}</a:effectLst>`
          )
        );
      }
    } else if (effects) {
      const existing = directChildren(effects, NS.drawing, 'softEdge')[0];
      if (existing) {
        const remaining = effects.children.some(
          (node) =>
            node.kind === 'element' && node.ns === NS.drawing && node.localName !== 'softEdge'
        );
        mutate((bytes) =>
          applyBytePatches(bytes, [
            remaining
              ? { start: existing.start, end: existing.end, bytes: utf8Encode('') }
              : { start: effects.start, end: effects.end, bytes: utf8Encode('') }
          ])
        );
      }
    }
  }
  const hasTextStyle = [
    command.textColor,
    command.highlightColor,
    command.fontSizePt,
    command.characterSpacingPt,
    command.bold,
    command.italic,
    command.underline,
    command.strike,
    command.align,
    command.fontLatin,
    command.fontEa
  ].some((value) => value !== undefined);
  if (!hasTextStyle) return;
  if (
    element.capability !== 'editableVerified' ||
    !directChildren(shape(), NS.presentation, 'txBody')[0]
  )
    throw new OfficeError('unsupportedFeature', 'This shape has no editable text.');
  const runs = () => elementsByNs(shape(), NS.drawing, 'r');
  const values: Record<string, string> = {};
  if (command.characterSpacingPt !== undefined)
    values.spc = String(Math.round(command.characterSpacingPt * 100));
  if (command.baseline !== undefined) values.baseline = String(command.baseline);
  if (command.fontSizePt !== undefined) values.sz = String(Math.round(command.fontSizePt * 100));
  if (command.bold !== undefined) values.b = command.bold ? '1' : '0';
  if (command.italic !== undefined) values.i = command.italic ? '1' : '0';
  if (command.underline !== undefined) values.u = command.underline ? 'sng' : 'none';
  if (command.strike !== undefined) values.strike = command.strike ? 'sngStrike' : 'noStrike';
  const latinFragment =
    command.fontLatin === undefined
      ? undefined
      : command.fontLatin === ''
        ? ''
        : `<a:latin xmlns:a="${NS.drawing}" typeface="${escape(command.fontLatin)}"/>`;
  const eaFragment =
    command.fontEa === undefined
      ? undefined
      : command.fontEa === ''
        ? ''
        : `<a:ea xmlns:a="${NS.drawing}" typeface="${escape(command.fontEa)}"/>`;
  const wantsFonts = latinFragment !== undefined || eaFragment !== undefined;
  for (let index = 0; index < runs().length; index++) {
    let run = runs()[index]!;
    if (!directChildren(run, NS.drawing, 'rPr')[0]) {
      mutate((bytes) =>
        applyBytePatches(bytes, [
          {
            start: run.openEnd,
            end: run.openEnd,
            bytes: utf8Encode(`<a:rPr xmlns:a="${NS.drawing}"/>`)
          }
        ])
      );
    }
    run = runs()[index]!;
    const rPr = () => directChildren(runs()[index]!, NS.drawing, 'rPr')[0]!;
    mutate((bytes) => patchAttributes(bytes, rPr(), values));
    if (command.textColor !== undefined)
      mutate((bytes) =>
        replaceChild(
          bytes,
          rPr(),
          ['solidFill', 'noFill', 'gradFill', 'pattFill'],
          // Empty removes every explicit fill child so the run inherits the
          // placeholder/master colour again (same convention as fontLatin '').
          command.textColor === '' ? '' : fill(command.textColor!)
        )
      );
    if (wantsFonts) {
      // latin must precede ea; rewrite latin in place and place ea before cs/sym.
      // An empty fragment (reset to theme font) removes the explicit node.
      if (latinFragment !== undefined)
        mutate((bytes) => replaceChild(bytes, rPr(), ['latin'], latinFragment));
      if (eaFragment !== undefined) {
        mutate((bytes) =>
          directChildren(rPr(), NS.drawing, 'ea').length
            ? replaceChild(bytes, rPr(), ['ea'], eaFragment)
            : eaFragment
              ? insertBeforeChild(
                  bytes,
                  rPr(),
                  ['ea', 'cs', 'sym', 'hlinkClick', 'hlinkMouseOver', 'rtl', 'extLst'],
                  eaFragment
                )
              : bytes
        );
      }
    }
    if (command.highlightColor !== undefined)
      mutate((bytes) => patchHighlight(bytes, rPr(), command.highlightColor!));
  }
  // Empty paragraphs and newly typed runs must inherit the same style.
  const paragraphs = () => elementsByNs(shape(), NS.drawing, 'p');
  for (let index = 0; index < paragraphs().length; index++) {
    let paragraph = paragraphs()[index]!;
    if (!directChildren(paragraph, NS.drawing, 'pPr')[0]) {
      const opening = utf8Decode(
        parts.get(element.partName)!.slice(paragraph.start, paragraph.openEnd)
      );
      if (opening.endsWith('/>'))
        mutate((bytes) =>
          replaceChild(bytes, paragraph, ['pPr'], `<a:pPr xmlns:a="${NS.drawing}"/>`)
        );
      else
        mutate((bytes) =>
          applyBytePatches(bytes, [
            {
              start: paragraph.openEnd,
              end: paragraph.openEnd,
              bytes: utf8Encode(`<a:pPr xmlns:a="${NS.drawing}"/>`)
            }
          ])
        );
    }
    paragraph = paragraphs()[index]!;
    if (command.align !== undefined)
      mutate((bytes) =>
        patchAttributes(bytes, directChildren(paragraph, NS.drawing, 'pPr')[0]!, {
          algn: { left: 'l', center: 'ctr', right: 'r' }[command.align!]
        })
      );
    const properties = () => directChildren(paragraphs()[index]!, NS.drawing, 'pPr')[0]!;
    if (!directChildren(properties(), NS.drawing, 'defRPr')[0])
      mutate((bytes) =>
        replaceChild(bytes, properties(), ['defRPr'], `<a:defRPr xmlns:a="${NS.drawing}"/>`)
      );
    mutate((bytes) =>
      patchAttributes(bytes, directChildren(properties(), NS.drawing, 'defRPr')[0]!, values)
    );
    if (command.characterSpacingPt !== undefined) {
      const endProperties = () => directChildren(paragraphs()[index]!, NS.drawing, 'endParaRPr')[0];
      if (endProperties())
        mutate((bytes) => patchAttributes(bytes, endProperties()!, { spc: values.spc! }));
    }
    if (command.highlightColor !== undefined) {
      mutate((bytes) =>
        patchHighlight(
          bytes,
          directChildren(properties(), NS.drawing, 'defRPr')[0]!,
          command.highlightColor!
        )
      );
      const endProperties = () => directChildren(paragraphs()[index]!, NS.drawing, 'endParaRPr')[0];
      if (endProperties())
        mutate((bytes) => patchHighlight(bytes, endProperties()!, command.highlightColor!));
    }
    if (command.textColor !== undefined)
      mutate((bytes) =>
        replaceChild(
          bytes,
          directChildren(properties(), NS.drawing, 'defRPr')[0]!,
          ['solidFill', 'noFill', 'gradFill', 'pattFill'],
          fill(command.textColor!)
        )
      );
    if (wantsFonts) {
      const defRPr = () =>
        directChildren(paragraphs()[index]!, NS.drawing, 'pPr')[0]!.children.filter(
          (node): node is XmlElement =>
            node.kind === 'element' && node.ns === NS.drawing && node.localName === 'defRPr'
        )[0]!;
      if (latinFragment !== undefined)
        mutate((bytes) => replaceChild(bytes, defRPr(), ['latin'], latinFragment));
      if (eaFragment !== undefined) {
        mutate((bytes) =>
          directChildren(defRPr(), NS.drawing, 'ea').length
            ? replaceChild(bytes, defRPr(), ['ea'], eaFragment)
            : eaFragment
              ? insertBeforeChild(
                  bytes,
                  defRPr(),
                  ['ea', 'cs', 'sym', 'hlinkClick', 'hlinkMouseOver', 'rtl', 'extLst'],
                  eaFragment
                )
              : bytes
        );
      }
    }
  }
}

/** Apply character formatting to only the selected characters, splitting OOXML
 * runs at the two range boundaries so all surrounding run properties survive. */
export function applySetTextRangeStyle(
  parts: Parts,
  model: DocumentModel,
  command: SetTextRangeStyleCommand
): SetTextRangeStyleCommand[] {
  const { element } = findElement(model, command.elementId);
  if (element.kind !== 'shape' || element.parentId || element.capability !== 'editableVerified')
    throw new OfficeError('unsupportedFeature', 'Range formatting requires editable shape text.');
  const { startScalar, endScalar } = command.range;
  const fullLength = scalarCount(element.text);
  if (
    !Number.isSafeInteger(startScalar) ||
    !Number.isSafeInteger(endScalar) ||
    startScalar < 0 ||
    endScalar <= startScalar ||
    endScalar > fullLength
  )
    throw new OfficeError('textPreconditionFailed', 'Text style range is outside the target.');
  const actual = scalarSlice(element.text, startScalar, endScalar);
  if (actual !== command.expectedText)
    throw new OfficeError(
      'textPreconditionFailed',
      'Text range does not match expectedText. Nothing was saved.',
      { elementId: element.elementId, expectedText: command.expectedText, actual }
    );

  const shape = nativeElement(parts, element);
  const txBody = directChildren(shape, NS.presentation, 'txBody')[0];
  if (!txBody) throw new OfficeError('unsupportedFeature', 'This shape has no editable text body.');
  const paragraphs = directChildren(txBody, NS.drawing, 'p');
  const source = parts.get(element.partName);
  if (!source) throw new OfficeError('targetMissing', `Part ${element.partName} is missing.`);
  const patches: Array<{ start: number; end: number; bytes: Uint8Array }> = [];
  const inverse: SetTextRangeStyleCommand[] = [];
  let touchedCharacters = 0;

  for (const [paragraphIndex, paragraph] of element.paragraphs.entries()) {
    const paragraphNode = paragraphs[paragraphIndex];
    if (!paragraphNode) continue;
    const xmlRuns = paragraphNode.children.filter(
      (child): child is XmlElement =>
        child.kind === 'element' &&
        child.ns === NS.drawing &&
        ['r', 'fld', 'br'].includes(child.localName)
    );
    for (const [runIndex, textRun] of paragraph.runs.entries()) {
      const left = Math.max(startScalar, textRun.startScalar);
      const right = Math.min(endScalar, textRun.endScalar);
      if (left >= right) continue;
      if (textRun.startScalar < 0 || textRun.endScalar > fullLength)
        throw new OfficeError('unsupportedFeature', 'Text run offsets are not safely mapped.');
      const run = xmlRuns[runIndex];
      if (!run || run.localName !== 'r')
        throw new OfficeError(
          'unsupportedFeature',
          'The selected text includes a field or break that cannot be formatted safely.'
        );
      if (scalarCount(textRun.text) !== textRun.endScalar - textRun.startScalar)
        throw new OfficeError('unsupportedFeature', 'Text run offsets are not safely mapped.');
      const rPr = directChildren(run, NS.drawing, 'rPr')[0];
      const textNode = directChildren(run, NS.drawing, 't')[0];
      if (!textNode)
        throw new OfficeError('unsupportedFeature', 'Selected text has no native text run.');
      const localStart = left - textRun.startScalar;
      const localEnd = right - textRun.startScalar;
      const pieces = [
        { start: 0, end: localStart, selected: false },
        { start: localStart, end: localEnd, selected: true },
        { start: localEnd, end: scalarCount(textRun.text), selected: false }
      ].filter((piece) => piece.start < piece.end);
      const rPrXml = rPr ? utf8Decode(source.subarray(rPr.start, rPr.end)) : undefined;
      const textOpening = utf8Decode(source.subarray(textNode.start, textNode.openEnd));
      const makeRun = (piece: (typeof pieces)[number]) => {
        const value = scalarSlice(textRun.text, piece.start, piece.end);
        const properties = piece.selected
          ? patchRunProperties(rPrXml, run.prefix, command)
          : (rPrXml ?? '');
        const opening = preserveTextSpace(textOpening);
        return `<${run.rawName}>${properties}${opening}${escapeXmlText(value)}</${textNode.rawName}></${run.rawName}>`;
      };
      patches.push({
        start: run.start,
        end: run.end,
        bytes: utf8Encode(pieces.map(makeRun).join(''))
      });
      const selectedText = scalarSlice(textRun.text, localStart, localEnd);
      inverse.push({
        type: 'setTextRangeStyle',
        elementId: command.elementId,
        range: { startScalar: left, endScalar: right },
        expectedText: selectedText,
        ...(command.baseline !== undefined ? { baseline: textRun.baseline ?? 0 } : {}),
        ...(command.fontSizePt !== undefined
          ? {
              fontSizePt: textRun.fontSizePt ?? (element.fontSize ? (element.fontSize * 3) / 4 : 18)
            }
          : {}),
        ...(command.highlightColor !== undefined
          ? { highlightColor: textRun.highlightColor ?? 'transparent' }
          : {}),
        ...(command.textColor !== undefined
          ? { textColor: textRun.color ?? element.textColor ?? '#19344B' }
          : {}),
        ...(command.bold !== undefined ? { bold: textRun.bold ?? element.bold ?? false } : {}),
        ...(command.italic !== undefined
          ? { italic: textRun.italic ?? element.italic ?? false }
          : {}),
        ...(command.underline !== undefined
          ? { underline: textRun.underline ?? element.underline ?? false }
          : {}),
        ...(command.strike !== undefined
          ? { strike: textRun.strike ?? element.strike ?? false }
          : {}),
        ...(command.fontLatin !== undefined
          ? { fontLatin: textRun.latin ?? element.fontLatin ?? '' }
          : {}),
        ...(command.fontEa !== undefined ? { fontEa: textRun.ea ?? element.fontEa ?? '' } : {})
      });
      touchedCharacters += right - left;
    }
  }
  if (touchedCharacters !== scalarCount(actual.replaceAll('\n', '')))
    throw new OfficeError(
      'unsupportedFeature',
      'The selected text crosses content that cannot be formatted safely.'
    );
  parts.set(element.partName, applyBytePatches(source, patches));
  return inverse;
}

function patchRunProperties(
  original: string | undefined,
  prefix: string,
  command: SetTextRangeStyleCommand
): string {
  const name = prefix ? `${prefix}:rPr` : 'rPr';
  let xml = original ?? `<${name}/>`;
  const setAttribute = (key: string, value: string) => {
    const end = xml.indexOf('>');
    if (end < 0) throw new OfficeError('fidelityViolation', 'Malformed run properties.');
    const opening = xml.slice(0, end + 1);
    const attribute = new RegExp(`\\s${key}\\s*=\\s*(['"])[\\s\\S]*?\\1`, 'u');
    const next = attribute.test(opening)
      ? opening.replace(attribute, ` ${key}="${value}"`)
      : opening.replace(/\s*\/?\s*>$/u, (tail) => ` ${key}="${value}"${tail}`);
    xml = next + xml.slice(end + 1);
  };
  const ensureOpen = () => {
    const selfClosing = xml.match(/^<([\w:.-]+)([^>]*)\/>$/u);
    if (selfClosing) xml = `<${selfClosing[1]}${selfClosing[2]}></${selfClosing[1]}>`;
  };
  const setChild = (localName: string, replacement: string | undefined) => {
    const escapedName = localName.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
    const child = new RegExp(
      `<(?:[\\w.-]+:)?${escapedName}\\b[^>]*(?:\\/>|>[\\s\\S]*?<\\/(?:[\\w.-]+:)?${escapedName}\\s*>)`,
      'u'
    );
    if (child.test(xml)) xml = xml.replace(child, replacement ?? '');
    else if (replacement) {
      ensureOpen();
      const order = [
        'ln',
        'noFill',
        'solidFill',
        'gradFill',
        'blipFill',
        'pattFill',
        'grpFill',
        'effectLst',
        'effectDag',
        'highlight',
        'uLnTx',
        'uLn',
        'uFillTx',
        'uFill',
        'latin',
        'ea',
        'cs',
        'sym',
        'hlinkClick',
        'hlinkMouseOver'
      ];
      const rank = order.indexOf(localName);
      const later = [...xml.matchAll(/<(?:[\w.-]+:)?([A-Za-z][\w.-]*)\b/gu)].find(
        (match) => order.indexOf(match[1]!) > rank && match.index !== undefined
      );
      const insertion = later?.index ?? xml.lastIndexOf(`</${name}>`);
      xml = insertion < 0 ? xml : `${xml.slice(0, insertion)}${replacement}${xml.slice(insertion)}`;
    }
  };
  if (command.baseline !== undefined) setAttribute('baseline', String(command.baseline));
  if (command.fontSizePt !== undefined)
    setAttribute('sz', String(Math.round(command.fontSizePt * 100)));
  if (command.characterSpacingPt !== undefined)
    setAttribute('spc', String(Math.round(command.characterSpacingPt * 100)));
  if (command.bold !== undefined) setAttribute('b', command.bold ? '1' : '0');
  if (command.italic !== undefined) setAttribute('i', command.italic ? '1' : '0');
  if (command.underline !== undefined) setAttribute('u', command.underline ? 'sng' : 'none');
  if (command.strike !== undefined) setAttribute('strike', command.strike ? 'sng' : 'noStrike');
  if (command.highlightColor !== undefined) {
    const q = (local: string) => (prefix ? `${prefix}:${local}` : local);
    const color =
      command.highlightColor === 'transparent'
        ? 'FFFFFF'
        : command.highlightColor.slice(1).toUpperCase();
    const alpha = command.highlightColor === 'transparent' ? `<${q('alpha')} val="0"/>` : '';
    setChild(
      'highlight',
      `<${q('highlight')}><${q('srgbClr')} val="${color}">${alpha}</${q('srgbClr')}></${q('highlight')}>`
    );
  }
  if (command.textColor !== undefined) {
    if (command.textColor === '') {
      // Empty removes the explicit fill so the range inherits the
      // placeholder/master colour again, instead of pinning another swatch.
      setChild('solidFill', undefined);
      setChild('noFill', undefined);
    } else {
      const color = command.textColor.slice(1).toUpperCase();
      setChild(
        'solidFill',
        `<${prefix ? `${prefix}:` : ''}solidFill><${prefix ? `${prefix}:` : ''}srgbClr val="${color}"/></${prefix ? `${prefix}:` : ''}solidFill>`
      );
      setChild('noFill', undefined);
    }
  }
  for (const [field, value] of [
    ['latin', command.fontLatin],
    ['ea', command.fontEa]
  ] as const) {
    if (value === undefined) continue;
    const escaped = value
      .replaceAll('&', '&amp;')
      .replaceAll('"', '&quot;')
      .replaceAll('<', '&lt;');
    setChild(
      field,
      value ? `<${prefix ? `${prefix}:` : ''}${field} typeface="${escaped}"/>` : undefined
    );
  }
  if (!original && xml.endsWith('></' + name + '>')) {
    const body = xml.slice(xml.indexOf('>') + 1, xml.lastIndexOf('</'));
    if (!body) xml = xml.replace(`></${name}>`, '/>');
  }
  return xml;
}

function preserveTextSpace(opening: string): string {
  if (/\bxml:space\s*=/.test(opening))
    return opening.replace(/\bxml:space\s*=\s*(['"])[\s\S]*?\1/, 'xml:space="preserve"');
  return opening.replace(/\s*\/?>$/, (tail) => ` xml:space="preserve"${tail}`);
}

/** Rewrites one paragraph's spacing/alignment/bullet properties without
 * touching its text. New property children are inserted at the head of pPr,
 * which is where the OOXML schema places the lnSpc/spc/bu nodes. */
export function applySetParagraphProps(
  parts: Parts,
  model: DocumentModel,
  command: SetParagraphPropsCommand
): void {
  const { element } = findElement(model, command.elementId);
  if (element.kind !== 'shape' || element.capability !== 'editableVerified')
    throw new OfficeError('unsupportedFeature', 'Paragraph formatting requires an editable shape.');
  const bytes = () => parts.get(element.partName)!;
  const shape = () => nativeElement(parts, element);
  const txBody = () => {
    const body = directChildren(shape(), NS.presentation, 'txBody')[0];
    if (!body) throw new OfficeError('unsupportedFeature', 'This shape has no editable text.');
    return body;
  };
  const paragraphIndex = command.paragraphId
    ? element.paragraphs.findIndex((item) => item.paragraphId === command.paragraphId)
    : 0;
  if (paragraphIndex < 0 || !directChildren(txBody(), NS.drawing, 'p')[paragraphIndex])
    throw new OfficeError('targetMissing', 'The specified paragraphId was not found.');
  const paragraph = () => directChildren(txBody(), NS.drawing, 'p')[paragraphIndex]!;
  const mutate = (fn: (current: Uint8Array) => Uint8Array) =>
    parts.set(element.partName, fn(bytes()));
  // Ensure a pPr exists before patching attributes or inserting children.
  if (!directChildren(paragraph(), NS.drawing, 'pPr')[0]) {
    const opening = utf8Decode(bytes().slice(paragraph().start, paragraph().openEnd));
    if (opening.endsWith('/>')) {
      mutate((current) => {
        const decoded = utf8Decode(current.slice(paragraph().start, paragraph().end));
        const fixed = decoded.replace(
          /\/>$/,
          '>' + `<a:pPr xmlns:a="${NS.drawing}"/>` + `</${paragraph().rawName}>`
        );
        return applyBytePatches(current, [
          {
            start: paragraph().start,
            end: paragraph().end,
            bytes: utf8Encode(fixed)
          }
        ]);
      });
    } else {
      mutate((current) =>
        applyBytePatches(current, [
          {
            start: paragraph().openEnd,
            end: paragraph().openEnd,
            bytes: utf8Encode(`<a:pPr xmlns:a="${NS.drawing}"/>`)
          }
        ])
      );
    }
  }
  const pPr = () => directChildren(paragraph(), NS.drawing, 'pPr')[0]!;
  const attrValues: Record<string, string> = {};
  if (command.align !== undefined)
    attrValues.algn = {
      left: 'l',
      center: 'ctr',
      right: 'r',
      justify: 'just',
      distribute: 'dist'
    }[command.align];
  if (command.indentLevel !== undefined) attrValues.lvl = String(command.indentLevel);
  if (Object.keys(attrValues).length)
    mutate((current) => patchAttributes(current, pPr(), attrValues));
  // Rebuild spacing and bullet children in schema order at the head of pPr.
  const spacingNames = [
    'lnSpc',
    'spcBef',
    'spcAft',
    'buClr',
    'buSzTx',
    'buSzPct',
    'buSzPts',
    'buFontTx',
    'buFont',
    'buNone',
    'buAutoNum',
    'buChar'
  ];
  // Only the properties the command sets are replaced; existing spacing and
  // bullet children it does not touch are kept in schema order, so a
  // bulletColor-only change never drops an existing bullet or line spacing.
  const fragments: Array<[string, string]> = [];
  const drop = new Set<string>();
  if (command.lineSpacingPercent !== undefined) {
    fragments.push([
      'lnSpc',
      `<a:lnSpc xmlns:a="${NS.drawing}"><a:spcPct val="${Math.round(command.lineSpacingPercent * 1000)}"/></a:lnSpc>`
    ]);
  }
  if (command.spaceBeforePt !== undefined) {
    fragments.push([
      'spcBef',
      `<a:spcBef xmlns:a="${NS.drawing}"><a:spcPts val="${Math.round(command.spaceBeforePt * 100)}"/></a:spcBef>`
    ]);
  }
  if (command.spaceAfterPt !== undefined) {
    fragments.push([
      'spcAft',
      `<a:spcAft xmlns:a="${NS.drawing}"><a:spcPts val="${Math.round(command.spaceAfterPt * 100)}"/></a:spcAft>`
    ]);
  }
  if (command.bulletColor !== undefined) {
    if (command.bulletColor === '') drop.add('buClr');
    else
      fragments.push([
        'buClr',
        `<a:buClr xmlns:a="${NS.drawing}"><a:srgbClr val="${command.bulletColor.slice(1).toUpperCase()}"/></a:buClr>`
      ]);
  }
  if (command.bullet === 'char') {
    fragments.push([
      'buChar',
      `<a:buChar xmlns:a="${NS.drawing}" char="${escape(command.bulletChar!)}"/>`
    ]);
  } else if (command.bullet === 'number') {
    const type = command.bulletNumberType ?? 'arabicPeriod';
    fragments.push(['buAutoNum', `<a:buAutoNum xmlns:a="${NS.drawing}" type="${type}"/>`]);
  } else if (command.bullet === 'none') {
    fragments.push(['buNone', `<a:buNone xmlns:a="${NS.drawing}"/>`]);
  }
  if (!fragments.length && !drop.size) return;
  // Names this command replaces, so the untouched ones can be carried over.
  const replaced = new Set<string>(drop);
  if (command.lineSpacingPercent !== undefined) replaced.add('lnSpc');
  if (command.spaceBeforePt !== undefined) replaced.add('spcBef');
  if (command.spaceAfterPt !== undefined) replaced.add('spcAft');
  if (command.bullet !== undefined) replaced.add('buChar').add('buAutoNum').add('buNone');
  mutate((current) => {
    const node = pPr();
    const existing = node.children.filter(
      (child): child is XmlElement =>
        child.kind === 'element' &&
        child.ns === NS.drawing &&
        spacingNames.includes(child.localName)
    );
    // Keep untouched spacing children; only the commanded ones are replaced.
    const raw = new Map<string, string>();
    for (const child of existing) {
      if (replaced.has(child.localName)) continue;
      raw.set(child.localName, utf8Decode(current.slice(child.start, child.end)));
    }
    for (const [name, xml] of fragments) raw.set(name, xml);
    const fragment = spacingNames
      .filter((name) => raw.has(name))
      .map((name) => raw.get(name)!)
      .join('');
    const removed = existing.length
      ? applyBytePatches(
          current,
          existing.map((child) => ({
            start: child.start,
            end: child.end,
            bytes: new Uint8Array()
          }))
        )
      : current;
    // A self-closing <a:pPr/> has openEnd === end and no inner content, so
    // inserting child nodes at openEnd would land them outside the element.
    // Expand it to <a:pPr>...</a:pPr> first; bullet children require it.
    if (!existing.length && node.openEnd === node.end) {
      const decoded = utf8Decode(current.slice(node.start, node.end));
      const expanded = decoded.replace(/\/>$/, `>${fragment}</${node.rawName}>`);
      return applyBytePatches(removed, [
        { start: node.start, end: node.end, bytes: utf8Encode(expanded) }
      ]);
    }
    const head = existing[0] ? existing[0]!.start : node.openEnd;
    return applyBytePatches(removed, [{ start: head, end: head, bytes: utf8Encode(fragment) }]);
  });
}

export function applyTheme(parts: Parts, command: ApplyThemeCommand): void {
  rethemeParts(parts, DECK_THEMES[command.theme], sourceThemeOfParts(parts));
}

export function applyThemeColors(parts: Parts, command: SetThemeColorsCommand): void {
  // Read the CURRENT theme definition (not a builtin) so repeated brand
  // customizations accumulate instead of resetting each other. Fonts stay put.
  const current = currentThemeOfParts(parts);
  rethemeParts(parts, themeWithColors(current, command.colors), undefined, false);
}

export function applyThemeFonts(parts: Parts, command: SetThemeFontsCommand): void {
  const current = currentThemeOfParts(parts);
  rethemeParts(
    parts,
    themeWithFonts(current, {
      majorLatin: command.majorLatin,
      majorEa: command.majorEa,
      minorLatin: command.minorLatin,
      minorEa: command.minorEa
    }),
    current
  );
}

// Rewrite theme parts to `next` and remap legacy explicit palette colors and
// theme-owned run typefaces. `source` (when known) enables role-exact font remap.
function rethemeParts(
  parts: Parts,
  next: DeckThemeDefinition,
  source?: DeckThemeDefinition,
  remapFonts = true
): void {
  // Semantic slot targets for legacy explicit-palette remapping.
  const legacyTarget: Record<string, string> = {
    dk1: next.ink,
    lt1: 'FFFFFF',
    dk2: next.muted,
    lt2: next.paper,
    accent1: next.accent,
    accent2: next.soft,
    accent3: next.accent,
    accent4: next.ink,
    accent5: next.accent,
    accent6: next.muted,
    hlink: next.accent,
    folHlink: next.muted
  };
  const palette = new Map<string, string>();
  for (const source of Object.values(DECK_THEMES)) {
    for (const [slot, hex] of Object.entries(source.scheme)) {
      const target = legacyTarget[slot]!;
      if (target.toUpperCase() !== hex.toUpperCase()) palette.set(hex.toUpperCase(), target);
    }
    for (const [slot, hex] of Object.entries({
      ink: source.ink,
      accent: source.accent,
      paper: source.paper,
      soft: source.soft,
      muted: source.muted
    })) {
      const target = legacyTarget[THEME_COLOR_ROLES[slot] ?? slot]!;
      if (target.toUpperCase() !== hex.toUpperCase()) palette.set(hex.toUpperCase(), target);
    }
  }
  // Fonts follow the same roles: with a known source theme remap role-for-role
  // precisely, otherwise fall back to role-for-role across all known themes.
  // Major/minor share typefaces in many themes, so runs are disambiguated by
  // boldness (bold runs follow the major font).
  const majorFonts = new Map<string, string>();
  const minorFonts = new Map<string, string>();
  const fontPairs = source
    ? ([
        ['majorLatin', source.fonts.majorLatin],
        ['majorEa', source.fonts.majorEa],
        ['minorLatin', source.fonts.minorLatin],
        ['minorEa', source.fonts.minorEa]
      ] as const)
    : [
        ...Object.values(DECK_THEMES).flatMap(
          (theme) =>
            [
              ['minorLatin', theme.fonts.minorLatin],
              ['minorEa', theme.fonts.minorEa],
              ['majorLatin', theme.fonts.majorLatin],
              ['majorEa', theme.fonts.majorEa]
            ] as const
        )
      ];
  if (remapFonts) {
    for (const [role, typeface] of fontPairs) {
      const target = next.fonts[role as keyof ThemeFonts];
      if (!typeface || !target || typeface === target) continue;
      (role.startsWith('major') ? majorFonts : minorFonts).set(typeface, target);
    }
  }
  for (const [name, bytes] of parts) {
    if (/^ppt\/theme\/[^/]+\.xml$/.test(name)) {
      parts.set(name, themeXml(next));
      continue;
    }
    if (!/^ppt\/(slides|slideMasters|slideLayouts)\/[^/]+\.xml$/.test(name)) continue;
    const root = parseXml(bytes);
    const patches: { start: number; end: number; bytes: Uint8Array }[] = [];
    const visit = (node: XmlElement, ancestors: XmlElement[]) => {
      if (node.ns === NS.drawing && node.localName === 'srgbClr') {
        const value = node.attrs.find((item) => item.localName === 'val');
        const inText = ancestors.some((item) =>
          ['rPr', 'defRPr', 'endParaRPr'].includes(item.localName)
        );
        const replacement = value && palette.get(value.value.toUpperCase());
        if (value && replacement && !(inText && value.value.toUpperCase() === 'FFFFFF'))
          patches.push({
            start: value.valueStart,
            end: value.valueEnd,
            bytes: utf8Encode(replacement)
          });
      }
      if (node.ns === NS.drawing && ['latin', 'ea'].includes(node.localName)) {
        const typeface = node.attrs.find((item) => item.localName === 'typeface');
        const bold = ancestors.some(
          (item) =>
            ['rPr', 'defRPr', 'endParaRPr'].includes(item.localName) && attr(item, 'b') === '1'
        );
        const replacement = typeface && (bold ? majorFonts : minorFonts).get(typeface.value);
        if (typeface && replacement)
          patches.push({
            start: typeface.valueStart,
            end: typeface.valueEnd,
            bytes: utf8Encode(replacement)
          });
      }
      for (const child of node.children)
        if (child.kind === 'element') visit(child, [...ancestors, node]);
    };
    visit(root, []);
    if (patches.length) parts.set(name, applyBytePatches(bytes, patches));
  }
}

// Read the effective theme definition from the package's first theme part, so
// brand customizations stack on the CURRENT values. Missing slots fall back to
// the matched built-in theme (or business) and effects follow that match.
function currentThemeOfParts(parts: Parts): DeckThemeDefinition {
  const fallback = sourceThemeOfParts(parts) ?? DECK_THEMES.business;
  for (const [name, bytes] of parts) {
    if (!/^ppt\/theme\/[^/]+\.xml$/.test(name)) continue;
    const node = parseXml(bytes);
    const schemeNode = elementsByNs(node, NS.drawing, 'clrScheme')[0];
    const values: Record<string, string> = {};
    for (const slot of schemeNode?.children ?? []) {
      if (slot.kind !== 'element') continue;
      const srgb = directChildren(slot, NS.drawing, 'srgbClr')[0];
      const sys = directChildren(slot, NS.drawing, 'sysClr')[0];
      const value =
        (srgb && attr(srgb, 'val')) ||
        (sys &&
          (attr(sys, 'lastClr') ??
            (attr(sys, 'val') === 'windowText'
              ? '000000'
              : attr(sys, 'val') === 'window'
                ? 'FFFFFF'
                : undefined)));
      if (value && /^[a-fA-F0-9]{6}$/.test(value)) values[slot.localName] = value.toUpperCase();
    }
    const fontScheme = elementsByNs(node, NS.drawing, 'fontScheme')[0];
    const fontOf = (kind: 'majorFont' | 'minorFont', script: 'latin' | 'ea') => {
      const group = fontScheme && directChildren(fontScheme, NS.drawing, kind)[0];
      const scriptNode = group && directChildren(group, NS.drawing, script)[0];
      const typeface = scriptNode && attr(scriptNode, 'typeface');
      return (
        typeface ||
        fallback.fonts[
          `${kind === 'majorFont' ? 'major' : 'minor'}${script === 'latin' ? 'Latin' : 'Ea'}` as keyof ThemeFonts
        ]
      );
    };
    const slot = (key: string, alt: string) =>
      values[key] ?? fallback.scheme[key as keyof ThemeScheme] ?? alt;
    return {
      label: fallback.label,
      ink: slot('dk1', '000000'),
      accent: slot('accent1', fallback.accent),
      paper: slot('lt2', 'FFFFFF'),
      soft: slot('accent2', fallback.soft),
      muted: slot('dk2', '666666'),
      scheme: {
        dk1: slot('dk1', '000000'),
        lt1: slot('lt1', 'FFFFFF'),
        dk2: slot('dk2', '555555'),
        lt2: slot('lt2', 'FFFFFF'),
        accent1: slot('accent1', fallback.accent),
        accent2: slot('accent2', fallback.soft),
        accent3: slot('accent3', fallback.accent),
        accent4: slot('accent4', fallback.ink),
        accent5: slot('accent5', fallback.accent),
        accent6: slot('accent6', fallback.muted),
        hlink: slot('hlink', fallback.accent),
        folHlink: slot('folHlink', fallback.muted)
      },
      fonts: {
        majorLatin: fontOf('majorFont', 'latin'),
        majorEa: fontOf('majorFont', 'ea'),
        minorLatin: fontOf('minorFont', 'latin'),
        minorEa: fontOf('minorFont', 'ea')
      },
      effects: fallback.effects
    };
  }
  return fallback;
}

/** The effective editable visual tokens come from the document package, not
 * from the built-in preset last selected in the UI. */
export function inspectThemeOfParts(
  parts: Parts
): Pick<
  DeckThemeDefinition,
  'label' | 'ink' | 'accent' | 'paper' | 'soft' | 'muted' | 'fonts' | 'effects'
> {
  const theme = currentThemeOfParts(parts);
  return {
    label: sourceThemeOfParts(parts)?.label ?? '自定义主题',
    ink: theme.ink,
    accent: theme.accent,
    paper: theme.paper,
    soft: theme.soft,
    muted: theme.muted,
    fonts: theme.fonts,
    effects: theme.effects
  };
}

export function applyMasterBackground(parts: Parts, command: SetMasterBackgroundCommand): void {
  for (const [name, bytes] of parts) {
    if (!/^ppt\/slideMasters\/[^/]+\.xml$/.test(name)) continue;
    const root = parseXml(bytes);
    const cSld = directChildren(root, NS.presentation, 'cSld')[0];
    if (!cSld) continue;
    let updated = bytes;
    const existing = directChildren(cSld, NS.presentation, 'bg')[0];
    if (existing)
      updated = applyBytePatches(updated, [
        { start: existing.start, end: existing.end, bytes: new Uint8Array() }
      ]);
    {
      // "inherit" restores the theme default (paper slot); explicit colors and
      // transparent replace the master background fill outright.
      const fill =
        command.color === 'inherit'
          ? '<a:solidFill><a:schemeClr val="lt2"/></a:solidFill>'
          : command.color === 'transparent'
            ? '<a:noFill/>'
            : `<a:solidFill><a:srgbClr val="${command.color.slice(1).toUpperCase()}"/></a:solidFill>`;
      const fragment = utf8Encode(
        `<p:bg xmlns:p="${NS.presentation}" xmlns:a="${NS.drawing}"><p:bgPr>${fill}<a:effectLst/></p:bgPr></p:bg>`
      );
      const fresh = directChildren(parseXml(updated), NS.presentation, 'cSld')[0]!;
      updated = applyBytePatches(updated, [
        { start: fresh.openEnd, end: fresh.openEnd, bytes: fragment }
      ]);
    }
    parts.set(name, updated);
  }
}

/** Slide dimensions in EMU for each supported size. */
const SLIDE_SIZES: Record<SetSlideSizeCommand['size'], { cx: number; cy: number }> = {
  standard: { cx: 9_144_000, cy: 6_858_000 },
  widescreen: { cx: 12_192_000, cy: 6_858_000 }
};

/** Rewrite `<p:sldSz>` in the presentation part. Geometry is left as-is, so
 * shapes keep their absolute EMU and the reader re-checks the slide. */
export function applySlideSize(parts: Parts, command: SetSlideSizeCommand): void {
  const presentation = parts.get('ppt/presentation.xml');
  if (!presentation) throw new OfficeError('packageInvalid', 'Presentation part is missing.');
  const root = parseXml(presentation);
  const sizes = directChildren(root, NS.presentation, 'sldSz');
  if (sizes.length > 1)
    throw new OfficeError('packageInvalid', 'Presentation has multiple slide sizes.');
  const size = SLIDE_SIZES[command.size];
  const name = root.prefix ? `${root.prefix}:sldSz` : 'sldSz';
  const markup = `<${name} cx="${size.cx}" cy="${size.cy}"/>`;
  if (sizes[0]) {
    parts.set(
      'ppt/presentation.xml',
      applyBytePatches(presentation, [
        { start: sizes[0].start, end: sizes[0].end, bytes: utf8Encode(markup) }
      ])
    );
    return;
  }
  // No sldSz yet: insert it right after sldMasterIdLst/sldIdLst per the schema,
  // which puts it before notesSz and the other trailing children.
  const anchor = [
    'sldMasterIdLst',
    'handoutMasterIdLst',
    'notesMasterIdLst',
    'sldIdLst',
    'sldSz'
  ].reduce<XmlElement | undefined>((found, name) => {
    const node = directChildren(root, NS.presentation, name)[0];
    return node && (!found || node.end > found.end) ? node : found;
  }, undefined);
  const offset = anchor ? anchor.end : root.closeStart;
  parts.set(
    'ppt/presentation.xml',
    applyBytePatches(presentation, [{ start: offset, end: offset, bytes: utf8Encode(markup) }])
  );
}

// Identify which built-in theme a document was authored with by matching its
// first theme part's color scheme, so applyTheme can remap the exact font roles.
function sourceThemeOfParts(parts: Parts): DeckThemeDefinition | undefined {
  for (const [name, bytes] of parts) {
    if (!/^ppt\/theme\/[^/]+\.xml$/.test(name)) continue;
    const scheme = elementsByNs(parseXml(bytes), NS.drawing, 'clrScheme')[0];
    if (!scheme) return undefined;
    const observed: Record<string, string> = {};
    for (const slot of scheme.children) {
      if (slot.kind !== 'element') continue;
      const srgb = directChildren(slot, NS.drawing, 'srgbClr')[0];
      const sys = directChildren(slot, NS.drawing, 'sysClr')[0];
      const value =
        (srgb && attr(srgb, 'val')) ||
        (sys &&
          (attr(sys, 'lastClr') ??
            (attr(sys, 'val') === 'windowText'
              ? '000000'
              : attr(sys, 'val') === 'window'
                ? 'FFFFFF'
                : undefined)));
      if (value) observed[slot.localName] = value.toUpperCase();
    }
    return Object.values(DECK_THEMES).find((theme) =>
      Object.entries(theme.scheme).every(
        ([slot, hex]) => !observed[slot] || observed[slot] === hex.toUpperCase()
      )
    );
  }
  return undefined;
}

export function applyInsertShapes(
  parts: Parts,
  model: DocumentModel,
  command: InsertTextBoxCommand | InsertDrawingCommand
): void {
  const slide = model.slides.find((item) => item.slideId === command.slideId);
  if (!slide) throw new OfficeError('targetMissing', 'Slide not found.');
  const bytes = parts.get(slide.partName)!,
    root = parseXml(bytes);
  const tree = elementsByNs(root, NS.presentation, 'spTree')[0];
  if (!tree) throw new OfficeError('packageInvalid', 'Shape tree is missing.');
  const id =
    Math.max(
      1,
      ...elementsByNs(root, NS.presentation, 'cNvPr').map((node) => Number(attr(node, 'id')))
    ) + 1;
  const fragment =
    command.type === 'insertDrawing'
      ? drawingXml(command.layers, id, model.pageWidthEmu, model.pageHeightEmu)
      : `<p:sp xmlns:p="${NS.presentation}" xmlns:a="${NS.drawing}"><p:nvSpPr><p:cNvPr id="${id}" name="Text ${id}"/><p:cNvSpPr txBox="1"/><p:nvPr/></p:nvSpPr><p:spPr><a:xfrm><a:off x="${command.xEmu}" y="${command.yEmu}"/><a:ext cx="${command.cxEmu}" cy="${command.cyEmu}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom><a:noFill/><a:ln><a:noFill/></a:ln></p:spPr><p:txBody><a:bodyPr wrap="square" lIns="0" tIns="0" rIns="0" bIns="0"${command.direction ? ` vert="${command.direction}"` : ''}/><a:lstStyle/>${command.text
          .split('\n')
          .map(
            (text) =>
              `<a:p><a:r><a:rPr sz="2000"><a:solidFill><a:srgbClr val="19344B"/></a:solidFill></a:rPr><a:t xml:space="preserve">${escape(text)}</a:t></a:r></a:p>`
          )
          .join('')}</p:txBody></p:sp>`;
  parts.set(
    slide.partName,
    applyBytePatches(bytes, [
      {
        start: tree.closeStart,
        end: tree.closeStart,
        bytes: utf8Encode(fragment)
      }
    ])
  );
}

export function applyDeleteElement(
  parts: Parts,
  model: DocumentModel,
  command: DeleteElementCommand
): void {
  const { element } = findElement(model, command.elementId);
  if (!['shape', 'picture', 'graphicFrame'].includes(element.kind) || element.parentId)
    throw new OfficeError(
      'unsupportedFeature',
      'Only ungrouped shapes, pictures, tables and charts can be deleted.'
    );
  const bytes = parts.get(element.partName)!,
    root = parseXml(bytes);
  const referenced =
    elementsByNs(root, NS.presentation, 'spTgt').some(
      (node) => attr(node, 'spid') === element.sourceId
    ) ||
    ['stCxn', 'endCxn'].some((type) =>
      elementsByNs(root, NS.drawing, type).some((node) => attr(node, 'id') === element.sourceId)
    );
  if (referenced)
    throw new OfficeError(
      'unsupportedFeature',
      'Animated or connected objects must retain their referenced identity.'
    );
  const node = nativeElement(parts, element);
  parts.set(
    element.partName,
    applyBytePatches(bytes, [{ start: node.start, end: node.end, bytes: new Uint8Array() }])
  );
}

/** Shape-tree children that carry z-order. Group placeholders such as
 * `nvGrpSpPr` and `grpSpPr` are deliberately absent. */
const STACKABLE = ['sp', 'pic', 'graphicFrame', 'grpSp', 'cxnSp'] as const;

/** Move one entry of an ordered list to the slot an order command asks for.
 * Returns a new array; out-of-range targets clamp to the ends. */
export function reorderIds<T>(
  ids: readonly T[],
  index: number,
  order: SetElementOrderCommand['order']
): T[] {
  const next = [...ids];
  const target =
    order === 'front'
      ? next.length - 1
      : order === 'back'
        ? 0
        : order === 'forward'
          ? Math.min(next.length - 1, index + 1)
          : Math.max(0, index - 1);
  if (target === index) return next;
  const [moved] = next.splice(index, 1);
  next.splice(target, 0, moved!);
  return next;
}

/** Restack one top-level shape inside its slide's `spTree`. Sibling byte
 * ranges are rewritten in place, so any interleaved non-shape children stay
 * exactly where they were. */
export function applyElementOrder(
  parts: Parts,
  model: DocumentModel,
  command: SetElementOrderCommand
): void {
  const { element } = findElement(model, command.elementId);
  if (!['shape', 'picture', 'graphicFrame', 'group'].includes(element.kind) || element.parentId)
    throw new OfficeError(
      'unsupportedFeature',
      'Only ungrouped shapes, pictures, tables, charts and groups can be restacked.'
    );
  const bytes = parts.get(element.partName)!;
  const root = parseXml(bytes);
  const tree = elementsByNs(root, NS.presentation, 'spTree')[0];
  if (!tree) throw new OfficeError('packageInvalid', 'Shape tree is missing.');
  const siblings = STACKABLE.flatMap((kind) => directChildren(tree, NS.presentation, kind)).sort(
    (left, right) => left.start - right.start
  );
  const node = nativeElement(parts, element);
  const index = siblings.findIndex((sibling) => sibling.start === node.start);
  if (index < 0)
    throw new OfficeError('targetMissing', 'Element is not a direct child of the shape tree.');
  const order = reorderIds(siblings, index, command.order);
  if (order.every((sibling, slot) => sibling === siblings[slot])) return;
  const slices = siblings.map((sibling) => bytes.subarray(sibling.start, sibling.end));
  const orderIndex = new Map(siblings.map((sibling, slot) => [sibling, slot]));
  parts.set(
    element.partName,
    applyBytePatches(
      bytes,
      siblings.map((sibling, slot) => ({
        start: sibling.start,
        end: sibling.end,
        bytes: slices[orderIndex.get(order[slot]!)!]!
      }))
    )
  );
}
