import { useLocation, useNavigate } from 'react-router-dom';
import { Button, ContentState } from '@keeco/components/basic';
import { useGatewayRequestTrace } from '@keeco/shared/hooks';
import { ProPageContainer } from '@keeco/components/advanced';
import { DataProDetail } from '@keeco/components/advanced/DataProDetail';
import { PageHeader, PagePanel } from '@keeco/components/advanced/PageSkeletons';
import { TraceSpanDetail } from './GatewayRequestTracesPage';
import { spanDetailPath, traceDetailPath } from './gatewayRequestNavigation';
import { rebaseAdminHref, useAdminRouteQuery } from '@keeco/shared/menu/consoleRoutes';

export default function SpanDetailPage() {
  const { tid: tenantId, request: requestId, span: spanId } = useAdminRouteQuery();

  const location = useLocation();
  const navigate = useNavigate();
  const requestPath = rebaseAdminHref(
    traceDetailPath(tenantId, requestId, { spanId }),
    location.pathname
  );
  const back = {
    label: '返回请求详情',
    onBack: () => navigate(requestPath, { state: location.state })
  };
  const requestTraceQuery = useGatewayRequestTrace(requestId, {
    enabled: Boolean(requestId)
  });
  const loaded = Boolean(requestTraceQuery.data?.requestId);

  return (
    <ProPageContainer
      workspace={!loaded}
      surface="admin"
      className="gateway-trace-detail-page gateway-span-detail-page"
    >
      {!loaded && <PageHeader title="步骤详情" back={back} />}

      <DataProDetail
        stateLayout="fill"
        isLoading={requestTraceQuery.isLoading}
        error={requestTraceQuery.error}
        data={requestTraceQuery.data}
        isEmpty={(trace) => !trace.requestId}
        onRetry={() => {
          void requestTraceQuery.refetch();
        }}
        emptyDescription="未找到请求记录"
        errorMessage="步骤详情加载失败"
      >
        {(trace) => {
          const span = trace.spans?.find((item) => item.spanId === spanId);
          if (!span) {
            return (
              <div className="gateway-trace-detail">
                <PageHeader title="步骤详情" back={back} />
                <PagePanel>
                  <ContentState
                    title="这条请求中没有该步骤"
                    description="链接中的步骤 ID 不属于这条请求，可能已被修改或复制不完整。"
                    actions={
                      <Button
                        onClick={() =>
                          navigate(
                            rebaseAdminHref(
                              traceDetailPath(tenantId, requestId),
                              location.pathname
                            ),
                            { state: location.state }
                          )
                        }
                      >
                        查看请求详情
                      </Button>
                    }
                  />
                </PagePanel>
              </div>
            );
          }
          return (
            <TraceSpanDetail
              trace={trace}
              span={span}
              back={back}
              requestPath={requestPath}
              spanPath={(id) =>
                rebaseAdminHref(spanDetailPath(tenantId, requestId, id), location.pathname)
              }
            />
          );
        }}
      </DataProDetail>
    </ProPageContainer>
  );
}
