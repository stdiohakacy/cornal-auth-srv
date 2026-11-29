import type { NextFunction, Request, Response } from 'express';
import type { AppMetrics } from './app-metrics.js';

type Routed = { baseUrl: string; route?: { path?: unknown } | undefined };

/**
 * The Express route template; unmatched paths share one label so scanners add no series.
 * Wildcard templates are Nest's not-found catch-all (`{/*splat}`): no real route uses one.
 */
export function routeLabel(req: Routed): string {
  const path = req.route?.path;
  return typeof path === 'string' && !path.includes('*')
    ? `${req.baseUrl}${path}`
    : 'unmatched';
}

export function createHttpMetricsMiddleware(metrics: AppMetrics) {
  return (req: Request, res: Response, next: NextFunction): void => {
    const stop = metrics.httpDuration.startTimer();
    res.once('finish', () => {
      const route = routeLabel(req);
      stop({ method: req.method, route });
      metrics.httpRequests.inc({
        method: req.method,
        route,
        status: String(res.statusCode),
      });
    });
    next();
  };
}
