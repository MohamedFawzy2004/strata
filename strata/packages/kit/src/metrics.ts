// Prometheus metrics. Labels are bounded: service, method, route template, code class.
// Never use file IDs, chunk IDs, emails, paths or request IDs as labels.
import client from 'prom-client';

export interface Metrics {
  registry: client.Registry;
  ready: client.Gauge;
  observeHttp(method: string, route: string, status: number, seconds: number): void;
  counter(name: string, help: string, labelNames?: string[]): client.Counter;
  gauge(name: string, help: string, labelNames?: string[]): client.Gauge;
  histogram(name: string, help: string, labelNames: string[], buckets: number[]): client.Histogram;
}

export function createMetrics(service: string): Metrics {
  const registry = new client.Registry();
  registry.setDefaultLabels({ service });
  client.collectDefaultMetrics({ register: registry, prefix: 'strata_process_' });

  const requests = new client.Counter({
    name: 'strata_http_requests_total',
    help: 'HTTP requests handled, by route template and status class.',
    labelNames: ['method', 'route', 'code_class'],
    registers: [registry],
  });
  const duration = new client.Histogram({
    name: 'strata_http_duration_seconds',
    help: 'HTTP request duration in seconds.',
    labelNames: ['method', 'route', 'code_class'],
    buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2, 5],
    registers: [registry],
  });
  const ready = new client.Gauge({
    name: 'strata_ready',
    help: '1 when the last readiness evaluation succeeded.',
    registers: [registry],
  });

  return {
    registry,
    ready,
    observeHttp(method, route, status, seconds) {
      const labels = { method, route, code_class: `${Math.floor(status / 100)}xx` };
      requests.inc(labels);
      duration.observe(labels, seconds);
    },
    counter: (name, help, labelNames = []) => new client.Counter({ name, help, labelNames, registers: [registry] }),
    gauge: (name, help, labelNames = []) => new client.Gauge({ name, help, labelNames, registers: [registry] }),
    histogram: (name, help, labelNames, buckets) =>
      new client.Histogram({ name, help, labelNames, buckets, registers: [registry] }),
  };
}
