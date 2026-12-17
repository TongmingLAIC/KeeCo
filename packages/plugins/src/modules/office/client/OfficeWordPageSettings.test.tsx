import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { selectOption } from '@keeco/shared/test/selectOption';
import { OfficeWordPageSettings } from './OfficeWordPageSettings';
import { OfficeWordTools } from './OfficeWordTools';
import { OfficeViewActive } from './officeViewState';
import type { OfficeSession } from './useOfficeSession';

const layout = {
  pageSize: 'A4',
  orientation: 'portrait' as const,
  widthPt: 595.28,
  heightPt: 841.89,
  marginTopPt: 72,
  marginBottomPt: 72,
  marginLeftPt: 90,
  marginRightPt: 90
};
const number = (label: string) =>
  Number((screen.getByRole('spinbutton', { name: label }) as HTMLInputElement).value);
afterEach(cleanup);

it('converts display units without changing the physical margin or applying a document change', async () => {
  const close = vi.fn();
  render(<OfficeWordPageSettings layout={layout} onClose={close} />);
  expect(number('上')).toBe(2.54);
  await selectOption(screen.getByRole('combobox', { name: '上单位' }), '英寸');
  expect(number('上')).toBe(1);
  await selectOption(screen.getByRole('combobox', { name: '上单位' }), '毫米');
  expect(number('上')).toBe(25.4);
  await selectOption(screen.getByRole('combobox', { name: '上单位' }), '磅');
  expect(number('上')).toBe(72);
  expect((screen.getByRole('button', { name: '确定' }) as HTMLButtonElement).disabled).toBe(true);
  fireEvent.click(screen.getByRole('button', { name: '取消' }));
  expect(close).toHaveBeenCalledTimes(1);
});

it('retains drafts between categories and updates dimensions for paper and orientation previews', async () => {
  render(<OfficeWordPageSettings layout={layout} onClose={() => {}} />);
  fireEvent.change(screen.getByRole('spinbutton', { name: '上' }), { target: { value: '3' } });
  fireEvent.click(screen.getByText('纸张', { exact: true }));
  await selectOption(screen.getByRole('combobox', { name: '纸张大小' }), 'A3');
  expect(number('宽度')).toBe(29.7);
  expect(number('高度')).toBe(41.99);
  fireEvent.click(screen.getByRole('button', { name: '横向' }));
  expect(number('宽度')).toBe(41.99);
  expect(number('高度')).toBe(29.7);
  expect(screen.getByRole('button', { name: '横向' }).getAttribute('aria-pressed')).toBe('true');
  fireEvent.click(screen.getByText('布局', { exact: true }));
  fireEvent.click(screen.getByRole('checkbox', { name: '首页不同' }));
  fireEvent.click(screen.getByText('页边距', { exact: true }));
  expect(number('上')).toBe(3);
  fireEvent.click(screen.getByText('布局', { exact: true }));
  expect((screen.getByRole('checkbox', { name: '首页不同' }) as HTMLInputElement).checked).toBe(
    true
  );
});

it('applies the drafted size, orientation and margins through setPageLayout when a document is open', async () => {
  const run = vi.fn().mockResolvedValue(true),
    stage = vi.fn();
  const session = {
    document: { documentId: 'word', result: { inspect: { blocks: [], pageLayout: layout } } },
    values: {},
    staged: {},
    run,
    stage
  } as unknown as OfficeSession;
  const close = vi.fn();
  render(<OfficeWordPageSettings layout={layout} session={session} onClose={close} />);
  fireEvent.change(screen.getByRole('spinbutton', { name: '上' }), { target: { value: '3' } });
  fireEvent.click(screen.getByRole('button', { name: '确定' }));
  await waitFor(() => expect(close).toHaveBeenCalledTimes(1));
  expect(run).toHaveBeenCalledTimes(1);
  const [kind, payload] = run.mock.calls[0] as [string, { commands: unknown[] }];
  expect(kind).toBe('transact');
  expect(payload.commands).toHaveLength(1);
  const command = payload.commands[0] as {
    type: string;
    pageLayout: Record<string, number | string>;
  };
  expect(command.type).toBe('setPageLayout');
  expect(command.pageLayout.pageSize).toBe('A4');
  expect(command.pageLayout.orientation).toBe('portrait');
  expect(command.pageLayout.marginTopPt).toBeCloseTo(85.04, 2);
  expect(command.pageLayout.marginBottomPt).toBeCloseTo(72, 2);
  expect(command.pageLayout.marginLeftPt).toBeCloseTo(90, 2);
  expect(command.pageLayout.marginRightPt).toBeCloseTo(90, 2);
  expect(stage).not.toHaveBeenCalled();
});

