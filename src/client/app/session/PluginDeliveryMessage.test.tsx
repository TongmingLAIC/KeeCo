import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { PluginDeliveryMessage } from './PluginDeliveryMessage';
afterEach(cleanup);
it('groups a primary photo with adjacent delivery photos once and retains separate documents', () => {
  const one = { artifactId: 'first', fileName: '客流.png', mediaType: 'image/png', sizeBytes: 100 };
  const two = { ...one, artifactId: 'second', fileName: '座位.png' };
  const doc = { ...one, artifactId: 'doc', fileName: '周报.pdf', mediaType: 'application/pdf' };
  render(
    <PluginDeliveryMessage title="本周" text="" media={{ ...one, attachments: [one, two, doc] }} />
  );
  const gallery = screen.getByRole('group', { name: '图片组' });
  expect(gallery.querySelectorAll('button')).toHaveLength(2);
  expect(screen.getByRole('button', { name: '周报.pdf' })).toBeTruthy();
});
it('keeps host video controls and download visible and reports playback failures', () => {
  const view = render(
    <PluginDeliveryMessage
      title="简报视频"
      text="[下载视频](/download)"
      media={{ artifactId: '01900000-0000-7000-8000-000000000001', mediaType: 'video/mp4' }}
    />
  );
  const video = view.container.querySelector('video')!;
  expect(video.controls).toBe(true);
  expect(video.getAttribute('src')).toContain('attachmentId=01900000-0000-7000-8000-000000000001');
  expect(screen.getByRole('link', { name: '下载视频' })).toBeTruthy();
  const play = vi.spyOn(video, 'play').mockResolvedValue();
  const start = screen.getByRole('button', { name: /播放视频/ });
  fireEvent.click(start);
  expect(play).toHaveBeenCalledOnce();
  fireEvent.play(video);
  expect(screen.queryByRole('button', { name: /播放视频/ })).toBeNull();
  fireEvent.pause(video);
  expect(screen.getByRole('button', { name: /播放视频/ })).toBeTruthy();
  fireEvent.error(video);
  expect(screen.getByRole('alert').textContent).toContain('下载链接');
});

it('seeks by timestamp and keyboard, and exposes replay after the audio ends', () => {
  const { container } = render(
    <PluginDeliveryMessage
      title="录音"
      text=""
      media={{ artifactId: 'recording', fileName: '周报.wav', mediaType: 'audio/wav' }}
    />
  );
  const audio = container.querySelector('audio')!;
  const seek = screen.getByRole('slider', { name: '播放进度' }) as HTMLInputElement;
  expect(seek.disabled).toBe(true);
  Object.defineProperty(audio, 'duration', { configurable: true, value: 70.5 });
  fireEvent.durationChange(audio);
  expect(seek.disabled).toBe(false);
  fireEvent.change(seek, { target: { value: '69' } });
  expect(audio.currentTime).toBe(69);
  fireEvent.keyDown(seek, { key: 'ArrowRight' });
  fireEvent.keyDown(seek, { key: 'ArrowRight' });
  expect(audio.currentTime).toBe(70.5);
  expect(seek.getAttribute('aria-valuetext')).toBe('1:10 / 1:10');
  fireEvent.play(audio);
  expect(screen.getByRole('button', { name: '暂停音频：周报.wav' })).toBeTruthy();
  fireEvent.ended(audio);
  expect(screen.getByRole('button', { name: '重播音频：周报.wav' })).toBeTruthy();
  fireEvent.seeked(audio);
  expect(screen.getByRole('button', { name: '播放音频：周报.wav' })).toBeTruthy();
});
it('does not turn model-authored HTML into a playable host result', () => {
  const view = render(
    <PluginDeliveryMessage
      title="文本"
      text={'<video src="https://example.org/video.mp4"></video>'}
    />
  );
  expect(view.container.querySelector('video')).toBeNull();
});

