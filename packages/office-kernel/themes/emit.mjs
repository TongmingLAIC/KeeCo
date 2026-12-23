/* global TextEncoder */
/** Writes the shipped theme files. The files, not this script, are what runtime reads. */
import { writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  OFFICE_THEME_IDS,
  OFFICE_THEMES,
  officeThemePackage,
  zipFromParts,
  readableDocxStyles,
  readableThemeText,
  recolorXlsxStyles
} from '../dist/index.js';

const dir = dirname(fileURLToPath(import.meta.url));
const utf8 = (value) => new TextEncoder().encode(value);

function fontScheme(name) {
  const face =
    '<a:latin typeface="Arial"/><a:ea typeface="PingFang SC"/><a:cs typeface="Arial"/>' +
    '<a:font script="Hans" typeface="Microsoft YaHei"/>' +
    '<a:font script="Hant" typeface="PingFang TC"/>';
  return `<a:fontScheme name="${name}"><a:majorFont>${face}</a:majorFont><a:minorFont>${face}</a:minorFont></a:fontScheme>`;
}

function themePart(spec) {
  return (
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<a:theme xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" name="${spec.name}">` +
    `<a:themeElements><a:clrScheme name="${spec.name}">` +
    `<a:dk1><a:srgbClr val="${spec.ink}"/></a:dk1><a:lt1><a:srgbClr val="FFFFFF"/></a:lt1>` +
    `<a:dk2><a:srgbClr val="${spec.ink}"/></a:dk2><a:lt2><a:srgbClr val="${spec.paper}"/></a:lt2>` +
    `<a:accent1><a:srgbClr val="${spec.accent}"/></a:accent1><a:accent2><a:srgbClr val="${spec.accent}"/></a:accent2>` +
    `<a:accent3><a:srgbClr val="${spec.ink}"/></a:accent3><a:accent4><a:srgbClr val="${spec.accent}"/></a:accent4>` +
    `<a:accent5><a:srgbClr val="${spec.ink}"/></a:accent5><a:accent6><a:srgbClr val="${spec.paper}"/></a:accent6>` +
    `<a:hlink><a:srgbClr val="${spec.accent}"/></a:hlink><a:folHlink><a:srgbClr val="${spec.ink}"/></a:folHlink>` +
    `</a:clrScheme>${fontScheme(spec.name)}` +
    `<a:fmtScheme name="${spec.name}"><a:fillStyleLst>` +
    `<a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill>` +
    `</a:fillStyleLst><a:lnStyleLst>` +
    `<a:ln w="6350"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln>` +
    `<a:ln w="12700"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln>` +
    `<a:ln w="19050"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln>` +
    `</a:lnStyleLst><a:effectStyleLst>` +
    `<a:effectStyle><a:effectLst/></a:effectStyle><a:effectStyle><a:effectLst/></a:effectStyle><a:effectStyle><a:effectLst/></a:effectStyle>` +
    `</a:effectStyleLst><a:bgFillStyleLst>` +
    `<a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill>` +
    `</a:bgFillStyleLst></a:fmtScheme></a:themeElements></a:theme>`
  );
}

const listFormat = {
  briefing: { fmt: 'decimal', text: '%1.' },
  launch: { fmt: 'decimalZero', text: '%1' },
  defense: { fmt: 'upperRoman', text: '%1.' },
  civic: { fmt: 'chineseCounting', text: '%1、' },
  studio: { fmt: 'lowerLetter', text: '%1.' },
  plain: { fmt: 'decimal', text: '（%1）' }
};