it('reads the saved header/footer distance and first-page header flag and sends them back', async () => {
  const saved = { ...layout, headerDistancePt: 36, footerDistancePt: 54, differentFirstPage: true };
  const run = vi.fn().mockResolvedValue(true),
    stage = vi.fn();
  const session = {
    document: { documentId: 'word', result: { inspect: { blocks: [], pageLayout: saved } } },
    values: {},
    staged: {},
    run,
    stage
  } as unknown as OfficeSession;
  render(<OfficeWordPageSettings layout={saved} session={session} onClose={() => {}} />);
  fireEvent.click(screen.getByText('布局', { exact: true }));
  expect(number('页眉')).toBeCloseTo(1.27, 1);
  expect(number('页脚')).toBeCloseTo(1.905, 1);
  expect((screen.getByRole('checkbox', { name: '首页不同' }) as HTMLInputElement).checked).toBe(
    true
  );
  fireEvent.click(screen.getByRole('button', { name: '确定' }));
  await waitFor(() => expect(run).toHaveBeenCalledTimes(1));
  const [, payload] = run.mock.calls[0] as [string, { commands: unknown[] }];
  const command = payload.commands[0] as { pageLayout: Record<string, unknown> };
  expect(command.pageLayout.headerDistancePt).toBeCloseTo(36, 1);
  expect(command.pageLayout.footerDistancePt).toBeCloseTo(54, 1);
  expect(command.pageLayout.differentFirstPage).toBe(true);
});

it('defaults the header/footer distance to Word 0.5 inch when the section has none', async () => {
  const run = vi.fn().mockResolvedValue(true);
  const session = { run } as unknown as OfficeSession;
  render(<OfficeWordPageSettings layout={layout} session={session} onClose={() => {}} />);
  fireEvent.click(screen.getByRole('button', { name: '确定' }));
  await waitFor(() => expect(run).toHaveBeenCalledTimes(1));
  const command = run.mock.calls[0][1].commands[0];
  expect(command.pageLayout.headerDistancePt).toBeCloseTo(36, 1);
  expect(command.pageLayout.footerDistancePt).toBeCloseTo(36, 1);
  expect(command.pageLayout.differentFirstPage).toBe(false);
});

it('sends explicit page dimensions for paper presets the engine has no name for', async () => {
  const run = vi.fn().mockResolvedValue(true),
    stage = vi.fn();
  const session = {
    document: { documentId: 'word', result: { inspect: { blocks: [], pageLayout: layout } } },
    values: {},
    staged: {},
    run,
    stage
  } as unknown as OfficeSession;
  render(<OfficeWordPageSettings layout={layout} session={session} onClose={() => {}} />);
  fireEvent.click(screen.getByText('纸张', { exact: true }));
  await selectOption(screen.getByRole('combobox', { name: '纸张大小' }), 'A3');
  fireEvent.click(screen.getByRole('button', { name: '确定' }));
  await waitFor(() => expect(run).toHaveBeenCalledTimes(1));
  const [, payload] = run.mock.calls[0] as [string, { commands: unknown[] }];
  const command = payload.commands[0] as { pageLayout: Record<string, unknown> };
  expect(command.pageLayout.pageSize).toBeUndefined();
  expect(command.pageLayout.widthPt).toBeCloseTo(29.7 / (2.54 / 72), 2);
  expect(command.pageLayout.heightPt).toBeCloseTo(41.99 / (2.54 / 72), 2);
  expect(command.pageLayout.orientation).toBe('portrait');
  expect(command.pageLayout.columns).toBe(1);
});

it('preserves custom dimensions close to A4', async () => {
  const run = vi.fn().mockResolvedValue(true);
  const session = { run } as unknown as OfficeSession;
  render(<OfficeWordPageSettings layout={layout} session={session} onClose={() => {}} />);
  fireEvent.click(screen.getByText('纸张', { exact: true }));
  fireEvent.change(screen.getByRole('spinbutton', { name: '宽度' }), {
    target: { value: '21.1' }
  });
  fireEvent.click(screen.getByRole('button', { name: '确定' }));
  await waitFor(() => expect(run).toHaveBeenCalledTimes(1));
  const command = run.mock.calls[0][1].commands[0];
  expect(command.pageLayout.pageSize).toBeUndefined();
  expect(command.pageLayout.widthPt).toBeCloseTo(21.1 / (2.54 / 72), 5);
  expect(command.pageLayout.heightPt).toBeCloseTo(layout.heightPt, 5);
});

