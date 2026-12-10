import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { cleanup, fireEvent, render } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { FileAudioPlayer } from './FilePlayback';

afterEach(cleanup);

function renderPlayer() {
  return render(
    <FileAudioPlayer
      name="sample.mp3"
      url="audio://sample.mp3"
      durationHint={100}
      onFailure={vi.fn()}
    />
  );
}

function seekSlider() {
  return document.querySelector('.file-audio-seek') as HTMLInputElement;
}

describe('FileAudioPlayer seek slider', () => {
  it('exposes the played ratio as --played and slides it through a registered transition', () => {
    const view = renderPlayer();
    const slider = seekSlider();
    expect(slider.style.getPropertyValue('--played')).toBe('0%');
    const audio = document.querySelector('audio')!;
    // jsdom has no media pipeline: stage the position, then let timeupdate read it.
    Object.defineProperty(audio, 'currentTime', { value: 30, configurable: true });
    fireEvent.timeUpdate(audio);
    expect(slider.style.getPropertyValue('--played')).toBe('30%');
    view.unmount();
    const css = readFileSync(
      resolve(process.cwd(), 'components/advanced/resourceDocument/FilePlayback.css'),
      'utf8'
    );
    expect(css).toMatch(/@property --played \{[^}]*syntax: '<percentage>'/s);
    expect(css).toMatch(/transition: --played 300ms ease-out/s);
    expect(css).toMatch(/\.file-audio-seek\.is-seeking \{[^}]*transition: none/s);
  });

  it('drops the slide while the user drags so the fill tracks the thumb', () => {
    renderPlayer();
    const slider = seekSlider();
    expect(slider.className).not.toContain('is-seeking');
    fireEvent.pointerDown(slider);
    expect(slider.className).toContain('is-seeking');
    fireEvent.pointerUp(slider);
    expect(slider.className).not.toContain('is-seeking');
    fireEvent.pointerDown(slider);
    fireEvent.pointerCancel(slider);
    expect(slider.className).not.toContain('is-seeking');
  });
});
