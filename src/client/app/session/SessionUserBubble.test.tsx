import { act, cleanup, render, screen } from '@testing-library/react';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { i18n } from '@keeco/shared/i18n';
import { readStyles } from '../../shared/test/readStyles';
import { TurnLiveStatus } from './LiveActivity';
import { initialSessionViewState } from './sessionReducer';
import { PendingFirstMessage } from './SessionUserBubble';

const sessionStyles = readStyles(resolve(__dirname, 'session.css'));
const statusNoticeStyles = readStyles(
  resolve(__dirname, '../../components/basic/StatusNotice.css')
);

afterEach(async () => {
  cleanup();
  await act(() => i18n.changeLanguage('zh-CN'));
});

describe('PendingFirstMessage', () => {
  it('renders the pending dot outside an inline loading status notice matching TurnLiveStatus', async () => {
    const { container } = render(<PendingFirstMessage text="hello?" />);

    expect(screen.getByText('hello?')).toBeTruthy();

    const liveRow = container.querySelector('.sess-live');
    expect(liveRow).toBeTruthy();
    expect(liveRow?.tagName).toBe('DIV');

    const dot = liveRow?.querySelector(':scope > .sess-live-dot');
    expect(dot).toBeTruthy();
    expect(dot?.getAttribute('aria-hidden')).toBe('true');

    const status = screen.getByRole('status');
    expect(status.parentElement).toBe(liveRow);
    expect(status.previousElementSibling).toBe(dot);
    expect(status.classList.contains('status-notice')).toBe(true);
    expect(status.classList.contains('status-notice--loading')).toBe(true);
    expect(status.classList.contains('status-notice--inline')).toBe(true);
    expect(status.classList.contains('sess-live-text')).toBe(true);
    expect(status.classList.contains('status-notice--info')).toBe(false);
    expect(status.getAttribute('aria-busy')).toBe('true');

    // The pulsing dot must not sit inside .status-notice-content where it overlaps the label.
    expect(status.querySelector('.sess-live-dot')).toBeNull();
    expect(status.querySelector('.state-icon--info')).toBeNull();
    expect(status.querySelector('.state-icon--loading')?.getAttribute('aria-hidden')).toBe('true');

    const label = status.querySelector('.status-notice-content > .sess-live-label');
    expect(label?.textContent).toBe('发送中');
    expect(status.textContent).toBe('发送中');

    await act(() => i18n.changeLanguage('en-US'));
    expect(label?.textContent).toBe('Sending');
    expect(status.textContent).toBe('Sending');
  });

  it('matches the live row structure of TurnLiveStatus', () => {
    const pending = render(<PendingFirstMessage text="hello?" />);
    const pendingRow = pending.container.querySelector('.sess-live');
    const live = render(
      <TurnLiveStatus live={{ kind: 'starting' }} state={initialSessionViewState} items={[]} />
    );
    const liveRow = live.container.querySelector('.sess-live');

    for (const row of [pendingRow, liveRow]) {
      const dot = row?.firstElementChild;
      const notice = dot?.nextElementSibling;
      expect(row?.tagName).toBe('DIV');
      expect(row?.className).toBe('sess-live');
      expect(dot?.className).toBe('sess-live-dot');
      expect(notice?.className).toBe(
        'status-notice status-notice--loading status-notice--inline sess-live-text'
      );
      expect(notice?.getAttribute('role')).toBe('status');
      expect(notice?.getAttribute('aria-busy')).toBe('true');
      expect(notice?.querySelector('.sess-live-label')).toBeTruthy();
    }
  });

  it('keeps flex gap separation, inline transparent notice reset, and centered spinner alignment in CSS', () => {
    expect(sessionStyles).toMatch(
      /\.sess-live\s*\{[^}]*display:\s*flex;[^}]*align-items:\s*center;[^}]*gap:\s*9px;/s
    );
    expect(sessionStyles).toMatch(
      /\.sess-live\s+\.sess-live-text\s*\{[^}]*display:\s*inline-flex;[^}]*align-items:\s*center;[^}]*gap:\s*8px;/s
    );
    expect(sessionStyles).toMatch(
      /\.sess-live\s+\.sess-live-text\s*>\s*\.state-icon\s*\{[^}]*margin-top:\s*0;/s
    );
    expect(statusNoticeStyles).toMatch(
      /\.status-notice--inline\s*\{[^}]*display:\s*inline-flex;[^}]*margin:\s*0;[^}]*padding:\s*0;[^}]*background:\s*transparent;/s
    );
  });
});
