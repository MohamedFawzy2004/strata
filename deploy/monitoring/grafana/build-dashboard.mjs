#!/usr/bin/env node
// Generates grafana/dashboards/strata-overview.json (committed). Edit this file, then run:
//   node deploy/monitoring/grafana/build-dashboard.mjs
// Every query uses metric names exported by the services (packages/kit/src/metrics.ts and each
// services/*/src/app.ts). Note: prom-client default metrics carry the kit prefix in front of their own
// name, e.g. strata_process_process_cpu_seconds_total. Labels used: service, pod (target labels), node_id, result, status, mode,
// code_class, route (metric labels). The same dashboard serves the Kubernetes and the local stack.
import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

// Palette: validated with the dataviz validator against Grafana's dark panel surface (#181b1f):
// lightness band, chroma floor, adjacent CVD separation (worst 8.8), normal-vision floor, 3:1 contrast.
const C = { cyan: '#13a8c8', indigo: '#6672f2', amber: '#c88a1e', magenta: '#c95aa8', green: '#2f9e66' };
const ICE = '#e6f2f8'; // text / neutral value ink
const STATUS = { good: '#0aac23', warning: '#fbb315', critical: '#dc3c3d', off: '#2c323a' };
const SERVICE = { auth: C.cyan, metadata: C.indigo, registry: C.amber, replication: C.magenta, storage: C.green };
const NODE = { 'storage-0': C.cyan, 'storage-1': C.indigo, 'storage-2': C.magenta }; // validated 3-slot subset
const PCT = { p50: '#0b6e84', p95: C.cyan, p99: '#9be7f5' }; // one hue, dark -> light = more extreme

const DS = { type: 'prometheus', uid: 'strata-prometheus' };
const BUSINESS = 'route!~"/health|/ready|/openapi.json|/metrics"'; // probes and scrapes are not traffic

let id = 0;
let y = 0;
const panels = [];
const q = (expr, legendFormat = '', extra = {}) => ({ datasource: DS, expr, legendFormat, refId: String.fromCharCode(65 + (q.n = (q.n ?? -1) + 1) % 26), ...extra });
const color = (c) => ({ id: 'color', value: { mode: 'fixed', fixedColor: c } });
const byName = (name, ...props) => ({ matcher: { id: 'byName', options: name }, properties: props });
const byRegexp = (re, ...props) => ({ matcher: { id: 'byRegexp', options: re }, properties: props });
const serviceOverrides = (kind = 'name') =>
  Object.entries(SERVICE).map(([s, c]) => (kind === 'name' ? byName(s, color(c)) : byRegexp(`^${s}(-.*)?$`, color(c))));
const nodeOverrides = () => Object.entries(NODE).map(([n, c]) => byName(n, color(c)));
const thresholds = (...steps) => ({ mode: 'absolute', steps: steps.map(([c, v]) => ({ color: c, value: v })) });

function row(title) {
  panels.push({ id: ++id, type: 'row', title, collapsed: false, panels: [], gridPos: { h: 1, w: 24, x: 0, y } });
  y += 1;
}

// Lays panels left to right; a new line starts when the width runs out.
let x = 0;
let lineH = 0;
function place(w, h) {
  if (x + w > 24) {
    y += lineH;
    x = 0;
    lineH = 0;
  }
  const pos = { h, w, x, y };
  x += w;
  lineH = Math.max(lineH, h);
  return pos;
}
function endLine() {
  y += lineH;
  x = 0;
  lineH = 0;
}

function stat({ title, description, targets, unit = 'short', decimals, w = 4, h = 4, sparkline = false, fixed, steps }) {
  q.n = -1;
  panels.push({
    id: ++id,
    type: 'stat',
    title,
    description,
    datasource: DS,
    gridPos: place(w, h),
    targets,
    fieldConfig: {
      defaults: {
        unit,
        decimals,
        color: fixed ? { mode: 'fixed', fixedColor: fixed } : { mode: 'thresholds' },
        thresholds: steps ? thresholds(...steps) : thresholds([ICE, null]),
        mappings: [],
      },
      overrides: [],
    },
    options: {
      reduceOptions: { calcs: ['lastNotNull'], fields: '', values: false },
      orientation: 'auto',
      textMode: 'value',
      wideLayout: true,
      justifyMode: 'center',
      // threshold-coloured tiles colour the value (state); neutral tiles keep text ink and colour the sparkline
      colorMode: steps ? 'value' : 'none',
      graphMode: sparkline ? 'area' : 'none',
      showPercentChange: false,
    },
  });
}