it.each(['纵向', '横向'])('recognizes saved A3 paper when reopened in %s', async (orientation) => {
  // The engine names only A4/Letter and stores other sizes in 0.05 pt increments.
  const saved = {
    ...layout,
    pageSize: 'custom',
    orientation: orientation === '纵向' ? ('portrait' as const) : ('landscape' as const),
    widthPt: orientation === '纵向' ? 841.9 : 1190.25,
    heightPt: orientation === '纵向' ? 1190.25 : 841.9
  };
  const run = vi.fn().mockResolvedValue(true);
  const session = { run } as unknown as OfficeSession;
  const { unmount } = render(
    <OfficeWordPageSettings layout={layout} session={session} onClose={() => {}} />
  );
  fireEvent.click(screen.getByText('纸张', { exact: true }));
  await selectOption(screen.getByRole('combobox', { name: '纸张大小' }), 'A3');
  fireEvent.click(screen.getByRole('button', { name: orientation }));
  fireEvent.click(screen.getByRole('button', { name: '确定' }));
  await waitFor(() => expect(run).toHaveBeenCalledTimes(1));
  const command = run.mock.calls[0][1].commands[0];
  expect(command.pageLayout.widthPt).toBeCloseTo(saved.widthPt, 0);
  expect(command.pageLayout.heightPt).toBeCloseTo(saved.heightPt, 0);
  unmount();
  render(<OfficeWordPageSettings layout={saved} session={session} onClose={() => {}} />);
  fireEvent.click(screen.getByText('纸张', { exact: true }));
  expect(
    within(screen.getByRole('combobox', { name: '纸张大小' }).parentElement!).getByText('A3')
  ).toBeTruthy();
});

it('labels unmatched saved dimensions as 自定义 without snapping to A4', () => {
  render(
    <OfficeWordPageSettings
      layout={{ ...layout, pageSize: 'custom', widthPt: 21.1 / (2.54 / 72) }}
      onClose={() => {}}
    />
  );
  fireEvent.click(screen.getByText('纸张', { exact: true }));
  expect(
    within(screen.getByRole('combobox', { name: '纸张大小' }).parentElement!).getByText('自定义')
  ).toBeTruthy();
  expect(number('宽度')).toBe(21.1);
});

it('keeps near-A4 custom sizes, syncs landscape custom dimensions, and normalizes 55.88 cm', async () => {
  const run = vi.fn().mockResolvedValue(true),
    stage = vi.fn();
  const session = {
    document: { documentId: 'word', result: { inspect: { blocks: [], pageLayout: layout } } },
    values: {},
    staged: {},
    run,
    stage
  } as unknown as OfficeSession;
  const close = vi.fn();
  const { unmount } = render(
    <OfficeWordPageSettings layout={layout} session={session} onClose={close} />
  );
  fireEvent.click(screen.getByText('纸张', { exact: true }));
  fireEvent.change(screen.getByRole('spinbutton', { name: '宽度' }), { target: { value: '21.1' } });
  fireEvent.change(screen.getByRole('spinbutton', { name: '高度' }), { target: { value: '29.6' } });
  fireEvent.click(screen.getByRole('button', { name: '确定' }));
  await waitFor(() => expect(close).toHaveBeenCalledTimes(1));
  const [, nearPayload] = run.mock.calls[0] as [string, { commands: unknown[] }];
  const nearCommand = nearPayload.commands[0] as { pageLayout: Record<string, unknown> };
  expect(nearCommand.pageLayout.pageSize).toBeUndefined();
  expect(nearCommand.pageLayout.widthPt).toBeCloseTo(21.1 / (2.54 / 72), 2);
  expect(nearCommand.pageLayout.heightPt).toBeCloseTo(29.6 / (2.54 / 72), 2);
  expect(nearCommand.pageLayout.orientation).toBe('portrait');
  unmount();

  run.mockClear();
  close.mockClear();
  render(<OfficeWordPageSettings layout={layout} session={session} onClose={close} />);
  fireEvent.click(screen.getByText('纸张', { exact: true }));
  fireEvent.change(screen.getByRole('spinbutton', { name: '宽度' }), {
    target: { value: '55.88' }
  });
  fireEvent.change(screen.getByRole('spinbutton', { name: '高度' }), { target: { value: '20' } });
  expect(screen.getByRole('button', { name: '横向' }).getAttribute('aria-pressed')).toBe('true');
  fireEvent.click(screen.getByRole('button', { name: '确定' }));
  await waitFor(() => expect(close).toHaveBeenCalledTimes(1));
  const [, widePayload] = run.mock.calls[0] as [string, { commands: unknown[] }];
  const wideCommand = widePayload.commands[0] as { pageLayout: Record<string, unknown> };
  expect(wideCommand.pageLayout.pageSize).toBeUndefined();
  expect(wideCommand.pageLayout.widthPt).toBe(1584);
  expect(wideCommand.pageLayout.heightPt).toBeCloseTo(20 / (2.54 / 72), 2);
  expect(wideCommand.pageLayout.orientation).toBe('landscape');
});