const chrome = {
  briefing: {
    oddHeader: 'right',
    evenHeader: 'left',
    oddFooter: 'center',
    evenFooter: 'left',
    rule: false
  },
  launch: {
    oddHeader: 'left',
    evenHeader: 'right',
    oddFooter: 'right',
    evenFooter: 'right',
    rule: true
  },
  defense: {
    oddHeader: 'center',
    evenHeader: 'center',
    oddFooter: 'center',
    evenFooter: 'center',
    rule: true
  },
  civic: {
    oddHeader: 'left',
    evenHeader: 'left',
    oddFooter: 'right',
    evenFooter: 'left',
    rule: true
  },
  studio: {
    oddHeader: 'right',
    evenHeader: 'center',
    oddFooter: 'left',
    evenFooter: 'center',
    rule: false
  },
  plain: {
    oddHeader: 'center',
    evenHeader: 'right',
    oddFooter: 'center',
    evenFooter: 'right',
    rule: false
  }
};

function headerXml(spec, align, rule) {
  const border = rule
    ? `<w:pBdr><w:bottom w:val="single" w:sz="12" w:space="1" w:color="${spec.accent}"/></w:pBdr>`
    : '';
  return (
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<w:hdr xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">` +
    `<w:p><w:pPr><w:jc w:val="${align}"/>${border}</w:pPr>` +
    `<w:r><w:rPr><w:color w:val="${readableThemeText(spec.accent)}"/><w:sz w:val="18"/></w:rPr><w:t>${spec.name}</w:t></w:r></w:p></w:hdr>`
  );
}

function footerXml(spec, align) {
  return (
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<w:ftr xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">` +
    `<w:p><w:pPr><w:jc w:val="${align}"/></w:pPr>` +
    `<w:r><w:rPr><w:color w:val="${readableThemeText(spec.ink)}"/><w:sz w:val="18"/></w:rPr><w:fldChar w:fldCharType="begin"/></w:r>` +
    `<w:r><w:instrText xml:space="preserve"> PAGE </w:instrText></w:r>` +
    `<w:r><w:fldChar w:fldCharType="end"/></w:r></w:p></w:ftr>`
  );
}

function quoteStyle(id, spec) {
  const italic = id === 'briefing' || id === 'defense' || id === 'studio';
  const border = id === 'briefing' || id === 'civic';
  const indent = id === 'launch' ? 0 : id === 'defense' ? 720 : id === 'studio' ? 200 : 420;
  const color = id === 'launch' || id === 'studio' ? spec.accent : id === 'plain' ? '' : spec.ink;
  const borderColor = id === 'civic' ? spec.ink : spec.accent;
  const props = [
    indent > 0 ? `<w:ind w:left="${indent}"/>` : '',
    border
      ? `<w:pBdr><w:left w:val="single" w:sz="12" w:space="8" w:color="${borderColor}"/></w:pBdr>`
      : ''
  ].join('');
  return (
    `<w:style w:type="paragraph" w:styleId="Quote"><w:name w:val="Quote"/>` +
    (props === '' ? '' : `<w:pPr>${props}</w:pPr>`) +
    `<w:rPr>${italic ? '<w:i/>' : ''}${color === '' ? '' : `<w:color w:val="${color}"/>`}</w:rPr></w:style>`
  );
}

