import { Counter, Histogram } from 'prom-client';
import type { MetricsRegistry } from './metrics-registry.js';

/**
 * auth-srv's own metrics (catalog: docs/ops/metrics.md). Labels are bounded sets: route
 * templates, error codes, event types, failure reasons; never ids or user data.
 */
export class AppMetrics {
  readonly httpRequests: Counter<'method' | 'route' | 'status'>;
  readonly httpDuration: Histogram<'method' | 'route'>;
  readonly domainErrors: Counter<'code'>;
  readonly domainEvents: Counter<'type'>;
  readonly loginFailures: Counter<'reason'>;
  readonly auditRowsWritten: Counter;
  readonly auditBatchFailures: Counter;

  constructor(registry: MetricsRegistry) {
    const registers = [registry];
    this.httpRequests = new Counter({
      name: 'http_requests_total',
      help: 'HTTP requests by method, route template and status',
      labelNames: ['method', 'route', 'status'],
      registers,
    });
    this.httpDuration = new Histogram({
      name: 'http_request_duration_seconds',
      help: 'HTTP request latency by method and route template',
      labelNames: ['method', 'route'],
      buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.2, 0.3, 0.5, 1, 2.5, 5],
      registers,
    });
    this.domainErrors = new Counter({
      name: 'auth_domain_errors_total',
      help: 'Domain error responses by stable error code',
      labelNames: ['code'],
      registers,
    });
    this.domainEvents = new Counter({
      name: 'auth_domain_events_total',
      help: 'Domain events written to the outbox (published or audited) by type',
      labelNames: ['type'],
      registers,
    });
    this.loginFailures = new Counter({
      name: 'auth_login_failures_total',
      help: 'Failed logins by reason (credential-stuffing signal for the WAF CAPTCHA)',
      labelNames: ['reason'],
      registers,
    });
    this.auditRowsWritten = new Counter({
      name: 'audit_rows_written_total',
      help: 'Rows inserted into audit_logs by the audit writer',
      registers,
    });
    this.auditBatchFailures = new Counter({
      name: 'audit_batch_failures_total',
      help: 'Audit writer batches that failed and were redelivered',
      registers,
    });
  }
}