it('reopens custom paper sizes without raw custom label and keeps draft open on error', async () => {
  const a3CustomLayout = {
    ...layout,
    pageSize: 'custom',
    widthPt: 841.9,
    heightPt: 1190.25
  };
  const { unmount } = render(<OfficeWordPageSettings layout={a3CustomLayout} onClose={() => {}} />);
  fireEvent.click(screen.getByText('纸张', { exact: true }));
  expect(screen.getByText('A3')).toBeTruthy();
  expect(screen.queryByText('custom')).toBeNull();
  unmount();

  const run = vi.fn().mockResolvedValue(false),
    stage = vi.fn();
  const session = {
    document: { documentId: 'word', result: { inspect: { blocks: [], pageLayout: layout } } },
    values: {},
    staged: {},
    run,
    stage
  } as unknown as OfficeSession;
  const close = vi.fn();
  const arbitraryCustomLayout = { ...layout, pageSize: 'custom', widthPt: 700, heightPt: 900 };
  render(
    <OfficeWordPageSettings layout={arbitraryCustomLayout} session={session} onClose={close} />
  );
  fireEvent.click(screen.getByText('纸张', { exact: true }));
  expect(screen.getByText('自定义')).toBeTruthy();
  expect(screen.queryByText('custom')).toBeNull();
  const widthInput = screen.getByRole('spinbutton', { name: '宽度' });
  // Out-of-range input (60 cm > 55.88 cm / 1584 pt) stays un-clamped on blur and shows range error.
  fireEvent.change(widthInput, { target: { value: '60' } });
  fireEvent.blur(widthInput);
  expect((widthInput as HTMLInputElement).value).toBe('60.00');
  fireEvent.click(screen.getByRole('button', { name: '确定' }));
  expect(screen.getByRole('alert')).toBeTruthy();
  expect(run).not.toHaveBeenCalled();
  expect(close).not.toHaveBeenCalled();

  // Within [0.26, 55.88] cm, but narrower than default margins + 36 pt content area.
  fireEvent.change(widthInput, { target: { value: '1' } });
  fireEvent.click(screen.getByRole('button', { name: '确定' }));
  expect(screen.getByRole('alert')).toBeTruthy();
  expect(run).not.toHaveBeenCalled();
  expect(close).not.toHaveBeenCalled();

  fireEvent.change(widthInput, { target: { value: '25' } });
  fireEvent.click(screen.getByRole('button', { name: '确定' }));
  await waitFor(() => expect(run).toHaveBeenCalledTimes(1));
  expect(await screen.findByRole('alert')).toBeTruthy();
  expect(close).not.toHaveBeenCalled();

  run.mockRejectedValueOnce(new Error('network down'));
  fireEvent.click(screen.getByRole('button', { name: '确定' }));
  await waitFor(() => expect(run).toHaveBeenCalledTimes(2));
  expect((screen.getByRole('button', { name: '确定' }) as HTMLButtonElement).disabled).toBe(false);
  expect(close).not.toHaveBeenCalled();
});

