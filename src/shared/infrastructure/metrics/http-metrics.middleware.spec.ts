import { routeLabel } from './http-metrics.middleware.js';

describe('routeLabel', () => {
  it('uses the matched route template, never the raw path', () => {
    expect(
      routeLabel({ baseUrl: '', route: { path: '/iam/orgs/:orgId/audit' } }),
    ).toBe('/iam/orgs/:orgId/audit');
    expect(routeLabel({ baseUrl: '/v1', route: { path: '/x/:id' } })).toBe(
      '/v1/x/:id',
    );
  });

  it('is "unmatched" when no route handled the request', () => {
    expect(routeLabel({ baseUrl: '', route: undefined })).toBe('unmatched');
    // Nest's not-found catch-all (Express 5 path syntax)
    expect(routeLabel({ baseUrl: '', route: { path: '{/*splat}' } })).toBe(
      'unmatched',
    );
  });
});