function timeseries({ title, description, targets, unit = 'short', w = 12, h = 8, overrides = [], bars = false, stack = false, min = 0, decimals, noValue }) {
  q.n = -1;
  panels.push({
    id: ++id,
    type: 'timeseries',
    title,
    description,
    datasource: DS,
    gridPos: place(w, h),
    targets,
    fieldConfig: {
      defaults: {
        unit,
        decimals,
        min,
        noValue,
        color: { mode: 'fixed', fixedColor: C.cyan },
        custom: {
          drawStyle: bars ? 'bars' : 'line',
          lineWidth: 2,
          lineInterpolation: 'smooth',
          fillOpacity: bars ? 85 : 6,
          gradientMode: bars ? 'none' : 'opacity',
          showPoints: 'never',
          pointSize: 8,
          spanNulls: false,
          axisBorderShow: false,
          axisPlacement: 'auto',
          axisSoftMin: 0,
          barAlignment: 0,
          stacking: { mode: stack ? 'normal' : 'none', group: 'A' },
          thresholdsStyle: { mode: 'off' },
          lineStyle: { fill: 'solid' },
        },
        thresholds: thresholds([ICE, null]),
        mappings: [],
      },
      overrides,
    },
    options: {
      // A table legend with the last and peak values lets a reader quote numbers from a screenshot.
      legend: { showLegend: true, displayMode: 'table', placement: 'bottom', calcs: ['lastNotNull', 'max'] },
      tooltip: { mode: 'multi', sort: 'desc' },
    },
  });
}

function bargauge({ title, description, targets, unit = 'short', w = 8, h = 8, overrides = [] }) {
  q.n = -1;
  panels.push({
    id: ++id,
    type: 'bargauge',
    title,
    description,
    datasource: DS,
    gridPos: place(w, h),
    targets: targets.map((t) => ({ ...t, instant: true, range: false })),
    fieldConfig: {
      defaults: { unit, min: 0, color: { mode: 'fixed', fixedColor: C.cyan }, thresholds: thresholds([C.cyan, null]), mappings: [] },
      overrides,
    },
    options: {
      reduceOptions: { calcs: ['lastNotNull'], fields: '', values: false },
      orientation: 'horizontal',
      displayMode: 'basic',
      valueMode: 'text',
      namePlacement: 'top',
      showUnfilled: true,
      sizing: 'manual',
      minVizHeight: 16,
      maxVizHeight: 28,
      minVizWidth: 8,
      legend: { showLegend: false },
    },
  });
}

function stateTimeline({ title, description, targets, w = 12, h = 6, mappings }) {
  q.n = -1;
  panels.push({
    id: ++id,
    type: 'state-timeline',
    title,
    description,
    datasource: DS,
    gridPos: place(w, h),
    targets,
    fieldConfig: {
      defaults: {
        // fixed, not 'thresholds': with merged values a thresholds colour mode makes the state timeline show
        // threshold ranges ("-∞+") instead of the value mappings below
        color: { mode: 'fixed', fixedColor: STATUS.off },
        thresholds: thresholds([STATUS.off, null]),
        mappings,
        custom: { fillOpacity: 85, lineWidth: 0, hideFrom: { legend: false, tooltip: false, viz: false } },
      },
      overrides: [],
    },
    options: {
      showValue: 'auto',
      rowHeight: 0.8,
      mergeValues: true,
      alignValue: 'left',
      legend: { showLegend: false },
      tooltip: { mode: 'single', sort: 'none' },
    },
  });
}

// State is always text + colour, never colour alone.
const UP_DOWN = [{ type: 'value', options: { 0: { text: 'DOWN', color: STATUS.critical, index: 0 }, 1: { text: 'UP', color: STATUS.good, index: 1 } } }];
const CHAOS = [{ type: 'value', options: { 0: { text: 'off', color: STATUS.off, index: 0 }, 1: { text: 'ACTIVE', color: STATUS.warning, index: 1 } } }];