it('keeps preset on precision blur normalization, avoids mislabeling near-preset custom sizes, and locks while uncertain', async () => {
  const run = vi.fn().mockResolvedValue(true),
    stage = vi.fn();
  const close = vi.fn();
  const session = {
    document: { documentId: 'word', result: { inspect: { blocks: [], pageLayout: layout } } },
    values: {},
    staged: {},
    run,
    stage
  } as unknown as OfficeSession;
  const { unmount } = render(
    <OfficeWordPageSettings layout={layout} session={session} onClose={close} />
  );
  fireEvent.click(screen.getByText('纸张', { exact: true }));
  await selectOption(screen.getByRole('combobox', { name: '宽度单位' }), '英寸');
  const widthInput = screen.getByRole('spinbutton', { name: '宽度' });
  fireEvent.blur(widthInput);
  fireEvent.click(screen.getByRole('button', { name: '确定' }));
  await waitFor(() => expect(close).toHaveBeenCalledTimes(1));
  const [, blurPayload] = run.mock.calls[0] as [string, { commands: unknown[] }];
  expect(
    (blurPayload.commands[0] as { pageLayout: { pageSize?: string } }).pageLayout.pageSize
  ).toBe('A4');
  unmount();

  const nearPresetCustom = {
    ...layout,
    pageSize: 'custom',
    widthPt: 18.42 / (2.54 / 72),
    heightPt: 26.02 / (2.54 / 72)
  };
  const uncertainRun = vi.fn();
  const uncertainSession = {
    ...session,
    uncertain: true,
    run: uncertainRun
  } as unknown as OfficeSession;
  const { rerender, unmount: unmountUncertain } = render(
    <OfficeWordPageSettings
      layout={nearPresetCustom}
      session={uncertainSession}
      onClose={() => {}}
    />
  );
  fireEvent.click(screen.getByText('纸张', { exact: true }));
  expect(screen.getByText('自定义')).toBeTruthy();
  expect(screen.queryByText('16开')).toBeNull();
  const confirmButton = screen.getByRole('button', { name: '确定' }) as HTMLButtonElement;
  expect(confirmButton.disabled).toBe(true);
  fireEvent.click(confirmButton);
  expect(uncertainRun).not.toHaveBeenCalled();

  // Uncertain guidance remains visible even after a failed save sets submitError.
  const failingSession = {
    ...session,
    uncertain: false,
    run: vi.fn().mockResolvedValue(false)
  } as unknown as OfficeSession;
  rerender(
    <OfficeWordPageSettings layout={nearPresetCustom} session={failingSession} onClose={() => {}} />
  );
  fireEvent.click(screen.getByRole('button', { name: '确定' }));
  expect(await screen.findByRole('alert')).toBeTruthy();
  rerender(
    <OfficeWordPageSettings
      layout={nearPresetCustom}
      session={{ ...failingSession, uncertain: true } as unknown as OfficeSession}
      onClose={() => {}}
    />
  );
  expect(screen.getByRole('alert')).toBeTruthy();
  expect(screen.getByText('暂未能确认保存结果，请先在工具栏确认或刷新')).toBeTruthy();
  unmountUncertain();

  // Margin-only edit on an imported >1584 pt document omits dimensions and succeeds.
  const importedWideRun = vi.fn().mockResolvedValue(true);
  const importedWideClose = vi.fn();
  render(
    <OfficeWordPageSettings
      layout={{ ...layout, pageSize: 'custom', widthPt: 1800, heightPt: 2000 }}
      session={{ ...session, run: importedWideRun } as unknown as OfficeSession}
      onClose={importedWideClose}
    />
  );
  fireEvent.change(screen.getByRole('spinbutton', { name: '上' }), { target: { value: '2' } });
  fireEvent.click(screen.getByRole('button', { name: '确定' }));
  await waitFor(() => expect(importedWideClose).toHaveBeenCalledTimes(1));
  const [, wideEditPayload] = importedWideRun.mock.calls[0] as [string, { commands: unknown[] }];
  const wideEditPageLayout = (
    wideEditPayload.commands[0] as { pageLayout: Record<string, unknown> }
  ).pageLayout;
  expect(wideEditPageLayout.pageSize).toBeUndefined();
  expect(wideEditPageLayout.widthPt).toBeUndefined();
  expect(wideEditPageLayout.heightPt).toBeUndefined();
  expect(wideEditPageLayout.marginTopPt).toBeCloseTo(2 / (2.54 / 72), 2);
});

