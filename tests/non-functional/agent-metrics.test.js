/**
 * Tests for agent-side RED metrics (agent_metrics).
 *
 * When a span ends, the bundle makes traces.span.metrics.{calls,duration} from it.
 * This copies the Observe `spanmetrics` connector. These tests load the compiled
 * bundle, drive it to a final flush, and read the OTLP payloads from the fetch mock.
 *
 * This file is separate from bundle-integration.test.js, because an OTLP export
 * in jsdom completes only in an exact environment. See the beforeAll notes below.
 */

const fs = require('fs');
const path = require('path');

const BUNDLE_PATH = path.join(__dirname, '../../dist/observe-brum.js');
if (!fs.existsSync(BUNDLE_PATH)) throw new Error('Bundle not found. Run ./build.sh first.');
const BUNDLE = fs.readFileSync(BUNDLE_PATH, 'utf8');

beforeAll(() => {
  // Without PerformanceObserver, instrumentation-fetch does not patch fetch
  // ("intended for web usage only"). The CLIENT span tests need this stub.
  // Its resource observer never fires. This is not a problem, because the
  // bundle closes all open spans on pagehide.
  if (typeof global.PerformanceObserver === 'undefined') {
    global.PerformanceObserver = class {
      constructor(cb) { this.callback = cb; }
      observe() {}
      disconnect() {}
      takeRecords() { return []; }
    };
    global.PerformanceObserver.supportedEntryTypes = ['resource', 'navigation', 'paint'];
  }

  // The patched fetch first runs `args[0] instanceof Request`. jsdom has no
  // global Request. Without one, each fetch, including each OTLP export, throws
  // ReferenceError. The transport then hides the error as an export failure.
  // Only the global must exist. The tests always pass a string URL, so nothing
  // constructs the class.
  if (typeof global.Request === 'undefined') global.Request = class Request {};

  global.PerformanceResourceTiming = class PerformanceResourceTiming {};
  // The web-vitals attribution build checks entries against this class.
  global.PerformanceNavigationTiming = class PerformanceNavigationTiming {};
  Object.defineProperty(document, 'visibilityState', { writable: true, value: 'visible' });

  // setup.js supplies only now() and timeOrigin. web-vitals also needs the entry lookups.
  global.performance.getEntriesByType = () => [];
  global.performance.getEntriesByName = () => [];
});

let fetchMock;

// The OTLP serialiser gives the transport a Uint8Array, not a string.
const bodyJson = (body) => {
  const text = typeof body === 'string' ? body : new TextDecoder().decode(body);
  return JSON.parse(text);
};

const attrsOf = (list) => {
  const out = {};
  for (const a of list || []) {
    const v = a.value || {};
    out[a.key] = v.stringValue ?? v.intValue ?? v.doubleValue ?? v.boolValue;
  }
  return out;
};

const exportedPoints = () => {
  const out = [];
  for (const call of fetchMock.mock.calls) {
    if (!String(call[0]).endsWith('/v1/metrics')) continue;
    let payload;
    try { payload = bodyJson(call[1].body); } catch (_) { continue; }
    for (const rm of payload.resourceMetrics || []) {
      const resourceAttrs = attrsOf((rm.resource || {}).attributes);
      for (const sm of rm.scopeMetrics || []) {
        for (const m of sm.metrics || []) {
          const kind = m.sum ? 'sum' : (m.exponentialHistogram ? 'exponentialHistogram' : 'histogram');
          const dps = (m.sum || m.exponentialHistogram || m.histogram || {}).dataPoints || [];
          for (const dp of dps) {
            out.push({
              name: m.name,
              unit: m.unit,
              type: kind,
              attrs: attrsOf(dp.attributes),
              resourceAttrs,
              value: dp.asInt ?? dp.asDouble,
              count: dp.count,
            });
          }
        }
      }
    }
  }
  return out;
};

const exportedSpans = () => {
  const out = [];
  for (const call of fetchMock.mock.calls) {
    if (!String(call[0]).endsWith('/v1/traces')) continue;
    let payload;
    try { payload = bodyJson(call[1].body); } catch (_) { continue; }
    for (const rs of payload.resourceSpans || []) {
      for (const ss of rs.scopeSpans || []) {
        for (const span of ss.spans || []) out.push(span);
      }
    }
  }
  return out;
};

