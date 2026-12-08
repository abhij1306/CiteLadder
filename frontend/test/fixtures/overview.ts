import { http } from 'msw';

export function pendingOverviewHandlers(asked: string[]) {
  return [
    http.get('/api/v1/*', ({ request }) => {
      asked.push(new URL(request.url).pathname.replace(/^\/api\/v1\/projects\/[^/]+\//u, ''));
      return new Promise<never>(() => {});
    }),
  ];
}