it('adds a binding gutter from the page menu', async () => {
  const run = vi.fn().mockResolvedValue(true);
  const view = (gutterPt?: number) => (
    <OfficeViewActive.Provider value={true}>
      <OfficeWordTools
        session={
          {
            document: {
              documentId: 'word',
              result: { inspect: { blocks: [], pageLayout: { ...layout, gutterPt } } }
            },
            values: {},
            staged: {},
            run,
            stage: vi.fn()
          } as unknown as OfficeSession
        }
        expanded={false}
        onFocusBlock={() => {}}
      />
    </OfficeViewActive.Provider>
  );
  const { unmount } = render(view());
  fireEvent.click(screen.getByRole('button', { name: '菜单' }));
  fireEvent.mouseEnter(await screen.findByRole('menuitem', { name: /^页面/ }));
  fireEvent.mouseEnter(await screen.findByRole('menuitem', { name: /装订线/ }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '72 磅' }));
  expect(run).toHaveBeenCalledTimes(1);
  const [, payload] = run.mock.calls[0] as [string, { commands: unknown[] }];
  expect(payload.commands[0]).toMatchObject({
    type: 'setPageLayout',
    pageLayout: { gutterPt: 72 }
  });
  unmount();

  run.mockClear();
  render(view(72));
  fireEvent.click(screen.getByRole('button', { name: '菜单' }));
  fireEvent.mouseEnter(await screen.findByRole('menuitem', { name: /^页面/ }));
  fireEvent.mouseEnter(await screen.findByRole('menuitem', { name: /装订线/ }));
  expect(await screen.findByRole('menuitem', { name: '✓ 72 磅' })).toBeTruthy();
  fireEvent.click(await screen.findByRole('menuitem', { name: '无' }));
  expect(run).toHaveBeenCalledTimes(1);
  const [, clearPayload] = run.mock.calls[0] as [string, { commands: unknown[] }];
  expect(clearPayload.commands[0]).toMatchObject({
    type: 'setPageLayout',
    pageLayout: { gutterPt: 0 }
  });
});

it('picks the section page-number format from the page menu', async () => {
  const run = vi.fn().mockResolvedValue(true);
  const view = (pageNumberFormat?: 'upperRoman') => (
    <OfficeViewActive.Provider value={true}>
      <OfficeWordTools
        session={
          {
            document: {
              documentId: 'word',
              result: { inspect: { blocks: [], pageLayout: { ...layout, pageNumberFormat } } }
            },
            values: {},
            staged: {},
            run,
            stage: vi.fn()
          } as unknown as OfficeSession
        }
        expanded={false}
        onFocusBlock={() => {}}
      />
    </OfficeViewActive.Provider>
  );
  const { unmount } = render(view());
  fireEvent.click(screen.getByRole('button', { name: '菜单' }));
  fireEvent.mouseEnter(await screen.findByRole('menuitem', { name: /^页面/ }));
  fireEvent.mouseEnter(await screen.findByRole('menuitem', { name: /页码格式/ }));
  fireEvent.click(await screen.findByRole('menuitem', { name: 'I, II, III' }));
  expect(run).toHaveBeenCalledTimes(1);
  const [, payload] = run.mock.calls[0] as [string, { commands: unknown[] }];
  expect(payload.commands[0]).toMatchObject({
    type: 'setPageLayout',
    pageLayout: { pageNumberFormat: 'upperRoman' }
  });
  unmount();

  run.mockClear();
  render(view('upperRoman'));
  fireEvent.click(screen.getByRole('button', { name: '菜单' }));
  fireEvent.mouseEnter(await screen.findByRole('menuitem', { name: /^页面/ }));
  fireEvent.mouseEnter(await screen.findByRole('menuitem', { name: /页码格式/ }));
  expect(await screen.findByRole('menuitem', { name: '✓ I, II, III' })).toBeTruthy();
});

