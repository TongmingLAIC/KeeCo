import { useMobileForm } from '@keeco/shared/hooks/useMobileForm';
import { MobileMeetingRecords } from './MobileMeetingRecords';
import { LoadFailure } from '@keeco/components/basic/LoadFailure';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import './MeetingRecordsPage.css';
import { Mic, ChevronRight } from 'lucide-react';
import { authSubjectId } from '@keeco/shared/auth/subject';
import { useRef } from 'react';
import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { Link, useSearchParams } from 'react-router-dom';
import { Button, Input, Select, ProductStatus } from '@keeco/components/basic';
import type { MeetingCatalog } from '@keeco/contracts';
import { apiGet } from '@keeco/shared/api/client';
import { ApiError } from '@keeco/shared/api';
import { queryErrorPresentation } from '@keeco/components/basic/QueryState';
import { useAuth } from '@keeco/shared/auth';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { interfaceLocale } from '@keeco/shared/interfaceLocale';
import type { ProjectDirectory } from '@keeco/shared/pluginUI/workspaceDirectory';
import { optionalWorkspaceService } from '@keeco/shared/pluginUI/workspaceServices';

function dateBoundary(value: string, nextDay = false): string | undefined {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return undefined;
  const date = new Date(`${value}T00:00:00`);
  if (!Number.isFinite(date.getTime()) || date.getDate() !== Number(value.slice(-2)))
    return undefined;
  if (nextDay) date.setDate(date.getDate() + 1);
  return date.toISOString();
}