const exportedResources = (signal) => {
  const key = { traces: 'resourceSpans', metrics: 'resourceMetrics', logs: 'resourceLogs' }[signal];
  const out = [];
  for (const call of fetchMock.mock.calls) {
    if (!String(call[0]).endsWith(`/v1/${signal}`)) continue;
    let payload;
    try { payload = bodyJson(call[1].body); } catch (_) { continue; }
    for (const r of payload[key] || []) out.push(attrsOf((r.resource || {}).attributes));
  }
  return out;
};

const settle = async (ticks = 8) => {
  for (let i = 0; i < ticks; i++) await new Promise((r) => setTimeout(r, 0));
};

const boot = async ({ agentMetrics, config = {}, call, before } = {}) => {
  delete window.OBSERVE_BRUM;
  delete window.__ogm;
  // Each eval registers the OTel global API again. We clear it, so that no load
  // creates instruments on the provider of an earlier load.
  delete global[Symbol.for('opentelemetry.js.api.1')];
  jest.resetModules();

  fetchMock = jest.fn((input) =>
    Promise.resolve({
      ok: true,
      status: 200,
      statusText: 'OK',
      // A real Response always has `url`, the final URL of the request.
      // instrumentation-fetch reads response.url in _addFinalSpanAttributes to set
      // server.address. Without it, the host is the page host.
      url: typeof input === 'string' ? input : (input && input.url) || '',
      headers: { get: () => null },
      text: () => Promise.resolve(''),
      clone() { return this; },
    })
  );
  global.fetch = fetchMock;

  window.OBSERVE_BRUM = {
    endpoint: 'http://localhost:4318',
    service_name: 'test-app',
    traces: true,
    metrics: true,
    logs: false,
    // These signals are off, so that the metrics payload holds only RED metrics.
    cwv_metrics: false,
    errors: false,
    console_capture: false,
    ...config,
    ...(agentMetrics === undefined ? {} : { agent_metrics: agentMetrics }),
  };

  // eslint-disable-next-line no-eval
  eval(BUNDLE);

  if (call) {
    try { await window.fetch(call, { method: 'GET' }); } catch (_) { /* mock response */ }
    await settle(2);
  }

  if (before) { before(); await settle(2); }

  // pagehide ends page_view and closes all open spans, so the fetch span gets metered.
  // Then it flushes traces, logs and metrics.
  window.dispatchEvent(new Event('pagehide'));
  await settle();
};

const redPoints = () => exportedPoints().filter((p) => p.name.startsWith('traces.span.metrics.'));

describe('agent_metrics is opt-in', () => {
  test('omitting agent_metrics emits no RED metrics', async () => {
    await boot({ agentMetrics: undefined });
    expect(redPoints()).toHaveLength(0);
  });

  test('agent_metrics.enabled false emits no RED metrics', async () => {
    await boot({ agentMetrics: { enabled: false } });
    expect(redPoints()).toHaveLength(0);
  });

  test('metrics: false suppresses RED metrics even when enabled', async () => {
    await boot({ agentMetrics: { enabled: true }, config: { metrics: false } });
    expect(redPoints()).toHaveLength(0);
  });

  test('existing web.vitals.* metrics still work alongside RED metrics', async () => {
    // This proves that the RED Views do not stop the default aggregation of other
    // instruments. web-vitals needs a Navigation Timing entry to report TTFB.
    // jsdom does not supply one, so we stub it. The outbound call makes boot wait
    // before pagehide, so the delayed onTTFB report is buffered before the flush.
    const navEntry = { entryType: 'navigation', name: 'http://localhost/test.html', type: 'navigate', startTime: 0, responseStart: 5, activationStart: 0 };
    const origEntries = global.performance.getEntriesByType;
    global.performance.getEntriesByType = (type) => (type === 'navigation' ? [navEntry] : []);
    try {
      await boot({ agentMetrics: { enabled: true }, config: { cwv_metrics: true }, call: 'http://api.example.com/api/accounts' });
      expect(redPoints().length).toBeGreaterThan(0);
      expect(exportedPoints().some((p) => p.name.startsWith('web.vitals.'))).toBe(true);
    } finally {
      global.performance.getEntriesByType = origEntries;
    }
  });
});