it('turns section line numbering on and off from the page menu', async () => {
  const run = vi.fn().mockResolvedValue(true);
  const view = (lineNumbers?: boolean, lineNumberRestart?: 'newPage' | 'continuous') => (
    <OfficeViewActive.Provider value={true}>
      <OfficeWordTools
        session={
          {
            document: {
              documentId: 'word',
              result: {
                inspect: {
                  blocks: [],
                  pageLayout: { ...layout, lineNumbers, lineNumberRestart }
                }
              }
            },
            values: {},
            staged: {},
            run,
            stage: vi.fn()
          } as unknown as OfficeSession
        }
        expanded={false}
        onFocusBlock={() => {}}
      />
    </OfficeViewActive.Provider>
  );
  const { unmount } = render(view());
  fireEvent.click(screen.getByRole('button', { name: '菜单' }));
  fireEvent.mouseEnter(await screen.findByRole('menuitem', { name: /^页面/ }));
  fireEvent.mouseEnter(await screen.findByRole('menuitem', { name: /行号/ }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '连续编号' }));
  expect(run).toHaveBeenCalledTimes(1);
  const [, payload] = run.mock.calls[0] as [string, { commands: unknown[] }];
  expect(payload.commands[0]).toMatchObject({
    type: 'setPageLayout',
    pageLayout: { lineNumbers: true, lineNumberRestart: 'continuous' }
  });
  unmount();

  run.mockClear();
  render(view(true, 'continuous'));
  fireEvent.click(screen.getByRole('button', { name: '菜单' }));
  fireEvent.mouseEnter(await screen.findByRole('menuitem', { name: /^页面/ }));
  fireEvent.mouseEnter(await screen.findByRole('menuitem', { name: /行号/ }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '无行号' }));
  expect(run).toHaveBeenCalledTimes(1);
  const [, clearPayload] = run.mock.calls[0] as [string, { commands: unknown[] }];
  expect(clearPayload.commands[0]).toMatchObject({
    type: 'setPageLayout',
    pageLayout: { lineNumbers: false }
  });
});

it('frames and clears the page border from the page menu', async () => {
  const run = vi.fn().mockResolvedValue(true);
  const view = (pageBorder?: 'box') => (
    <OfficeViewActive.Provider value={true}>
      <OfficeWordTools
        session={
          {
            document: {
              documentId: 'word',
              result: { inspect: { blocks: [], pageLayout: { ...layout, pageBorder } } }
            },
            values: {},
            staged: {},
            run,
            stage: vi.fn()
          } as unknown as OfficeSession
        }
        expanded={false}
        onFocusBlock={() => {}}
      />
    </OfficeViewActive.Provider>
  );
  const { unmount } = render(view());
  fireEvent.click(screen.getByRole('button', { name: '菜单' }));
  fireEvent.mouseEnter(await screen.findByRole('menuitem', { name: /^页面/ }));
  fireEvent.mouseEnter(await screen.findByRole('menuitem', { name: /页面边框/ }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '方框' }));
  expect(run).toHaveBeenCalledTimes(1);
  const [, payload] = run.mock.calls[0] as [string, { commands: unknown[] }];
  expect(payload.commands[0]).toMatchObject({
    type: 'setPageLayout',
    pageLayout: { pageBorder: 'box' }
  });
  unmount();

  run.mockClear();
  render(view('box'));
  fireEvent.click(screen.getByRole('button', { name: '菜单' }));
  fireEvent.mouseEnter(await screen.findByRole('menuitem', { name: /^页面/ }));
  fireEvent.mouseEnter(await screen.findByRole('menuitem', { name: /页面边框/ }));
  expect(await screen.findByRole('menuitem', { name: '✓ 方框' })).toBeTruthy();
  fireEvent.click(await screen.findByRole('menuitem', { name: '无边框' }));
  expect(run).toHaveBeenCalledTimes(1);
  const [, clearPayload] = run.mock.calls[0] as [string, { commands: unknown[] }];
  expect(clearPayload.commands[0]).toMatchObject({
    type: 'setPageLayout',
    pageLayout: { pageBorder: 'none' }
  });
});

it('centres the section body vertically from the page menu', async () => {
  const run = vi.fn().mockResolvedValue(true);
  const view = (pageVerticalAlign?: 'center') => (
    <OfficeViewActive.Provider value={true}>
      <OfficeWordTools
        session={
          {
            document: {
              documentId: 'word',
              result: { inspect: { blocks: [], pageLayout: { ...layout, pageVerticalAlign } } }
            },
            values: {},
            staged: {},
            run,
            stage: vi.fn()
          } as unknown as OfficeSession
        }
        expanded={false}
        onFocusBlock={() => {}}
      />
    </OfficeViewActive.Provider>
  );
  const { unmount } = render(view());
  fireEvent.click(screen.getByRole('button', { name: '菜单' }));
  fireEvent.mouseEnter(await screen.findByRole('menuitem', { name: /^页面/ }));
  fireEvent.mouseEnter(await screen.findByRole('menuitem', { name: /垂直对齐/ }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '居中对齐' }));
  expect(run).toHaveBeenCalledTimes(1);
  const [, payload] = run.mock.calls[0] as [string, { commands: unknown[] }];
  expect(payload.commands[0]).toMatchObject({
    type: 'setPageLayout',
    pageLayout: { pageVerticalAlign: 'center' }
  });
  unmount();

  run.mockClear();
  render(view('center'));
  fireEvent.click(screen.getByRole('button', { name: '菜单' }));
  fireEvent.mouseEnter(await screen.findByRole('menuitem', { name: /^页面/ }));
  fireEvent.mouseEnter(await screen.findByRole('menuitem', { name: /垂直对齐/ }));
  expect(await screen.findByRole('menuitem', { name: '✓ 居中对齐' })).toBeTruthy();
});