function wordTableStyle(id, spec) {
  const line = (name, value, size, color) =>
    `<w:${name} w:val="${value}" w:sz="${size}" w:space="0" w:color="${color}"/>`;
  const none = (name) => `<w:${name} w:val="nil"/>`;
  const grid = ['top', 'left', 'bottom', 'right', 'insideH', 'insideV']
    .map((name) => line(name, 'single', '4', spec.ink))
    .join('');
  const headerFill =
    `<w:tblStylePr w:type="firstRow"><w:rPr><w:b/><w:color w:val="${spec.paper}"/></w:rPr>` +
    `<w:tcPr><w:shd w:val="clear" w:color="auto" w:fill="${spec.accent}"/></w:tcPr></w:tblStylePr>`;
  const headerLine =
    `<w:tblStylePr w:type="firstRow"><w:rPr><w:b/></w:rPr><w:tcPr><w:tcBorders>` +
    `${line('bottom', 'single', '12', spec.accent)}</w:tcBorders></w:tcPr></w:tblStylePr>`;
  let borders = grid;
  let rows = headerFill;
  if (id === 'launch') {
    borders = `${line('top', 'single', '12', spec.accent)}${line('bottom', 'single', '12', spec.accent)}${['left', 'right', 'insideH', 'insideV'].map(none).join('')}`;
    rows = headerLine;
  } else if (id === 'plain') {
    borders = `${line('bottom', 'single', '4', spec.ink)}${['top', 'left', 'right', 'insideH', 'insideV'].map(none).join('')}`;
    rows = `<w:tblStylePr w:type="firstRow"><w:rPr><w:b/></w:rPr></w:tblStylePr>`;
  } else if (id === 'defense') {
    borders = `${line('top', 'single', '12', spec.ink)}${line('bottom', 'single', '12', spec.ink)}${['left', 'right', 'insideH', 'insideV'].map(none).join('')}`;
    rows = headerFill;
  } else if (id === 'studio') {
    borders = `${['top', 'left', 'bottom', 'right'].map((name) => line(name, 'single', '12', spec.accent)).join('')}${['insideH', 'insideV'].map(none).join('')}`;
  } else if (id === 'civic') {
    rows =
      headerFill +
      `<w:tblStylePr w:type="band1Horz"><w:tcPr><w:shd w:val="clear" w:color="auto" w:fill="${spec.paper}"/></w:tcPr></w:tblStylePr>`;
  }
  return `<w:style w:type="table" w:styleId="ThemeTable"><w:name w:val="Table"/><w:tblPr><w:tblBorders>${borders}</w:tblBorders></w:tblPr>${rows}</w:style>`;
}

function colsXml(page, count) {
  const usable = 11906 - page.left - page.right;
  if (count < 2)
    return `<w:cols w:num="1" w:space="720"><w:col w:w="${usable}" w:space="0"/></w:cols>`;
  const gap = 720;
  const first = Math.floor((usable - gap) / 2);
  const second = usable - gap - first;
  return `<w:cols w:num="2" w:space="${gap}"><w:col w:w="${first}" w:space="${gap}"/><w:col w:w="${second}" w:space="0"/></w:cols>`;
}

const pageSetup = {
  briefing: { top: 1440, right: 1800, bottom: 1440, left: 1800 },
  launch: { top: 1134, right: 1440, bottom: 1134, left: 1440 },
  defense: { top: 1701, right: 1985, bottom: 1701, left: 1985 },
  civic: { top: 1418, right: 1701, bottom: 1418, left: 1701 },
  studio: { top: 1134, right: 1134, bottom: 1134, left: 1701 },
  plain: { top: 1440, right: 1440, bottom: 1440, left: 1440 }
};

const typeScale = {
  briefing: { title: 56, subtitle: 28, h1: 32, h2: 26, h3: 24, body: 21, caption: 18 },
  launch: { title: 64, subtitle: 24, h1: 28, h2: 22, h3: 20, body: 18, caption: 16 },
  defense: { title: 52, subtitle: 32, h1: 36, h2: 28, h3: 26, body: 24, caption: 20 },
  civic: { title: 44, subtitle: 28, h1: 32, h2: 28, h3: 24, body: 21, caption: 18 },
  studio: { title: 72, subtitle: 28, h1: 36, h2: 28, h3: 24, body: 22, caption: 18 },
  plain: { title: 40, subtitle: 24, h1: 28, h2: 24, h3: 22, body: 20, caption: 18 }
};