describe('emitted streams and instrument shape', () => {
  test('emits all four connector-compatible metric names', async () => {
    await boot({ agentMetrics: { enabled: true } });
    const names = new Set(redPoints().map((p) => p.name));
    expect(names).toContain('traces.span.metrics.calls');
    expect(names).toContain('traces.span.metrics.duration');
    expect(names).toContain('traces.span.metrics.calls.summary');
    expect(names).toContain('traces.span.metrics.duration.summary');
  });

  test('calls is a sum; duration is an exponential histogram in ms', async () => {
    await boot({ agentMetrics: { enabled: true } });
    const points = redPoints();

    const calls = points.find((p) => p.name === 'traces.span.metrics.calls');
    expect(calls.type).toBe('sum');

    const dur = points.find((p) => p.name === 'traces.span.metrics.duration');
    expect(dur.unit).toBe('ms');
    // This matches the Observe collector, which sets histogram.exponential.max_size: 100.
    expect(dur.type).toBe('exponentialHistogram');
  });

  test('summary_stream: false emits the full streams only', async () => {
    await boot({ agentMetrics: { enabled: true, summary_stream: false } });
    const names = new Set(redPoints().map((p) => p.name));
    expect(names).toContain('traces.span.metrics.calls');
    expect(names).toContain('traces.span.metrics.duration');
    expect(names).not.toContain('traces.span.metrics.calls.summary');
    expect(names).not.toContain('traces.span.metrics.duration.summary');
  });

  test('service identity travels on the resource, not on the datapoints', async () => {
    // This matches resource_metrics_key_attributes, a small and stable resource identity.
    await boot({ agentMetrics: { enabled: true }, config: { service_version: '9.9.9' } });
    const p = redPoints()[0];
    expect(p.resourceAttrs['service.name']).toBe('test-app');
    expect(p.resourceAttrs['service.version']).toBe('9.9.9');
    expect(p.resourceAttrs['deployment.environment.name']).toBe('production');
    expect(p.attrs['service.name']).toBeUndefined();
  });

  test('service.namespace is an empty string on the resource when unconfigured', async () => {
    await boot({ agentMetrics: { enabled: true } });
    const p = redPoints()[0];
    expect(p.resourceAttrs['service.namespace']).toBe('');
  });

  test('service.namespace carries the configured value on the resource', async () => {
    await boot({ agentMetrics: { enabled: true }, config: { service_namespace: 'payments' } });
    const p = redPoints()[0];
    expect(p.resourceAttrs['service.namespace']).toBe('payments');
  });
});