it('renders the editable brief format with a photo, inline citation and attributed original', async () => {
  const source = 'https://example.org/observations';
  const body = `正文 [S1](${source})。\n\n![观测照片](/api/v1/agent-attachments/download?attachmentId=01900000-0000-7000-8000-000000000001)\n\n## 原文\n\n- S1 · 2026-11-15 · 天文台 · [观测记录](${source})`;
  const { container } = render(<PluginDeliveryMessage title="观测周报" text={body} />);
  fireEvent.click(screen.getByRole('button', { name: 'S1' }));
  expect((await screen.findByRole('link', { name: '打开原文' })).getAttribute('href')).toBe(source);
  const card = screen.getByRole('link', { name: /观测记录.*S1.*天文台.*example.org/ });
  expect(card.getAttribute('href')).toBe(source);
  expect(container.querySelectorAll('a.sess-source-link')).toHaveLength(1);
  fireEvent.click(screen.getByRole('button', { name: /查看原图.*观测照片/ }));
  expect(await screen.findByRole('dialog')).toBeTruthy();
});

it('shows a standalone article link without fetching a remote cover or turning a video URL into a player', () => {
  const { container } = render(
    <PluginDeliveryMessage title="推荐阅读" text="[视频原文](https://example.org/video.mp4)" />
  );
  expect(screen.getByRole('link', { name: /视频原文.*example.org/ }).getAttribute('href')).toBe(
    'https://example.org/video.mp4'
  );
  expect(container.querySelector('img, video, audio, iframe')).toBeNull();
});

it('downloads authorized brief and evidence attachments while keeping article links viewable', () => {
  const briefId = '01900000-0000-7000-8000-000000000001';
  const evidenceId = '01900000-0000-7000-8000-000000000002';
  const base = '/api/v1/agent-attachments/download?attachmentId=';
  const external = 'https://example.org' + base + briefId;
  render(
    <PluginDeliveryMessage
      title="工程周报"
      text={`文章 [原文](${external})。\n\n[下载简报](${base + briefId}) · [来源证据](${base + evidenceId})`}
      media={{
        artifactId: briefId,
        evidenceId,
        mediaType: 'text/markdown',
        fileName: '工程周报.md'
      }}
    />
  );
  const brief = screen.getByRole('link', { name: '下载简报' });
  expect(brief.getAttribute('href')).toBe(base + briefId);
  expect(brief.getAttribute('download')).toBe('工程周报.md');
  expect(brief.hasAttribute('target')).toBe(false);
  const evidence = screen.getByRole('link', { name: '来源证据' });
  expect(evidence.getAttribute('href')).toBe(base + evidenceId);
  expect(evidence.hasAttribute('download')).toBe(true);
  expect(evidence.hasAttribute('target')).toBe(false);
  const article = screen.getByRole('link', { name: '原文' });
  expect(article.getAttribute('href')).toBe(external);
  expect(article.getAttribute('target')).toBe('_blank');
  expect(article.hasAttribute('download')).toBe(false);
});

it('uses host audio metadata for playback, download and evidence without duplicating the generated footer', () => {
  const id = '01900000-0000-7000-8000-000000000001';
  const { container } = render(
    <PluginDeliveryMessage
      title="音频简报"
      text={`[下载附件](/api/v1/agent-attachments/download?attachmentId=${id}) · [来源证据](/api/v1/agent-attachments/download?attachmentId=01900000-0000-7000-8000-000000000002)`}
      media={{
        artifactId: id,
        mediaType: 'audio/mpeg',
        fileName: '周报.mp3',
        sizeBytes: 2048,
        evidenceId: '01900000-0000-7000-8000-000000000002'
      }}
    />
  );
  const audio = container.querySelector('audio')!;
  expect(screen.getByRole('button', { name: '播放音频：周报.mp3' })).toBeTruthy();
  expect(screen.getByRole('slider', { name: '播放进度' })).toBeTruthy();
  expect(audio.autoplay).toBe(false);
  expect(audio.getAttribute('src')).toContain(id);
  expect(screen.getByRole('link', { name: '下载周报.mp3' }).getAttribute('download')).toBe(
    '周报.mp3'
  );
  expect(screen.getByRole('link', { name: '来源证据' })).toBeTruthy();
  expect(screen.queryByRole('link', { name: '下载附件' })).toBeNull();
});