// ---------------------------------------------------------------- Service level
row('Service level');
stat({
  title: 'Availability (targets up)',
  description: 'Share of the application pods whose /metrics answered on the last scrape (Prometheus `up`).',
  targets: [q('avg(up{job="strata"})')],
  unit: 'percentunit',
  decimals: 1,
  steps: [[STATUS.critical, null], [STATUS.warning, 0.9], [STATUS.good, 0.999]],
});
stat({
  title: 'Storage nodes UP (of 3)',
  description: 'Nodes the Registry considers UP (fresh heartbeat within 15 s). Max across Registry pods.',
  targets: [q('sum(max by (node_id) (strata_node_up))')],
  steps: [[STATUS.critical, null], [STATUS.warning, 2], [STATUS.good, 3]],
});
stat({
  title: 'Under-replicated chunks',
  description: 'Chunks of available files with fewer verified replicas on UP nodes than the factor (2).',
  targets: [q('max(strata_under_replicated_chunks)')],
  steps: [[STATUS.good, null], [STATUS.warning, 1]],
});
stat({
  title: 'Requests / s',
  description: 'Business requests across all services (probes, scrapes and /openapi.json excluded).',
  targets: [q(`sum(rate(strata_http_requests_total{${BUSINESS}}[1m]))`)],
  unit: 'reqps',
  decimals: 1,
  sparkline: true,
  fixed: C.cyan,
});
stat({
  title: '5xx error ratio',
  description: 'Server errors as a share of business requests over the last minute.',
  targets: [q(`sum(rate(strata_http_requests_total{code_class="5xx",${BUSINESS}}[1m])) / clamp_min(sum(rate(strata_http_requests_total{${BUSINESS}}[1m])), 1e-9)`)],
  unit: 'percentunit',
  decimals: 2,
  steps: [[STATUS.good, null], [STATUS.warning, 0.01], [STATUS.critical, 0.05]],
});
stat({
  title: 'p95 latency',
  description: 'p95 of business request duration across all services (histogram buckets 5 ms to 5 s).',
  targets: [q(`histogram_quantile(0.95, sum by (le) (rate(strata_http_duration_seconds_bucket{${BUSINESS}}[1m])))`)],
  unit: 's',
  decimals: 3,
  sparkline: true,
  // Green under 0.5 s, amber to 2 s, red beyond: a 1 MiB chunk upload through three hops should stay well under 2 s.
  steps: [[STATUS.good, null], [STATUS.warning, 0.5], [STATUS.critical, 2]],
});
endLine();

// ---------------------------------------------------------------- Traffic
row('Traffic');
timeseries({
  title: 'Request rate by service',
  description: 'Business requests per second, by service.',
  targets: [q(`sum by (service) (rate(strata_http_requests_total{${BUSINESS}}[1m]))`, '{{service}}')],
  unit: 'reqps',
  overrides: serviceOverrides(),
});
timeseries({
  title: 'Latency percentiles (p50 / p95 / p99)',
  description: 'All business routes. histogram_quantile over the summed bucket rates; one axis, seconds.',
  targets: ['0.5', '0.95', '0.99'].map((p) =>
    q(`histogram_quantile(${p}, sum by (le) (rate(strata_http_duration_seconds_bucket{${BUSINESS}}[1m])))`, `p${Number(p) * 100}`)),
  unit: 's',
  overrides: Object.entries(PCT).map(([n, c]) => byName(n, color(c))),
});
timeseries({
  title: 'Upload and download throughput',
  description: 'Completed uploads and downloads per second, by outcome (Metadata). Failure outcomes are dashed.',
  targets: [
    q('sum by (result) (rate(strata_uploads_total[1m]))', 'upload {{result}}'),
    q('sum by (result) (rate(strata_downloads_total[1m]))', 'download {{result}}'),
  ],
  unit: 'ops',
  overrides: [
    byName('upload available', color(C.cyan)),
    byName('download ok', color(C.indigo)),
    byRegexp('^(upload failed|download (unavailable|aborted))$', color(STATUS.critical), { id: 'custom.lineStyle', value: { fill: 'dash', dash: [8, 6] } }),
  ],
});
timeseries({
  title: 'Errors by service (4xx dashed, 5xx solid)',
  description: 'Client (4xx) and server (5xx) responses per second. 4xx includes expected rejections such as 401 and 409.',
  targets: [q(`sum by (service, code_class) (rate(strata_http_requests_total{code_class=~"4xx|5xx",${BUSINESS}}[1m]))`, '{{service}} {{code_class}}')],
  unit: 'reqps',
  overrides: [
    // Grafana's byRegexp must match the whole display name
    ...Object.entries(SERVICE).map(([s, c]) => byRegexp(`${s} .*`, color(c))),
    byRegexp('.* 4xx', { id: 'custom.lineStyle', value: { fill: 'dash', dash: [8, 6] } }),
  ],
});
endLine();