describe('service.namespace on signals other than RED metrics', () => {
  // RED metrics use '' as the default (see above). All other signals send the
  // configured value, or no key. Bundles from earlier tests still wrap console and
  // fetch. Thus each boot gets its own service.name, and reads only its own resources.
  let svc = '';
  let bootCount = 0;
  const navEntry = { entryType: 'navigation', name: 'http://localhost/test.html', type: 'navigate', startTime: 0, responseStart: 5, activationStart: 0 };
  const bootAll = async (config) => {
    svc = `namespace-app-${++bootCount}`;
    const origEntries = global.performance.getEntriesByType;
    global.performance.getEntriesByType = (type) => (type === 'navigation' ? [navEntry] : []);
    try {
      await boot({
        agentMetrics: { enabled: true },
        config: { service_name: svc, logs: true, console_capture: true, cwv_metrics: true, ...config },
        call: 'http://api.example.com/api/accounts',
        before: () => console.log('namespace test log'),
      });
    } finally {
      global.performance.getEntriesByType = origEntries;
    }
  };
  const own = (sets) => sets.filter((a) => a['service.name'] === svc);
  const traceResources = () => own(exportedResources('traces'));
  const logResources = () => own(exportedResources('logs'));
  const cwvResources = () => own(exportedPoints().filter((p) => p.name.startsWith('web.vitals.')).map((p) => p.resourceAttrs));

  test('the key is absent on traces, logs and web.vitals.* when unconfigured', async () => {
    await bootAll({});
    const sets = [...traceResources(), ...logResources(), ...cwvResources()];
    expect(traceResources().length).toBeGreaterThan(0);
    expect(logResources().length).toBeGreaterThan(0);
    expect(cwvResources().length).toBeGreaterThan(0);
    for (const attrs of sets) expect('service.namespace' in attrs).toBe(false);
    const red = redPoints().filter((p) => p.resourceAttrs['service.name'] === svc);
    expect(red.length).toBeGreaterThan(0);
    for (const p of red) expect(p.resourceAttrs['service.namespace']).toBe('');
  });

  test('null is treated as unconfigured', async () => {
    await bootAll({ service_namespace: null });
    expect(traceResources().length).toBeGreaterThan(0);
    for (const attrs of traceResources()) expect('service.namespace' in attrs).toBe(false);
  });

  test('a configured value reaches traces, logs and web.vitals.*', async () => {
    await bootAll({ service_namespace: 'payments' });
    const sets = [...traceResources(), ...logResources(), ...cwvResources()];
    expect(sets.length).toBeGreaterThan(0);
    for (const attrs of sets) expect(attrs['service.namespace']).toBe('payments');
  });

  test('an empty string is treated as unconfigured', async () => {
    await bootAll({ service_namespace: '' });
    const sets = [...traceResources(), ...logResources(), ...cwvResources()];
    expect(traceResources().length).toBeGreaterThan(0);
    for (const attrs of sets) expect('service.namespace' in attrs).toBe(false);
    const red = redPoints().filter((p) => p.resourceAttrs['service.name'] === svc);
    expect(red.length).toBeGreaterThan(0);
    for (const p of red) expect(p.resourceAttrs['service.namespace']).toBe('');
  });
});

describe('dimensions', () => {
  test('page_view is metered as SPAN_KIND_SERVER with a low-cardinality span.name', async () => {
    await boot({ agentMetrics: { enabled: true } });
    const server = redPoints().find(
      (p) => p.name === 'traces.span.metrics.calls' && p.attrs['span.kind'] === 'SPAN_KIND_SERVER'
    );
    expect(server).toBeDefined();
    // The span name is "{method} {route}", never a full URL.
    expect(server.attrs['span.name']).toBe('GET /test.html');
  });

  test('status.code is never emitted - only the post-transform otel.* spelling', async () => {
    // The collector gets this shape with transform/fix_red_metrics_resource_attributes.
    // That transform maps status.code and then deletes it. The bundle emits the end result.
    await boot({ agentMetrics: { enabled: true } });
    for (const p of redPoints()) {
      expect(p.attrs['status.code']).toBeUndefined();
    }
  });

  test('an outbound call is metered as SPAN_KIND_CLIENT carrying server.address and the HTTP status', async () => {
    await boot({ agentMetrics: { enabled: true }, call: 'http://api.example.com/api/accounts' });
    const client = redPoints().find(
      (p) => p.name === 'traces.span.metrics.calls' && p.attrs['span.kind'] === 'SPAN_KIND_CLIENT'
    );
    expect(client).toBeDefined();
    // This is the browser version of promote_peer_to_service, the target of the service-map edge.
    expect(typeof client.attrs['server.address']).toBe('string');
    // This copies transform/add_span_status_code, which reads http.response.status_code.
    expect(client.attrs['observe.status_code']).toBe(200);
  });

  // _injectPerSignalAttrs (brum.js) does not write the page url.* over a span
  // that already has its own url.full. instrumentation-fetch sets url.full to
  // the request URL when it creates the span. Thus _fetchHook gets server.address,
  // url.template and the span name from the real call target.
  test('server.address on a CLIENT metric is the call target, not the page host', async () => {
    await boot({ agentMetrics: { enabled: true }, call: 'http://api.example.com/api/accounts' });
    const client = redPoints().find(
      (p) => p.name === 'traces.span.metrics.calls' && p.attrs['span.kind'] === 'SPAN_KIND_CLIENT'
    );
    expect(client.attrs['server.address']).toBe('api.example.com');
  });

  test('peer_dimensions: false drops server.address from CLIENT metrics', async () => {
    await boot({
      agentMetrics: { enabled: true, peer_dimensions: false },
      call: 'http://api.example.com/api/accounts',
    });
    for (const p of redPoints()) {
      expect(p.attrs['server.address']).toBeUndefined();
    }
  });

  test('the summary stream drops otel.status_description and server.address', async () => {
    await boot({ agentMetrics: { enabled: true }, call: 'http://api.example.com/api/accounts' });
    const summary = redPoints().filter((p) => p.name.endsWith('.summary'));
    expect(summary.length).toBeGreaterThan(0);
    for (const p of summary) {
      expect(p.attrs['otel.status_description']).toBeUndefined();
      expect(p.attrs['server.address']).toBeUndefined();
    }
  });
});

