import {
  useContext,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode
} from 'react';
import { CalendarDays, ListFilter, Mic } from 'lucide-react';
import { useNavigate } from 'react-router-dom';
import { useMobilePageChrome } from '@keeco/components/mobile/MobileShell';
import { MobileTopBar } from '@keeco/components/mobile/MobileTopBar';
import { BottomSheet } from '@keeco/components/mobile/BottomSheet';
import { Button, IconButton, Input, StatusNotice } from '@keeco/components/basic';
import { createClientIdempotencyKey } from '@keeco/shared/api';
import { apiCommand } from '@keeco/shared/api/client';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';
import { RegistryContext, UIAvailabilityContext } from '@keeco/shared/pluginUI/index';

function useRecordingPlugin() {
  const registry = useContext(RegistryContext);
  const availability = useContext(UIAvailabilityContext);
  useSyncExternalStore(
    registry?.core.subscribe ?? (() => () => {}),
    registry?.core.version ?? (() => 0)
  );
  const slot = registry?.hostSlots['recording.controls'];
  if (!slot || !registry || (availability && !availability.ready)) return;
  return registry.core.select(slot, {
    entryKey: 'meeting',
    bundledPluginKey: 'keeco.meeting',
    eligible: (entry) => !entry.value.signal.aborted
  })[0]?.value.signal;
}

export function MobileMeetingRecords({
  filters,
  filtered,
  canOpenAgenda,
  project,
  invalidDates
}: {
  filters: ReactNode;
  filtered: boolean;
  canOpenAgenda: boolean;
  invalidDates: boolean;
  project?: { id: string; name: string } | undefined;
}) {
  const navigate = useNavigate();
  const plugin = useRecordingPlugin();
  const [sheet, setSheet] = useState<'filters' | 'create'>();
  const [title, setTitle] = useState('');
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const request = useRef<AbortController | undefined>(undefined);
  const receipt = useRef<{ identity: string; key: string } | undefined>(undefined);
  useEffect(() => () => request.current?.abort(), []);
  const close = () => {
    if (!request.current) setSheet(undefined);
  };
  async function create() {
    if (!plugin || plugin.aborted || request.current) return;
    const name = title.trim() || copy('会议记录');
    const identity = JSON.stringify([name, project?.id]);
    if (receipt.current?.identity !== identity)
      receipt.current = { identity, key: createClientIdempotencyKey('meeting-session') };
    const controller = new AbortController();
    request.current = controller;
    setError('');
    setPending(true);
    try {
      const result = await apiCommand<{ sessionId: string }>(
        '/api/v1/sessions',
        {
          commandKey: receipt.current.key,
          title: name,
          ...(project ? { projectId: project.id } : {})
        },
        { signal: controller.signal }
      );
      if (controller.signal.aborted || plugin.aborted) return;
      receipt.current = undefined;
      void navigate('/session/' + encodeURIComponent(result.sessionId) + '?meeting=1');
    } catch (cause) {
      if (!controller.signal.aborted)
        setError(cause instanceof Error ? cause.message : copy('创建会议失败，请重试。'));
    } finally {
      if (!controller.signal.aborted) setPending(false);
      request.current = undefined;
    }
  }
  const top = {
    title: copy('会议记录'),
    back: {
      onBack: () => {
        if (window.history.state?.idx > 0) void navigate(-1);
        else void navigate('/');
      }
    },
    actions: (
      <IconButton
        label={copy('筛选会议')}
        icon={<ListFilter size={20} aria-hidden />}
        aria-pressed={filtered}
        onClick={() => setSheet('filters')}
      />
    )
  };
  const { hoisted, chrome } = useMobilePageChrome(top);
  return (
    <>
      {hoisted ? chrome : <MobileTopBar {...top} />}
      <div className="mobile-meeting-tools">
        {canOpenAgenda && (
          <Button
            mobileAction="secondary"
            icon={<CalendarDays size={18} aria-hidden />}
            onClick={() => void navigate('/session/agenda')}
          >
            {copy('我的日程')}
          </Button>
        )}
        <Button
          mobileAction="primary"
          type="primary"
          disabled={!plugin}
          icon={<Mic size={18} aria-hidden />}
          onClick={() => setSheet('create')}
        >
          {copy('新建会议')}
        </Button>
      </div>
      {!plugin && (
        <StatusNotice as="p" tone="warning" role="status">
          {copy('语音与录制插件暂不可用')}
        </StatusNotice>
      )}
      <BottomSheet
        open={sheet === 'filters'}
        onClose={close}
        title={copy('筛选会议')}
        className="mobile-meeting-filters"
        footer={
          <Button
            mobileAction="primary"
            block
            type="primary"
            disabled={invalidDates}
            onClick={close}
          >
            {copy('完成')}
          </Button>
        }
      >
        {filters}
        {invalidDates && (
          <StatusNotice as="p" tone="error" role="alert">
            {copy('请选择有效的日期范围。')}
          </StatusNotice>
        )}
      </BottomSheet>
      <BottomSheet
        open={sheet === 'create'}
        className="keeco-sheet-fields"
        onClose={close}
        title={copy('新建会议')}
        footer={
          <Button
            mobileAction="primary"
            block
            type="primary"
            loading={pending}
            disabled={!plugin}
            onClick={() => void create()}
          >
            {copy('新建会议')}
          </Button>
        }
      >
        <Input
          aria-label={copy('会议标题')}
          placeholder={copy('会议标题')}
          maxLength={200}
          value={title}
          disabled={pending}
          onChange={(event) => setTitle(event.target.value)}
          onPressEnter={() => void create()}
        />
        {project && (
          <p>
            {copy('项目')} · {project.name}
          </p>
        )}
        <p className="mobile-meeting-hint">{copy('请在会议中确认后开始录音。')}</p>
        {error && (
          <StatusNotice as="p" tone="error" role="alert">
            {error}
          </StatusNotice>
        )}
        {!plugin && (
          <StatusNotice as="p" tone="warning" role="status">
            {copy('语音与录制插件暂不可用')}
          </StatusNotice>
        )}
      </BottomSheet>
    </>
  );
}