function docx(id, spec) {
  const page = pageSetup[id];
  const bars = chrome[id];
  const coverCols = colsXml(page, 1);
  const bodyCols = colsXml(page, id === 'studio' ? 2 : 1);
  const list = listFormat[id];
  const scale = typeScale[id];
  const styles = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:docDefaults><w:rPrDefault><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial" w:eastAsia="PingFang SC" w:cs="Arial" w:asciiTheme="minorHAnsi" w:hAnsiTheme="minorHAnsi" w:eastAsiaTheme="minorEastAsia" w:cstheme="minorBidi" w:hint="eastAsia"/></w:rPr></w:rPrDefault></w:docDefaults>
  <w:style w:type="paragraph" w:styleId="Title"><w:name w:val="Title"/><w:rPr><w:sz w:val="${scale.title}"/><w:color w:val="${readableThemeText(spec.accent)}"/></w:rPr></w:style>
  <w:style w:type="paragraph" w:styleId="Subtitle"><w:name w:val="Subtitle"/><w:rPr><w:sz w:val="${scale.subtitle}"/><w:color w:val="${readableThemeText(spec.ink)}"/></w:rPr></w:style>
  <w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/><w:rPr><w:sz w:val="${scale.h1}"/><w:color w:val="${readableThemeText(spec.ink)}"/></w:rPr></w:style>
  <w:style w:type="paragraph" w:styleId="Heading2"><w:name w:val="heading 2"/><w:rPr><w:sz w:val="${scale.h2}"/></w:rPr></w:style>
  <w:style w:type="paragraph" w:styleId="Heading3"><w:name w:val="heading 3"/><w:rPr><w:sz w:val="${scale.h3}"/><w:color w:val="${readableThemeText(spec.ink)}"/></w:rPr></w:style>
  <w:style w:type="paragraph" w:styleId="Normal"><w:name w:val="Normal"/><w:rPr><w:sz w:val="${scale.body}"/></w:rPr></w:style>
  ${quoteStyle(id, spec)}
  <w:style w:type="paragraph" w:styleId="Caption"><w:name w:val="Caption"/><w:rPr><w:sz w:val="${scale.caption}"/><w:color w:val="${readableThemeText(spec.accent)}"/></w:rPr></w:style>
  <w:style w:type="paragraph" w:styleId="ListNumber"><w:name w:val="List Number"/><w:pPr><w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr></w:pPr><w:rPr><w:sz w:val="${scale.body}"/></w:rPr></w:style>
  ${wordTableStyle(id, spec)}
</w:styles>`;
  return zipFromParts({
    '[Content_Types].xml': utf8(
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/><Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/><Override PartName="/word/numbering.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.numbering+xml"/><Override PartName="/word/header1.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.header+xml"/><Override PartName="/word/header2.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.header+xml"/><Override PartName="/word/header3.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.header+xml"/><Override PartName="/word/footer1.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.footer+xml"/><Override PartName="/word/footer2.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.footer+xml"/><Override PartName="/word/footer3.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.footer+xml"/><Override PartName="/word/settings.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.settings+xml"/><Override PartName="/word/theme/theme1.xml" ContentType="application/vnd.openxmlformats-officedocument.theme+xml"/></Types>`
    ),
    '_rels/.rels': utf8(
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>`
    ),
    'word/document.xml': utf8(
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><w:body><w:p><w:pPr><w:pStyle w:val="Title"/></w:pPr><w:r><w:t>${spec.name}</w:t></w:r></w:p><w:p><w:pPr><w:pStyle w:val="Subtitle"/></w:pPr><w:r><w:t></w:t></w:r></w:p><w:p><w:pPr><w:pStyle w:val="Caption"/></w:pPr></w:p><w:p><w:pPr><w:sectPr><w:headerReference w:type="even" r:id="rIdThemeHeaderEven"/><w:headerReference w:type="default" r:id="rIdThemeHeader"/><w:headerReference w:type="first" r:id="rIdThemeHeaderFirst"/><w:footerReference w:type="even" r:id="rIdThemeFooterEven"/><w:footerReference w:type="default" r:id="rIdThemeFooter"/><w:footerReference w:type="first" r:id="rIdThemeFooterFirst"/><w:titlePg/><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="${page.top + 2160}" w:right="${page.right}" w:bottom="${page.bottom}" w:left="${page.left}" w:header="708" w:footer="708"/>${coverCols}</w:sectPr></w:pPr></w:p><w:sectPr><w:headerReference w:type="even" r:id="rIdThemeHeaderEven"/><w:headerReference w:type="default" r:id="rIdThemeHeader"/><w:footerReference w:type="even" r:id="rIdThemeFooterEven"/><w:footerReference w:type="default" r:id="rIdThemeFooter"/><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="${page.top}" w:right="${page.right}" w:bottom="${page.bottom}" w:left="${page.left}" w:header="708" w:footer="708"/>${bodyCols}</w:sectPr></w:body></w:document>`
    ),
    'word/_rels/document.xml.rels': utf8(
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/><Relationship Id="rIdThemeNumbering" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/numbering" Target="numbering.xml"/><Relationship Id="rIdThemeHeader" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/header" Target="header1.xml"/><Relationship Id="rIdThemeHeaderFirst" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/header" Target="header2.xml"/><Relationship Id="rIdThemeHeaderEven" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/header" Target="header3.xml"/><Relationship Id="rIdThemeFooter" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/footer" Target="footer1.xml"/><Relationship Id="rIdThemeFooterEven" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/footer" Target="footer3.xml"/><Relationship Id="rIdThemeFooterFirst" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/footer" Target="footer2.xml"/><Relationship Id="rIdThemeSettings" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/settings" Target="settings.xml"/><Relationship Id="rIdTheme" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/theme" Target="theme/theme1.xml"/></Relationships>`
    ),
    'word/header1.xml': utf8(headerXml(spec, bars.oddHeader, bars.rule)),
    'word/header2.xml': utf8(
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:hdr xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:p/></w:hdr>`
    ),
    'word/header3.xml': utf8(headerXml(spec, bars.evenHeader, bars.rule)),
    'word/settings.xml': utf8(
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:settings xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:evenAndOddHeaders/></w:settings>`
    ),
    'word/footer1.xml': utf8(footerXml(spec, bars.oddFooter)),
    'word/footer2.xml': utf8(
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:ftr xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:p/></w:ftr>`
    ),
    'word/footer3.xml': utf8(footerXml(spec, bars.evenFooter)),
    'word/numbering.xml': utf8(
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:numbering xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:abstractNum w:abstractNumId="0"><w:multiLevelType w:val="hybridMultilevel"/><w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="${list.fmt}"/><w:lvlText w:val="${list.text}"/><w:lvlJc w:val="left"/></w:lvl></w:abstractNum><w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num></w:numbering>`
    ),
    'word/styles.xml': utf8(readableDocxStyles(styles)),
    'word/theme/theme1.xml': utf8(themePart(spec))
  });
}

