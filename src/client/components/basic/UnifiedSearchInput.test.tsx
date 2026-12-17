import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { Form } from 'antd';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TableQueryForm } from '../advanced/DataTable';
import { UnifiedSearchInput } from './UnifiedSearchInput';

describe('UnifiedSearchInput', () => {
  beforeEach(() => {
    vi.stubGlobal(
      'matchMedia',
      vi.fn().mockImplementation((query: string) => ({
        matches: false,
        media: query,
        addListener: vi.fn(),
        removeListener: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn()
      }))
    );
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it('clears a mobile query without submitting the enclosing form', () => {
    const onChange = vi.fn();
    const onSubmit = vi.fn();
    render(
      <form onSubmit={onSubmit}>
        <UnifiedSearchInput
          presentation="mobile"
          placeholder="搜索项目"
          value="项目"
          onChange={onChange}
        />
      </form>
    );
    fireEvent.click(screen.getByRole('button', { name: '清空 搜索项目' }));
    expect(onChange).toHaveBeenCalledWith('');
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it('does not render an inert search button when no search action exists', () => {
    render(<UnifiedSearchInput searchLabel="搜索模型" />);

    expect(screen.queryByRole('button', { name: '搜索模型' })).toBeNull();
  });

  it('does not render an explicitly requested button without a search action', () => {
    render(<UnifiedSearchInput searchLabel="搜索模型" showSearchButton />);

    expect(screen.queryByRole('button', { name: '搜索模型' })).toBeNull();
  });

  it('renders a plain field without an individual search button when requested', () => {
    const onSearch = vi.fn();

    render(
      <UnifiedSearchInput
        showSearchButton={false}
        searchLabel="字段查询"
        value="trace-a"
        onSearch={onSearch}
      />
    );

    expect(screen.queryByRole('button', { name: '字段查询' })).toBeNull();
    fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Enter', code: 'Enter' });
    expect(onSearch).toHaveBeenCalledWith('trace-a');
  });

  it('keeps the standalone search action when a handler is provided', () => {
    const onSearch = vi.fn();

    render(<UnifiedSearchInput searchLabel="搜索模型" value="qwen" onSearch={onSearch} />);

    fireEvent.click(screen.getByRole('button', { name: '搜索模型' }));
    expect(onSearch).toHaveBeenCalledWith('qwen');
  });

  it('suppresses field-level actions inside the shared table query form', () => {
    function QueryFormFixture() {
      const [form] = Form.useForm<{ keyword?: string }>();
      return (
        <TableQueryForm
          form={form}
          initialValues={{ keyword: '' }}
          onFinish={() => undefined}
          onReset={() => undefined}
        >
          <Form.Item label="关键词" name="keyword">
            <UnifiedSearchInput searchLabel="字段查询" onSearch={() => form.submit()} />
          </Form.Item>
        </TableQueryForm>
      );
    }

    render(<QueryFormFixture />);

    expect(screen.queryByRole('button', { name: '字段查询' })).toBeNull();
    expect(screen.getByRole('button', { name: /查\s*询/ })).toBeTruthy();
  });
});

it('uses a single Ant field with disabled and error states and no inner wrapper', () => {
  const { container } = render(<UnifiedSearchInput disabled status="error" onSearch={vi.fn()} />);
  expect(container.querySelectorAll('.ant-input-affix-wrapper')).toHaveLength(1);
  expect(container.querySelector('.tm-search-input-field')).toBeNull();
  expect((screen.getByRole('textbox') as HTMLInputElement).disabled).toBe(true);
  cleanup();
});

it('does not submit while confirming an IME composition', () => {
  const search = vi.fn();
  render(<UnifiedSearchInput onSearch={search} />);
  fireEvent.keyDown(screen.getByRole('textbox'), {
    key: 'Enter',
    code: 'Enter',
    isComposing: true
  });
  expect(search).not.toHaveBeenCalled();
  cleanup();
});
