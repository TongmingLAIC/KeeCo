import { fireEvent, waitFor, within } from '@testing-library/react';

/** Exercise Ant's actual popup. rc-util reuses IDs under NODE_ENV=test. */
export async function selectOption(control: HTMLElement, label: string | RegExp) {
  fireEvent.mouseDown(control);
  // react-dom tracks "mousedown happened" in module-level state and only
  // clears it on mouseup/contextmenu/dragend. A mousedown without a matching
  // mouseup therefore silences every onSelect handler in LATER tests of the
  // same file (constructSelectEvent short-circuits while the flag is set).
  fireEvent.mouseUp(control);
  const option = await waitFor(() => {
    const popup = Array.from(document.querySelectorAll<HTMLElement>('.ant-select-dropdown'))
      .filter((node) => !node.className.includes('-hidden') && !node.className.includes('-leave'))
      .at(-1);
    if (!popup) throw new Error('选择弹层未打开');
    return within(popup).getByText(label, { selector: '.ant-select-item-option-content' });
  });
  fireEvent.click(option);
}

export function selectedOption(control: HTMLElement) {
  return control.closest('.ant-select')?.querySelector('.ant-select-content')?.textContent;
}