const sheetFormat = {
  briefing: { date: 'yyyy-mm-dd', number: '4', percent: '10', header: 'fill', total: 'line' },
  launch: { date: 'yyyy/mm/dd', number: '3', percent: '9', header: 'line', total: 'fill' },
  defense: { date: 'dd-mmm-yyyy', number: '2', percent: '10', header: 'fill', total: 'line' },
  civic: { date: 'yyyy-mm-dd', number: '3', percent: '9', header: 'fill', total: 'fill' },
  studio: { date: 'm/d', number: '4', percent: '10', header: 'line', total: 'line' },
  plain: { date: 'yyyy-mm-dd', number: '1', percent: '9', header: 'line', total: 'fill' }
};

function ruleXf(mode) {
  return mode === 'fill'
    ? 'numFmtId="0" fontId="1" fillId="2" borderId="0" applyFont="1" applyFill="1"'
    : 'numFmtId="0" fontId="1" fillId="0" borderId="1" applyFont="1" applyBorder="1"';
}

function ruleDxf(spec, mode) {
  const font = `<font><b/><color rgb="FF${spec.ink}"/></font>`;
  return mode === 'fill'
    ? `<dxf>${font}<fill><patternFill patternType="solid"><fgColor rgb="FF${spec.accent}"/></patternFill></fill></dxf>`
    : `<dxf>${font}<border><top style="thin"><color rgb="FF${spec.ink}"/></top></border></dxf>`;
}

