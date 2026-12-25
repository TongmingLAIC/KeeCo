import { cleanup, render } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import { FileTypeIcon } from './FileTypeIcon';

afterEach(cleanup);

it('uses the resource format even when its editable title has a different extension', () => {
  const { container, rerender } = render(<FileTypeIcon name="调研.pdf" extension="MARKDOWN" />);
  expect(container.querySelector('.file-type-icon')?.getAttribute('data-file-format')).toBe(
    'markdown'
  );
  rerender(<FileTypeIcon name="调研.pdf" extension="unsupported" />);
  expect(container.querySelector('.file-type-icon')?.getAttribute('data-file-format')).toBe(
    'unknown'
  );
});

it.each([
  ['报告.PDF', 'pdf'],
  ['报告.docx', 'word'],
  ['README.md', 'markdown'],
  ['数据.csv', 'csv'],
  ['数据.xlsx', 'sheet'],
  ['汇报.pptx', 'slides'],
  ['图形.svg', 'vector'],
  ['照片.png', 'image'],
  ['app.yaml', 'config'],
  ['package.json', 'json'],
  ['analysis.ipynb', 'notebook'],
  ['src/theme.css', 'style'],
  ['C:\\project\\index.tsx', 'code'],
  ['README', 'unknown'],
  ['pdf', 'unknown'],
  ['folder.pdf/README', 'unknown'],
  ['unknown.extension', 'unknown']
])('uses the designed file format for %s', (name, format) => {
  const { container } = render(<FileTypeIcon name={name} />);
  const icon = container.querySelector('.file-type-icon');
  expect(icon?.getAttribute('data-file-format')).toBe(format);
  expect(icon?.getAttribute('aria-hidden')).toBe('true');
  expect(icon?.getAttribute('fill')).toBe('none');
  expect(icon?.getAttribute('stroke')).toBe('currentColor');
  expect(icon?.querySelector('image')).toBeNull();
});

it('keeps folder identity independent of its name and switches artwork on expansion', () => {
  const { container, rerender } = render(<FileTypeIcon name="archive.zip" folder />);
  expect(container.querySelector('.file-type-icon')?.getAttribute('data-file-format')).toBe(
    'folder'
  );
  rerender(<FileTypeIcon name="archive.zip" folder expanded />);
  expect(container.querySelector('.file-type-icon')?.getAttribute('data-file-format')).toBe(
    'folder-open'
  );
  expect(container.querySelector('.file-type-icon')?.getAttribute('data-file-type')).toBe('folder');
});

it('uses trusted media type for renamed files and retains extension fallback for opaque attachments', () => {
  const { container, rerender } = render(
    <FileTypeIcon name="报告.txt" mediaType="application/pdf" size={24} />
  );
  expect(container.querySelector('[data-file-format="pdf"]')).not.toBeNull();
  expect(container.querySelector('svg')?.getAttribute('width')).toBe('24');
  rerender(<FileTypeIcon name="图表.svg" mediaType="application/octet-stream" size={48} />);
  expect(container.querySelector('[data-file-format="vector"]')).not.toBeNull();
  expect(container.querySelector('svg')?.getAttribute('width')).toBe('48');
  rerender(<FileTypeIcon name="资料" mediaType="application/pdf" folder />);
  expect(container.querySelector('[data-file-format="folder"]')).not.toBeNull();
});