// ---------------------------------------------------------------- Storage and replication
row('Storage and replication');
bargauge({
  title: 'Storage used per node',
  description: 'Bytes on each node volume, as reported by the node itself.',
  targets: [q('max by (node_id) (strata_storage_used_bytes{service="storage"})', '{{node_id}}')],
  unit: 'bytes',
  overrides: nodeOverrides(),
});
bargauge({
  title: 'Replica distribution',
  description: 'Verified chunk replicas held by each node, from the Metadata location table.',
  targets: [q('max by (node_id) (strata_chunk_locations)', '{{node_id}}')],
  overrides: nodeOverrides(),
});
timeseries({
  title: 'Bytes stored per node',
  description: 'Node volume usage over time: rises with uploads and repairs, falls after cleanup.',
  targets: [q('max by (node_id) (strata_storage_used_bytes{service="storage"})', '{{node_id}}')],
  unit: 'bytes',
  w: 8,
  overrides: nodeOverrides(),
});
timeseries({
  title: 'Under-replicated chunks and pending cleanup',
  description: 'Chunks below the factor (Metadata) and physical deletes still queued (cleanup_queue).',
  targets: [q('max(strata_under_replicated_chunks)', 'under-replicated chunks'), q('max(strata_cleanup_pending)', 'cleanup pending')],
  w: 8,
  overrides: [byName('under-replicated chunks', color(C.amber)), byName('cleanup pending', color(C.indigo))],
});
timeseries({
  title: 'Repairs by result',
  description: 'Repair attempts finished by the Replication workers, per rate interval.',
  targets: [q('sum by (result) (increase(strata_repairs_total[$__rate_interval]))', '{{result}}')],
  bars: true,
  stack: true,
  w: 8,
  overrides: [byName('success', color(C.cyan)), byName('already_satisfied', color(C.indigo)), byName('retry', color(C.amber))],
});
timeseries({
  title: 'Open replication tasks by state',
  description: 'Non-terminal tasks (PENDING, RUNNING, RETRY_WAIT) and FAILED, from the replication_tasks table.',
  targets: [q('max by (status) (strata_replication_tasks{status=~"PENDING|RUNNING|RETRY_WAIT|FAILED"})', '{{status}}')],
  w: 8,
  noValue: 'No open tasks',
  overrides: [
    byName('PENDING', color(C.indigo)),
    byName('RUNNING', color(C.cyan)),
    byName('RETRY_WAIT', color(C.amber)),
    byName('FAILED', color(STATUS.critical)),
  ],
});
endLine();

// ---------------------------------------------------------------- Membership, chaos and recovery
row('Membership, chaos and recovery');
stateTimeline({
  title: 'Storage node health (Registry view)',
  description: 'UP while heartbeats are fresh; DOWN once the 15 s expiry passes.',
  targets: [q('max by (node_id) (strata_node_up)', '{{node_id}}')],
  mappings: UP_DOWN,
});
stateTimeline({
  title: 'Chaos rules',
  description: 'Latency and error-rate rules on each node (object IO only; heartbeats and probes are never affected).',
  targets: [q('max by (node_id, mode) (strata_chaos_active)', '{{node_id}} {{mode}}')],
  mappings: CHAOS,
});
timeseries({
  title: 'Recovery timeline',
  description: 'Failure and recovery events per rate interval, with the under-replicated count. Dashboard annotations mark DOWN transitions and chaos.',
  targets: [
    q('sum(increase(strata_node_down_transitions_total[$__rate_interval]))', 'DOWN transitions'),
    q('sum(increase(strata_repairs_total{result="success"}[$__rate_interval]))', 'repairs succeeded'),
    q('max(strata_under_replicated_chunks)', 'under-replicated chunks'),
    q('sum(increase(strata_chaos_injections_total[$__rate_interval]))', 'chaos faults injected'),
  ],
  overrides: [
    byName('DOWN transitions', color(STATUS.critical)),
    byName('repairs succeeded', color(C.cyan)),
    byName('under-replicated chunks', color(C.amber)),
    byName('chaos faults injected', color(C.magenta)),
  ],
});
timeseries({
  title: 'Heartbeats and NodeDown delivery',
  description: 'Heartbeats accepted or refused by the Registry, heartbeat failures seen by nodes, and NodeDown event deliveries.',
  targets: [
    q('sum by (result) (rate(strata_heartbeats_total[1m]))', 'heartbeat {{result}}'),
    q('sum(rate(strata_heartbeat_failures_total[1m]))', 'heartbeat failures (node side)'),
    q('sum by (result) (rate(strata_outbox_deliveries_total[1m]))', 'NodeDown {{result}}'),
  ],
  unit: 'ops',
  overrides: [
    byName('heartbeat accepted', color(C.green)),
    byRegexp('^heartbeat (unknown|.*_.*)$', color(C.amber)),
    byName('heartbeat failures (node side)', color(STATUS.critical)),
    byRegexp('^NodeDown ', color(C.magenta)),
  ],
});
endLine();