it('sets and clears the document page background from the page menu', async () => {
  const run = vi.fn().mockResolvedValue(true);
  const session = {
    document: {
      documentId: 'word',
      result: { inspect: { blocks: [], pageLayout: layout, documentBackground: '#E2EFDA' } }
    },
    values: {},
    staged: {},
    run,
    stage: vi.fn()
  } as unknown as OfficeSession;
  const view = (background?: string) => (
    <OfficeViewActive.Provider value={true}>
      <OfficeWordTools
        session={
          {
            ...session,
            document: {
              documentId: 'word',
              result: {
                inspect: { blocks: [], pageLayout: layout, documentBackground: background }
              }
            }
          } as unknown as OfficeSession
        }
        expanded={false}
        onFocusBlock={() => {}}
      />
    </OfficeViewActive.Provider>
  );
  const { unmount } = render(view('#E2EFDA'));
  fireEvent.click(screen.getByRole('button', { name: '菜单' }));
  fireEvent.mouseEnter(await screen.findByRole('menuitem', { name: /^页面/ }));
  fireEvent.mouseEnter(await screen.findByRole('menuitem', { name: /页面颜色/ }));
  expect(await screen.findByRole('menuitem', { name: '✓ 浅绿' })).toBeTruthy();
  fireEvent.click(await screen.findByRole('menuitem', { name: '浅蓝' }));
  expect(run).toHaveBeenCalledTimes(1);
  const [, payload] = run.mock.calls[0] as [string, { commands: unknown[] }];
  expect(payload.commands[0]).toMatchObject({ type: 'setDocumentBackground', color: '#DDEBF7' });
  unmount();

  run.mockClear();
  render(view());
  fireEvent.click(screen.getByRole('button', { name: '菜单' }));
  fireEvent.mouseEnter(await screen.findByRole('menuitem', { name: /^页面/ }));
  fireEvent.mouseEnter(await screen.findByRole('menuitem', { name: /页面颜色/ }));
  fireEvent.click(await screen.findByRole('menuitem', { name: /无颜色/ }));
  expect(run).toHaveBeenCalledTimes(1);
  const [, clearPayload] = run.mock.calls[0] as [string, { commands: unknown[] }];
  expect(clearPayload.commands[0]).toMatchObject({
    type: 'setDocumentBackground',
    color: 'none'
  });
});

it('opens the same panel from compact and professional tools and discards drafts on document deactivation', async () => {
  const run = vi.fn(),
    stage = vi.fn();
  const session = {
    document: { documentId: 'word', result: { inspect: { blocks: [], pageLayout: layout } } },
    values: {},
    staged: {},
    run,
    stage
  } as unknown as OfficeSession;
  const view = (active: boolean, expanded = false) => (
    <OfficeViewActive.Provider value={active}>
      <OfficeWordTools session={session} expanded={expanded} onFocusBlock={() => {}} />
    </OfficeViewActive.Provider>
  );
  const { rerender } = render(view(true));
  fireEvent.click(screen.getByRole('button', { name: '菜单' }));
  fireEvent.mouseEnter(await screen.findByRole('menuitem', { name: /^页面/ }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '页面设置' }));
  const dialog = await screen.findByRole('dialog', { name: '页面设置' });
  fireEvent.change(within(dialog).getByRole('spinbutton', { name: '上' }), {
    target: { value: '5' }
  });
  rerender(view(false));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  rerender(view(true, true));
  fireEvent.click(screen.getByRole('tab', { name: '页面' }));
  fireEvent.click(screen.getByRole('button', { name: '页面设置' }));
  expect(await screen.findByRole('dialog', { name: '页面设置' })).toBeTruthy();
  expect(number('上')).toBe(2.54);
  expect(run).not.toHaveBeenCalled();
  expect(stage).not.toHaveBeenCalled();
});
