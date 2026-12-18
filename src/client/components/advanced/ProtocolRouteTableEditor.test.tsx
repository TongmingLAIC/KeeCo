import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { ProtocolRouteTableEditor } from './ProtocolRouteTableEditor';

afterEach(cleanup);

it.each(['table', 'article'])('opens a single strategy editor in the active %s', (role) => {
  const onChange = vi.fn();
  render(
    <ProtocolRouteTableEditor
      edges={[
        { ingressProtocol: 'openai.chat', upstreamProtocol: 'openai.chat', strategy: 'native' }
      ]}
      onChange={onChange}
    />
  );
  const view = within(screen.getByRole(role));
  fireEvent.click(view.getByRole('button', { name: '修改' }));
  expect(screen.getByRole('combobox')).toBe(view.getByRole('combobox'));
  fireEvent.click(view.getByRole('button', { name: '取消' }));
  expect(screen.queryByRole('combobox')).toBeNull();
  expect(onChange).not.toHaveBeenCalled();
});