describe('span-kind filtering', () => {
  test('span_kinds: [CLIENT] excludes the page_view SERVER span', async () => {
    await boot({
      agentMetrics: { enabled: true, span_kinds: ['CLIENT'] },
      call: 'http://api.example.com/api/accounts',
    });
    const kinds = new Set(redPoints().map((p) => p.attrs['span.kind']));
    expect(kinds).not.toContain('SPAN_KIND_SERVER');
    expect(kinds).toContain('SPAN_KIND_CLIENT');
  });

  test('INTERNAL spans are excluded by default', async () => {
    // documentLoad and user_interaction are INTERNAL, not "requests".
    // If we count them, the request rate has no meaning.
    await boot({ agentMetrics: { enabled: true }, call: 'http://api.example.com/api/accounts' });
    for (const p of redPoints()) {
      expect(p.attrs['span.kind']).not.toBe('SPAN_KIND_INTERNAL');
    }
  });

  test('an unrecognised span kind falls back to the SERVER + CLIENT default', async () => {
    await boot({ agentMetrics: { enabled: true, span_kinds: ['NOT_A_KIND'] } });
    const kinds = new Set(redPoints().map((p) => p.attrs['span.kind']));
    expect(kinds).toContain('SPAN_KIND_SERVER');
  });

  test('max_span_duration_ms drops over-long spans (filter/drop_long_spans)', async () => {
    // page_view starts at performance.timeOrigin, so it always lasts more than 1 ms.
    await boot({ agentMetrics: { enabled: true, max_span_duration_ms: 1 } });
    expect(redPoints()).toHaveLength(0);
  });
});

describe('call counting', () => {
  test('each span counts once as an integer at the default sample rate', async () => {
    await boot({ agentMetrics: { enabled: true } });
    const server = redPoints().find(
      (p) => p.name === 'traces.span.metrics.calls' && p.attrs['span.kind'] === 'SPAN_KIND_SERVER'
    );
    // The value is asInt, not asDouble, because the connector emits calls as an integer sum.
    expect(server.value).toBe(1);
  });

  test('scale_by_sample_rate weights the count by 1/rate', async () => {
    // Sampling is parent-based on a ratio of the trace ID, so each page_view is
    // sampled at random. The onEnd of the metric processor fires only for sampled
    // spans. Thus the test boots again until one page_view is sampled. This makes
    // sure that the assertion runs every time. A sampled count must have the
    // 1/rate weight (Math.round(1 / 0.5) = 2).
    let calls = [];
    for (let attempt = 0; attempt < 30 && calls.length === 0; attempt++) {
      await boot({ agentMetrics: { enabled: true }, config: { trace_sample_rate: 0.5 } });
      calls = redPoints().filter((p) => p.name === 'traces.span.metrics.calls');
    }
    expect(calls.length).toBeGreaterThan(0);
    for (const c of calls) expect(c.value).toBe(2);
  });
});

