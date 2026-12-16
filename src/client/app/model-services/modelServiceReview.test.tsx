import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import { reviewModelServiceEndpoints } from './modelServiceReview';

afterEach(cleanup);

it('shows the websites the connection setup opens next to the endpoints that receive keys', async () => {
  render(<div />);
  const approved = reviewModelServiceEndpoints([
    {
      kind: 'model-service',
      descriptor: {
        declaration: {
          id: 'Model/acme/inference',
          spec: {
            credentials: { key: { label: 'Acme Key' } },
            services: {
              extension: {
                routes: {
                  score: {
                    endpoint: 'main',
                    operations: { 'model.score': '1.2.0' },
                    operationSchemas: { 'model.score': { path: '/score/items' } },
                    adapter: {
                      protocol: 'acme.v1',
                      module: 'score.js',
                      path: '/score',
                      poll: { path: '/jobs/status', intervalMs: 1000, maxAttempts: 5 }
                    }
                  }
                }
              }
            },
            endpoints: {
              main: {
                baseUrl: 'https://inference.acme.example/v1',
                credentialOptions: ['key'],
                connection: {
                  credentialUrl: 'https://console.acme.example/keys',
                  documentationUrl: 'https://console.acme.example/models'
                }
              }
            }
          }
        }
      }
    }
  ]);
  expect(await screen.findByText('inference.acme.example')).toBeTruthy();
  expect(screen.getByText(/隔离环境/)).toBeTruthy();
  for (const text of [
    'score.js',
    'acme.v1',
    '/score',
    '/score/items',
    'POST /jobs/status',
    'model.score @ 1.2.0'
  ])
    expect(screen.getByText(text)).toBeTruthy();
  expect(screen.getByText('连接向导会引导成员打开以下网站：')).toBeTruthy();
  expect(screen.getByText('console.acme.example').parentElement?.textContent).toBe(
    'console.acme.example · 获取 API Key、模型文档'
  );
  fireEvent.click(screen.getByRole('button', { name: '取消' }));
  expect(await approved).toBe(false);
});
