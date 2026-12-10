import { useEffect, useRef, useState, type RefObject, type CSSProperties } from 'react';
import { createPortal } from 'react-dom';
import { Pause, Play, RotateCcw, Volume2, VolumeX } from 'lucide-react';
import { Button, IconButton } from '../../basic/Controls';
import { RangeInput } from '../../basic/SpecialFields';
import { Dropdown, PickerPopover } from '../../basic';
import { interfaceCopy as copy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import './FilePlayback.css';

interface PlaybackProps {
  name: string;
  url?: string | undefined;
  poster?: string | undefined;
  autoPlay?: boolean | undefined;
  onFailure: (message: string) => void;
}

function mediaTime(seconds: number) {
  const whole = Math.floor(seconds);
  const minutes = Math.floor(whole / 60);
  const fraction = String(whole % 60).padStart(2, '0');
  return minutes < 60
    ? `${minutes}:${fraction}`
    : `${Math.floor(minutes / 60)}:${String(minutes % 60).padStart(2, '0')}:${fraction}`;
}

function startPlayback(media: HTMLMediaElement, onFailure: PlaybackProps['onFailure']) {
  void media.play().catch((error: unknown) => {
    // A pause, source change or browser gesture requirement leaves the play button available.
    if (error instanceof DOMException && ['AbortError', 'NotAllowedError'].includes(error.name))
      return;
    if (media.isConnected && !media.error) onFailure(copy('媒体无法播放，请重试。'));
  });
}

export function FileVideoPlayer({ name, url, poster, autoPlay, onFailure }: PlaybackProps) {
  useInterfaceLanguage();
  const video = useRef<HTMLVideoElement>(null);
  const [playing, setPlaying] = useState(false);
  return (
    <div className="file-video-player">
      <video
        ref={video}
        aria-label={name}
        preload="metadata"
        controls
        playsInline
        autoPlay={autoPlay}
        poster={poster}
        src={url}
        onPlay={() => setPlaying(true)}
        onPause={() => setPlaying(false)}
        onEnded={() => setPlaying(false)}
        onError={() => onFailure(copy('视频编码暂不支持，无法播放。'))}
      />
      {!playing && (
        <IconButton
          className="file-video-start"
          label={copy('播放视频：{{name}}', { name })}
          icon={<Play size={24} fill="currentColor" aria-hidden />}
          onClick={() => {
            if (!video.current) return;
            video.current.focus({ preventScroll: true });
            startPlayback(video.current, onFailure);
          }}
        />
      )}
    </div>
  );
}

const playbackRates = [0.5, 0.75, 1, 1.25, 1.5, 2];

export function FileAudioPlayer({
  name,
  url,
  autoPlay,
  onFailure,
  mediaRef,
  onLoadedMetadata,
  durationHint,
  mediaContainer,
  density = 'comfortable',
  disabled = false
}: PlaybackProps & {
  density?: 'comfortable' | 'compact';
  disabled?: boolean;
  mediaRef?: RefObject<HTMLAudioElement | null>;
  /** Stable host for audio when its visible controls move between views. */
  mediaContainer?: HTMLElement | null;
  onLoadedMetadata?: () => void;
  /** Saved recording duration, for streamed containers without finite metadata. */
  durationHint?: number | undefined;
}) {
  useInterfaceLanguage();
  const localAudio = useRef<HTMLAudioElement>(null);
  const audio = mediaRef ?? localAudio;
  const [playing, setPlaying] = useState(false);
  const [ended, setEnded] = useState(false);
  const [time, setTime] = useState(0);
  const [metadataDuration, setDuration] = useState(0);
  const duration =
    metadataDuration ||
    (typeof durationHint === 'number' && Number.isFinite(durationHint) && durationHint > 0
      ? durationHint
      : 0);
  const [rate, setRate] = useState(1);
  const [volume, setVolume] = useState(1);
  const [muted, setMuted] = useState(false);
  const [rateOpen, setRateOpen] = useState(false);
  const [volumeOpen, setVolumeOpen] = useState(false);
  // While the user drags the seek slider the fill tracks the thumb instantly;
  // only background playback progress uses the 300ms slide.
  const [seeking, setSeeking] = useState(false);
  useEffect(() => {
    if (disabled) {
      setRateOpen(false);
      setVolumeOpen(false);
    }
  }, [disabled]);
  const silent = muted || volume === 0;
  const position = duration ? Math.min(time, duration) : time;
  const playLabel = playing
    ? copy('暂停音频：{{name}}', { name })
    : ended
      ? copy('重播音频：{{name}}', { name })
      : copy('播放音频：{{name}}', { name });
  const media = (
    <audio
      ref={audio}
      onLoadedMetadata={onLoadedMetadata}
      aria-label={name}
      preload="metadata"
      autoPlay={autoPlay}
      src={url}
      onDurationChange={({ currentTarget }) =>
        setDuration(Number.isFinite(currentTarget.duration) ? currentTarget.duration : 0)
      }
      onTimeUpdate={({ currentTarget }) => setTime(currentTarget.currentTime)}
      onPlay={() => {
        setPlaying(true);
        setEnded(false);
      }}
      onPause={() => setPlaying(false)}
      onEnded={() => {
        setPlaying(false);
        setEnded(true);
      }}
      onSeeked={({ currentTarget }) => setEnded(currentTarget.ended)}
      onRateChange={({ currentTarget }) => setRate(currentTarget.playbackRate)}
      onVolumeChange={({ currentTarget }) => {
        setMuted(currentTarget.muted);
        setVolume(currentTarget.volume);
      }}
      onError={() => onFailure(copy('音频编码暂不支持，无法播放。'))}
    />
  );
  return (
    <div
      className="file-audio-player"
      data-density={density}
      aria-disabled={disabled || undefined}
      role="group"
      aria-label={copy('音频播放器：{{name}}', { name })}
    >
      {mediaContainer ? createPortal(media, mediaContainer) : media}
      <IconButton
        className="file-audio-start"
        disabled={disabled}
        label={playLabel}
        icon={
          playing ? (
            <Pause size={18} fill="currentColor" aria-hidden />
          ) : ended ? (
            <RotateCcw size={18} aria-hidden />
          ) : (
            <Play size={18} fill="currentColor" aria-hidden />
          )
        }
        onClick={() => {
          if (!audio.current) return;
          if (audio.current.paused) startPlayback(audio.current, onFailure);
          else audio.current.pause();
        }}
      />
      <div className="file-audio-timeline">
        <RangeInput
          className={seeking ? 'file-audio-seek is-seeking' : 'file-audio-seek'}
          aria-label={copy('播放进度')}
          aria-valuetext={`${mediaTime(position)} / ${duration ? mediaTime(duration) : '—'}`}
          disabled={disabled || !duration}
          min={0}
          max={duration || 1}
          step="any"
          value={duration ? position : 0}
          onPointerDown={() => setSeeking(true)}
          onPointerUp={() => setSeeking(false)}
          onPointerCancel={() => setSeeking(false)}
          style={{ '--played': `${duration ? (position / duration) * 100 : 0}%` } as CSSProperties}
          onChange={({ currentTarget }) => {
            if (!audio.current || !duration) return;
            audio.current.currentTime = currentTarget.valueAsNumber;
            setTime(audio.current.currentTime);
          }}
          onKeyDown={(event) => {
            // Browsers use inconsistent keyboard increments for step="any".
            if (
              !audio.current ||
              !['ArrowLeft', 'ArrowRight', 'ArrowDown', 'ArrowUp'].includes(event.key)
            )
              return;
            event.preventDefault();
            const offset = event.key === 'ArrowRight' || event.key === 'ArrowUp' ? 1 : -1;
            audio.current.currentTime = Math.max(
              0,
              Math.min(duration, audio.current.currentTime + offset)
            );
            setTime(audio.current.currentTime);
          }}
        />
        <div className="file-audio-times" aria-hidden="true">
          <span>{mediaTime(position)}</span>
          <span>{duration ? mediaTime(duration) : '—'}</span>
        </div>
      </div>
      <Dropdown
        disabled={disabled}
        open={!disabled && rateOpen}
        onOpenChange={setRateOpen}
        trigger={['click']}
        menu={{
          selectable: true,
          selectedKeys: [String(rate)],
          items: playbackRates.map((value) => ({ key: String(value), label: `${value}×` })),
          onClick: ({ key }) => {
            setRateOpen(false);
            if (audio.current) audio.current.playbackRate = Number(key);
          }
        }}
      >
        <Button
          className="file-audio-rate"
          disabled={disabled}
          type="text"
          aria-label={copy('播放速度：{{rate}} 倍', { rate })}
          aria-haspopup="menu"
        >
          {rate}×
        </Button>
      </Dropdown>
      <PickerPopover
        trigger="click"
        open={!disabled && volumeOpen}
        onOpenChange={setVolumeOpen}
        placement="topRight"
        content={
          <div className="file-audio-volume">
            <IconButton
              disabled={disabled}
              label={silent ? copy('取消静音') : copy('静音')}
              icon={silent ? <VolumeX size={17} /> : <Volume2 size={17} />}
              onClick={() => {
                if (!audio.current) return;
                if (silent && audio.current.volume === 0) audio.current.volume = 1;
                audio.current.muted = !silent;
              }}
            />
            <RangeInput
              aria-label={copy('音量')}
              disabled={disabled}
              min={0}
              max={100}
              value={silent ? 0 : Math.round(volume * 100)}
              onChange={({ currentTarget }) => {
                if (!audio.current) return;
                audio.current.volume = currentTarget.valueAsNumber / 100;
                audio.current.muted = currentTarget.valueAsNumber === 0;
              }}
            />
          </div>
        }
      >
        <IconButton
          className="file-audio-sound"
          disabled={disabled}
          label={copy('音量')}
          icon={silent ? <VolumeX size={17} aria-hidden /> : <Volume2 size={17} aria-hidden />}
        />
      </PickerPopover>
    </div>
  );
}
