import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { ModelRealtimeAction } from './ModelRealtimeAction';

afterEach(() => vi.unstubAllGlobals());

it('waits for gateway readiness, sends JSON and binary frames and closes on unmount', () => {
  class Channel {
    static OPEN = 1;
    readyState = 1;
    send = vi.fn();
    close = vi.fn();
    onmessage?: (event: { data: string | ArrayBuffer }) => void;
    constructor(
      readonly url: URL,
      readonly protocol: string
    ) {
      channels.push(this);
    }
  }
  const channels: Channel[] = [];
  vi.stubGlobal('WebSocket', Channel);
  const view = render(<ModelRealtimeAction model="id&other" />);
  fireEvent.click(screen.getByRole('button', { name: '实时连接' }));
  expect(channels).toHaveLength(0);
  fireEvent.click(screen.getByRole('button', { name: /^连\s*接$/ }));
  const channel = channels[0]!;
  expect(channel.protocol).toBe('keeco.model.realtime.v1');
  expect(channel.url.pathname).toBe('/api/self/v1/gateway/realtime');
  expect(channel.url.searchParams.get('model')).toBe('id&other');
  expect(screen.queryByText('发送 JSON')).toBeNull();
  act(() => channel.onmessage!({ data: '{"type":"ready"}' }));
  const send = screen.getByRole('button', { name: '发送 JSON' });
  fireEvent.change(screen.getByLabelText('输入参数（JSON）'), { target: { value: '[]' } });
  fireEvent.click(send);
  expect(channel.send).not.toHaveBeenCalled();
  fireEvent.change(screen.getByLabelText('输入参数（JSON）'), {
    target: { value: '{"message":"test"}' }
  });
  fireEvent.click(send);
  expect(channel.send).toHaveBeenCalledWith('{"message":"test"}');
  const file = new File(['x'], 'data.bin');
  fireEvent.change(document.querySelector('input[type=file]')!, { target: { files: [file] } });
  expect(channel.send).toHaveBeenCalledWith(file);
  act(() => channel.onmessage!({ data: '{"reply":"hello"}' }));
  expect(screen.getByRole('log').textContent).toContain('hello');
  fireEvent.click(screen.getByRole('button', { name: '结束连接' }));
  expect(channel.send).toHaveBeenLastCalledWith('{"type":"finish"}');
  view.unmount();
  expect(channel.close).toHaveBeenCalledTimes(1);
});