export default function MeetingRecordsPage() {
  useInterfaceLanguage();
  const { user } = useAuth();
  const mobile = useMobileForm();
  const [params, setParams] = useSearchParams();
  const pendingParams = useRef(new URLSearchParams(params));
  const projectId = params.get('projectId') || undefined;
  const fromDate = params.get('from') ?? '';
  const untilDate = params.get('until') ?? '';
  const from = dateBoundary(fromDate);
  const until = dateBoundary(untilDate, true);
  const invalidDates = !!(
    (fromDate && !from) ||
    (untilDate && !until) ||
    (from && until && from >= until)
  );
  const setFilter = (key: string, value: string | undefined) => {
    // Each change starts with the latest edit, including navigation that has
    // not rendered yet. Router search-param updaters do not queue like state.
    const next = new URLSearchParams(pendingParams.current);
    if (value) next.set(key, value);
    else next.delete(key);
    pendingParams.current = next;
    setParams(next, { replace: true });
  };
  const listProjects =
    optionalWorkspaceService<ProjectDirectory>('project.directory')?.listProjects;
  const projects = useQuery({
    queryKey: ['meeting-projects', authSubjectId(user), user?.tenantId],
    queryFn: listProjects,
    enabled: !!listProjects && !!user,
    retry: false
  });
  const projectOptions =
    projects.data?.projects.map((project) => ({
      value: project.id,
      label: project.name + (project.localFolder ? ` · ${project.localFolder.path}` : '')
    })) ?? [];
  if (
    projectId &&
    projectId !== 'none' &&
    !projectOptions.some((option) => option.value === projectId)
  ) {
    projectOptions.push({
      value: projectId,
      label: interfaceCopy(projects.isLoading ? '读取中' : '所选项目不可用')
    });
  }
  const query = useInfiniteQuery({
    queryKey: ['meeting-records', authSubjectId(user), user?.tenantId, projectId, from, until],
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam }) =>
      apiGet<MeetingCatalog>('/api/v1/meetings', {
        query: {
          ...(pageParam ? { after: pageParam } : {}),
          ...(projectId ? { projectId } : {}),
          ...(from ? { from } : {}),
          ...(until ? { until } : {})
        }
      }),
    getNextPageParam: (page) => page.nextCursor,
    enabled: !!user && !invalidDates,
    retry: false
  });
  const items = invalidDates ? [] : (query.data?.pages.flatMap((page) => page.items) ?? []);
  const filters = (
    <div className="meeting-records-filters">
      {!mobile && <h1>{interfaceCopy('会议记录')}</h1>}
      <label>
        <span>{interfaceCopy('项目')}</span>
        <Select
          aria-label={interfaceCopy('筛选会议项目')}
          value={projectId ?? ''}
          loading={projects.isPending}
          showSearch
          optionFilterProp="label"
          options={[
            { value: '', label: interfaceCopy('全部项目') },
            { value: 'none', label: interfaceCopy('未归入项目') },
            ...projectOptions
          ]}
          onChange={(value) => setFilter('projectId', value)}
        />
      </label>
      <label>
        <span>{interfaceCopy('开始日期')}</span>
        <Input
          type="date"
          aria-label={interfaceCopy('开始日期')}
          value={fromDate}
          max={untilDate || undefined}
          onChange={(event) => setFilter('from', event.target.value)}
        />
      </label>
      <label>
        <span>{interfaceCopy('结束日期')}</span>
        <Input
          type="date"
          aria-label={interfaceCopy('结束日期')}
          value={untilDate}
          min={fromDate || undefined}
          onChange={(event) => setFilter('until', event.target.value)}
        />
      </label>
      {(projectId || fromDate || untilDate) && (
        <Button
          type="text"
          onClick={() => {
            pendingParams.current = new URLSearchParams();
            setParams({}, { replace: true });
          }}
        >
          {interfaceCopy('清除筛选')}
        </Button>
      )}
    </div>
  );
  return (
    <section
      className="meeting-records-page"
      data-mobile={mobile}
      aria-label={interfaceCopy('会议记录')}
    >
      {mobile ? (
        <MobileMeetingRecords
          key={JSON.stringify([authSubjectId(user), user?.tenantId])}
          canOpenAgenda={!user?.unavailableFeatures?.includes('meetingAgenda')}
          filters={filters}
          invalidDates={invalidDates}
          filtered={!!(projectId || fromDate || untilDate)}
          project={projects.data?.projects.find((item) => item.id === projectId)}
        />
      ) : (
        filters
      )}
      {invalidDates && (
        <StatusNotice as="p" tone="error" role="alert">
          {interfaceCopy('请选择有效的日期范围。')}
        </StatusNotice>
      )}
      {(projects.isError || projects.data?.available === false) && (
        <LoadFailure title={interfaceCopy('项目列表读取失败')} onRetry={projects.refetch} />
      )}
      {query.isPending && !invalidDates && (
        <ProductStatus domain="load" value="loading" layout="fill" />
      )}
      {query.isError && (
        <ProductStatus
          domain="load"
          value="failed"
          layout="fill"
          description={
            query.error instanceof ApiError
              ? queryErrorPresentation(query.error).description
              : interfaceCopy('会议记录读取失败')
          }
          actions={
            <Button type="primary" onClick={() => void query.refetch()}>
              {interfaceCopy('重试')}
            </Button>
          }
        />
      )}
      <ul className="meeting-records-list">
        {items.map((item) => (
          <li key={item.sessionId}>
            <Link to={`/session/${encodeURIComponent(item.sessionId)}?meeting=1`}>
              <Mic className="meeting-record-icon" size={20} aria-hidden />
              <span className="meeting-record-copy">
                <strong>{item.title}</strong>
                {item.projectId &&
                  projects.data?.projects.find((project) => project.id === item.projectId)
                    ?.name && (
                    <span>
                      {
                        projects.data.projects.find((project) => project.id === item.projectId)!
                          .name
                      }
                    </span>
                  )}
                {item.error && (
                  <StatusNotice as="span" tone="error" role="status">
                    {item.error}
                  </StatusNotice>
                )}
              </span>
              <time dateTime={item.createdAt}>
                {new Date(item.createdAt).toLocaleString(interfaceLocale())}
              </time>
              {item.updatedAt !== item.createdAt && (
                // updatedAt moves on every re-analysis; a later time means the
                // meeting was re-processed, not just when it was recorded.
                <time dateTime={item.updatedAt}>
                  {interfaceCopy('更新于 ')}
                  {new Date(item.updatedAt).toLocaleString(interfaceLocale())}
                </time>
              )}
              <ProductStatus domain="meeting" value={item.status} />
              <ChevronRight size={16} aria-hidden />
            </Link>
          </li>
        ))}
      </ul>
      {!invalidDates &&
        !query.isPending &&
        !query.isError &&
        !items.length &&
        !query.hasNextPage && (
          <ProductStatus
            domain="load"
            value="empty"
            layout="fill"
            title={interfaceCopy('没有会议记录')}
          />
        )}
      {!invalidDates && query.hasNextPage && (
        <Button
          type="text"
          loading={query.isFetchingNextPage}
          onClick={() => void query.fetchNextPage()}
        >
          {interfaceCopy('加载更多')}
        </Button>
      )}
    </section>
  );
}