function xlsx(id, spec) {
  const format = sheetFormat[id];
  const header = ruleXf(format.header);
  const total = ruleXf(format.total);
  return zipFromParts({
    '[Content_Types].xml': utf8(
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/><Override PartName="/xl/theme/theme1.xml" ContentType="application/vnd.openxmlformats-officedocument.theme+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>`
    ),
    '_rels/.rels': utf8(
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>`
    ),
    'xl/workbook.xml': utf8(
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="${spec.name}" sheetId="1" r:id="rId1"/></sheets></workbook>`
    ),
    'xl/_rels/workbook.xml.rels': utf8(
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/><Relationship Id="rIdTheme" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/theme" Target="theme/theme1.xml"/></Relationships>`
    ),
    'xl/styles.xml': utf8(
      recolorXlsxStyles(
        `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><numFmts count="1"><numFmt numFmtId="164" formatCode="${format.date}"/></numFmts><fonts count="2"><font><sz val="11"/><name val="PingFang SC"/><scheme val="minor"/></font><font><b/><color rgb="FF${spec.ink}"/><sz val="11"/><name val="PingFang SC"/><scheme val="minor"/></font></fonts><fills count="3"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill><fill><patternFill patternType="solid"><fgColor rgb="FF${spec.accent}"/></patternFill></fill></fills><borders count="2"><border/><border><top style="thin"><color rgb="FF${spec.ink}"/></top></border></borders><cellStyleXfs count="6"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/><xf ${header}/><xf ${total}/><xf numFmtId="${format.number}" fontId="0" fillId="0" borderId="0" applyNumberFormat="1"/><xf numFmtId="${format.percent}" fontId="0" fillId="0" borderId="0" applyNumberFormat="1"/><xf numFmtId="164" fontId="0" fillId="0" borderId="0" applyNumberFormat="1"/></cellStyleXfs><cellXfs count="7"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/><xf ${header} xfId="1"/><xf numFmtId="${format.number}" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/><xf ${total} xfId="2"/><xf numFmtId="${format.number}" fontId="0" fillId="0" borderId="0" xfId="3" applyNumberFormat="1"/><xf numFmtId="${format.percent}" fontId="0" fillId="0" borderId="0" xfId="4" applyNumberFormat="1"/><xf numFmtId="164" fontId="0" fillId="0" borderId="0" xfId="5" applyNumberFormat="1"/></cellXfs><cellStyles count="6"><cellStyle name="Normal" xfId="0" builtinId="0"/><cellStyle name="Header" xfId="1"/><cellStyle name="Total" xfId="2"/><cellStyle name="数字" xfId="3"/><cellStyle name="百分比" xfId="4"/><cellStyle name="日期" xfId="5"/></cellStyles><dxfs count="2">${ruleDxf(spec, format.header)}${ruleDxf(spec, format.total)}</dxfs><tableStyles count="1"><tableStyle name="ThemeTable" pivot="0" count="2"><tableStyleElement type="headerRow" dxfId="0"/><tableStyleElement type="totalRow" dxfId="1"/></tableStyle></tableStyles></styleSheet>`,
        spec
      )
    ),
    'xl/theme/theme1.xml': utf8(themePart(spec)),
    'xl/worksheets/sheet1.xml': utf8(
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData/></worksheet>`
    )
  });
}

const only = process.argv[2];
for (const id of OFFICE_THEME_IDS) {
  if (!only || only === 'pptx') writeFileSync(join(dir, `${id}.pptx`), officeThemePackage(id));
  if (!only || only === 'docx') writeFileSync(join(dir, `${id}.docx`), docx(id, OFFICE_THEMES[id]));
  if (!only || only === 'xlsx') writeFileSync(join(dir, `${id}.xlsx`), xlsx(id, OFFICE_THEMES[id]));
}