describe('existing telemetry stays immutable', () => {
  test('derived dimensions never appear as span attributes', async () => {
    await boot({ agentMetrics: { enabled: true }, call: 'http://api.example.com/api/accounts' });
    const spans = exportedSpans();
    expect(spans.length).toBeGreaterThan(0);

    // The collector makes this shape when it rewrites spans with transform/*. The bundle
    // makes it in memory, so no span gets any of these keys.
    const derived = ['span.name', 'span.kind', 'otel.status_code', 'otel.status_description', 'observe.status_code'];
    for (const span of spans) {
      const keys = (span.attributes || []).map((a) => a.key);
      for (const d of derived) expect(keys).not.toContain(d);
    }
  });

  test('enabling agent_metrics does not change the exported spans', async () => {
    await boot({ agentMetrics: { enabled: false } });
    const withoutRed = exportedSpans().map((s) => ({
      name: s.name,
      kind: s.kind,
      keys: (s.attributes || []).map((a) => a.key).sort(),
    }));

    await boot({ agentMetrics: { enabled: true } });
    const withRed = exportedSpans().map((s) => ({
      name: s.name,
      kind: s.kind,
      keys: (s.attributes || []).map((a) => a.key).sort(),
    }));

    expect(withRed).toEqual(withoutRed);
  });
});

describe('RED metric View mechanics', () => {
  // This guards the trap that _redViews() describes. The SDK uses the default
  // aggregation of an instrument only when no view matches it. If we register
  // only the .summary views, the full-cardinality stream stops with no error.
  // These tests use the real SDK, with the same view shape that _redViews() builds.
  const {
    MeterProvider, InMemoryMetricExporter, PeriodicExportingMetricReader,
    AggregationType, AggregationTemporality, createAllowListAttributesProcessor,
  } = require('@opentelemetry/sdk-metrics');

  const collect = async (views) => {
    const exporter = new InMemoryMetricExporter(AggregationTemporality.DELTA);
    const reader = new PeriodicExportingMetricReader({ exporter, exportIntervalMillis: 60000 });
    const provider = new MeterProvider({ readers: [reader], ...(views ? { views } : {}) });
    const meter = provider.getMeter('test');
    meter.createCounter('traces.span.metrics.calls')
      .add(1, { 'span.name': 'GET /x', 'server.address': 'api.example.com' });
    meter.createHistogram('web.vitals.lcp', { unit: 'ms' }).record(1200, { page: '/x' });
    await reader.forceFlush();
    const out = [];
    for (const rm of exporter.getMetrics()) {
      for (const sm of rm.scopeMetrics) for (const m of sm.metrics) out.push(m);
    }
    return out;
  };

  const summaryOnly = [{
    instrumentName: 'traces.span.metrics.calls',
    name: 'traces.span.metrics.calls.summary',
    aggregation: { type: AggregationType.SUM },
    attributesProcessors: [createAllowListAttributesProcessor(['span.name'])],
  }];

  const fullView = {
    instrumentName: 'traces.span.metrics.calls',
    aggregation: { type: AggregationType.SUM },
  };

  test('a summary-only view suppresses the full stream', async () => {
    const names = (await collect(summaryOnly)).map((m) => m.descriptor.name);
    expect(names).toContain('traces.span.metrics.calls.summary');
    expect(names).not.toContain('traces.span.metrics.calls');
  });

  test('the explicit full-stream view restores it, and the allow list still filters', async () => {
    const metrics = await collect([fullView, ...summaryOnly]);
    const names = metrics.map((m) => m.descriptor.name);
    expect(names).toContain('traces.span.metrics.calls');
    expect(names).toContain('traces.span.metrics.calls.summary');

    const full = metrics.find((m) => m.descriptor.name === 'traces.span.metrics.calls');
    expect(full.dataPoints[0].attributes['server.address']).toBe('api.example.com');

    const summary = metrics.find((m) => m.descriptor.name === 'traces.span.metrics.calls.summary');
    expect(summary.dataPoints[0].attributes['span.name']).toBe('GET /x');
    expect(summary.dataPoints[0].attributes['server.address']).toBeUndefined();
  });

  test('instruments with no matching view keep their default aggregation', async () => {
    const metrics = await collect([fullView, ...summaryOnly]);
    const lcp = metrics.find((m) => m.descriptor.name === 'web.vitals.lcp');
    expect(lcp).toBeDefined();
    expect(lcp.dataPoints[0].value.count).toBe(1);
  });
});