// ---------------------------------------------------------------- Resources
row('Resources');
timeseries({
  title: 'CPU per pod (share of one core)',
  description: 'Process CPU seconds per second. Colour follows the service; the legend names each pod.',
  targets: [q('sum by (pod) (rate(strata_process_process_cpu_seconds_total{job="strata"}[1m]))', '{{pod}}')],
  unit: 'percentunit',
  w: 8,
  overrides: serviceOverrides('regexp'),
});
timeseries({
  title: 'Memory (RSS) per pod',
  description: 'Resident memory of each service process. Pod limits: 256 MiB (384 MiB for Metadata).',
  targets: [q('max by (pod) (strata_process_process_resident_memory_bytes{job="strata"})', '{{pod}}')],
  unit: 'bytes',
  w: 8,
  overrides: serviceOverrides('regexp'),
});
stateTimeline({
  title: 'Scrape target health',
  description: 'Per pod. A gap followed by a new pod name is a replaced pod; DOWN is a missed scrape.',
  targets: [q('max by (pod) (up{job="strata"})', '{{pod}}')],
  mappings: UP_DOWN,
  w: 8,
  h: 8,
});
endLine();

const annotation = (name, expr, iconColor, title) => ({
  name,
  datasource: DS,
  enable: true,
  iconColor,
  expr,
  step: '5s',
  titleFormat: title,
  textFormat: '',
  useValueForTime: false,
  target: { refId: name },
});

const dashboard = {
  uid: 'strata-overview',
  title: 'Strata · distributed storage overview',
  description: 'Availability, traffic, latency, storage, replication, membership, chaos and recovery for the Strata services.',
  tags: ['strata', 'distributed-storage'],
  editable: false,
  graphTooltip: 1, // shared crosshair across panels
  timezone: 'browser',
  refresh: '10s',
  time: { from: 'now-30m', to: 'now' },
  timepicker: { refresh_intervals: ['5s', '10s', '30s', '1m', '5m'] },
  schemaVersion: 41,
  version: 1,
  links: [],
  templating: { list: [] },
  annotations: {
    list: [
      { builtIn: 1, datasource: { type: 'grafana', uid: '-- Grafana --' }, enable: true, hide: true, iconColor: 'rgba(0, 211, 255, 1)', name: 'Annotations & Alerts', type: 'dashboard' },
      annotation('Node DOWN', 'sum(increase(strata_node_down_transitions_total[15s])) > 0', STATUS.critical, 'Storage node marked DOWN'),
      annotation('Chaos active', 'sum(strata_chaos_active) > 0', STATUS.warning, 'Chaos rule active'),
    ],
  },
  panels,
};

// --stdout prints the JSON instead of writing it (CI compares it with the committed file).
if (process.argv.includes('--stdout')) {
  process.stdout.write(JSON.stringify(dashboard, null, 2) + '\n');
  process.exit(0);
}
const out = fileURLToPath(new URL('./dashboards/strata-overview.json', import.meta.url));
writeFileSync(out, JSON.stringify(dashboard, null, 2) + '\n');
console.log(`wrote ${out.split(/[\\/]/).slice(-3).join('/')}: ${panels.filter((p) => p.type !== 'row').length} panels`);
