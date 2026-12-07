/**
 * Tests for the opentelemetry-browser event instrumentations behind these
 * options: cwv_mode, error_source, navigation_events and load_timing.
 *
 * Each test loads the compiled bundle and drives the page. It then fires
 * pagehide, so that every provider flushes, and reads the OTLP payloads from
 * the fetch mock. The environment setup is the same as in agent-metrics.test.js.
 */

const fs = require('fs');
const path = require('path');

const BUNDLE_PATH = path.join(__dirname, '../../dist/observe-brum.js');
if (!fs.existsSync(BUNDLE_PATH)) throw new Error('Bundle not found. Run ./build.sh first.');
const BUNDLE = fs.readFileSync(BUNDLE_PATH, 'utf8');

// The PerformanceObserver stub delivers these entries on observe({ type: 'resource' }).
let resourceEntries = [];

// web-vitals reports TTFB from this entry. Navigation timing emits only when loadEventEnd > 0.
const NAV_ENTRY = {
  entryType: 'navigation', name: 'http://localhost/test.html?token=secret', type: 'navigate',
  startTime: 0, duration: 120, responseStart: 5, activationStart: 0,
  domInteractive: 40, domComplete: 100, loadEventStart: 110, loadEventEnd: 120,
};

beforeAll(() => {
  global.PerformanceObserver = class {
    constructor(cb) { this.callback = cb; }
    observe(opts) {
      if (opts && opts.type === 'resource' && resourceEntries.length) {
        const entries = resourceEntries;
        this.callback({ getEntries: () => entries });
      }
    }
    disconnect() {}
    takeRecords() { return []; }
  };
  global.PerformanceObserver.supportedEntryTypes = ['resource', 'navigation', 'paint'];
  if (typeof global.Request === 'undefined') global.Request = class Request {};
  global.PerformanceResourceTiming = class PerformanceResourceTiming {};
  // The web-vitals attribution build checks entries against this class.
  global.PerformanceNavigationTiming = class PerformanceNavigationTiming {};
  Object.defineProperty(document, 'visibilityState', { writable: true, value: 'visible' });
  global.performance.getEntriesByType = (type) => (type === 'navigation' ? [NAV_ENTRY] : []);
  global.performance.getEntriesByName = () => [];
});

let fetchMock;

afterEach(() => {
  // Event instrumentations keep window listeners and history patches.
  // We disable them, so that the next load starts clean.
  try { window.__ogm._internal.unregisterInstrumentations(); } catch (_) {}
  resourceEntries = [];
});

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

const exportsTo = (signal) => fetchMock.mock.calls
  .filter((c) => String(c[0]).endsWith(`/v1/${signal}`))
  .map((c) => { try { return bodyJson(c[1].body); } catch (_) { return {}; } });

const logRecords = () => {
  const out = [];
  for (const p of exportsTo('logs')) {
    for (const rl of p.resourceLogs || []) {
      for (const sl of rl.scopeLogs || []) {
        for (const lr of sl.logRecords || []) {
          out.push({ eventName: lr.eventName, attrs: attrsOf(lr.attributes), traceId: lr.traceId, scope: sl.scope && sl.scope.name });
        }
      }
    }
  }
  return out;
};

const events = (name) => logRecords().filter((r) => r.eventName === name);

const metricNames = () => {
  const out = [];
  for (const p of exportsTo('metrics')) {
    for (const rm of p.resourceMetrics || []) {
      for (const sm of rm.scopeMetrics || []) {
        for (const m of sm.metrics || []) out.push(m.name);
      }
    }
  }
  return out;
};

const spanNames = () => {
  const out = [];
  for (const p of exportsTo('traces')) {
    for (const rs of p.resourceSpans || []) {
      for (const ss of rs.scopeSpans || []) {
        for (const s of ss.spans || []) out.push(s.name);
      }
    }
  }
  return out;
};

const settle = async (ticks = 8) => {
  for (let i = 0; i < ticks; i++) await new Promise((r) => setTimeout(r, 0));
};

let pageViewTraceId;

const boot = async (config = {}, drive) => {
  delete window.OBSERVE_BRUM;
  delete window.__ogm;
  delete global[Symbol.for('opentelemetry.js.api.1')];
  document.querySelectorAll('meta[name="traceparent"]').forEach((m) => m.remove());
  jest.resetModules();

  fetchMock = jest.fn((input) => Promise.resolve({
    ok: true, status: 200, statusText: 'OK',
    url: typeof input === 'string' ? input : (input && input.url) || '',
    headers: { get: () => null },
    text: () => Promise.resolve(''),
    clone() { return this; },
  }));
  global.fetch = fetchMock;

  window.OBSERVE_BRUM = {
    endpoint: 'http://localhost:4318',
    service_name: 'test-app',
    traces: true, metrics: true, logs: true,
    cwv_metrics: false, errors: false, console_capture: false, network_requests: false,
    compress: false,
    ...config,
  };

  // eslint-disable-next-line no-eval
  eval(BUNDLE);
  pageViewTraceId = window.__ogm.pageViewTraceId;

  // web-vitals and the idle-callback shim report on later macrotasks.
  await new Promise((r) => setTimeout(r, 20));
  if (drive) { await drive(); await new Promise((r) => setTimeout(r, 20)); }

  window.dispatchEvent(new Event('pagehide'));
  await settle();
};

describe('cwv_mode', () => {
  test('default is metrics: web.vitals.* histograms, no web vital events', async () => {
    await boot({ cwv_metrics: true });
    expect(metricNames()).toContain('web.vitals.ttfb');
    expect(events('browser.web_vital')).toHaveLength(0);
    expect(window.__ogm._internal.eventInstrumentations).toHaveLength(0);
  });

  test('metrics: each web.vitals.* point carries the value, page, rating and navigation_type', async () => {
    await boot({ cwv_metrics: true });
    let ttfb;
    for (const p of exportsTo('metrics')) {
      for (const rm of p.resourceMetrics || []) {
        for (const sm of rm.scopeMetrics || []) {
          for (const m of sm.metrics || []) if (m.name === 'web.vitals.ttfb') ttfb = m;
        }
      }
    }
    expect(ttfb.unit).toBe('ms');
    const point = ttfb.histogram.dataPoints[0];
    const attrs = Object.fromEntries(point.attributes.map((a) => [a.key, a.value.stringValue]));
    // TTFB is responseStart minus activationStart in NAV_ENTRY.
    expect(point.sum).toBe(5);
    expect(attrs).toEqual({ page: '/test.html', rating: 'good', navigation_type: 'navigate' });
  });

  test("'events': browser.web_vital log events, no web.vitals.* metrics", async () => {
    await boot({ cwv_metrics: true, cwv_mode: 'events' });
    const ttfb = events('browser.web_vital').find((e) => e.attrs['browser.web_vital.name'] === 'ttfb');
    expect(ttfb).toBeDefined();
    expect(ttfb.attrs['browser.web_vital.value']).toBe(5);
    expect(ttfb.attrs['browser.web_vital.rating']).toBe('good');
    // The events from the instrumentation also get the agent identity and the page_view trace.
    expect(ttfb.attrs['session.id']).toBeTruthy();
    expect(ttfb.traceId).toBe(pageViewTraceId);
    expect(metricNames().filter((n) => n.startsWith('web.vitals.'))).toHaveLength(0);
  });

  test("cwv_metrics false turns off 'events' too", async () => {
    await boot({ cwv_metrics: false, cwv_mode: 'events' });
    expect(events('browser.web_vital')).toHaveLength(0);
  });

  test("'events' with logs off emits nothing and does not throw", async () => {
    await boot({ cwv_metrics: true, cwv_mode: 'events', logs: false });
    expect(window.__ogm._internal.eventInstrumentations).toHaveLength(0);
    expect(metricNames().filter((n) => n.startsWith('web.vitals.'))).toHaveLength(0);
  });
});

describe('error_source', () => {
  const throwError = () => {
    window.dispatchEvent(new ErrorEvent('error', { error: new Error('boom'), message: 'boom' }));
  };

  // The error listeners of the agent stay on window after a load, so the agent test
  // runs last. afterEach removes the ErrorsInstrumentation listeners.

  test("'otel': one 'exception' event from the instrumentation, none from the agent", async () => {
    await boot({ errors: true, error_source: 'otel' }, throwError);
    const recs = logRecords().filter((r) => r.attrs['exception.message'] === 'boom');
    expect(recs).toHaveLength(1);
    expect(recs[0].eventName).toBe('exception');
    expect(recs[0].attrs['exception.type']).toBe('Error');
    expect(recs[0].attrs['page.pathname']).toBe('/test.html');
    expect(recs[0].attrs['error.source']).toBeUndefined();
    expect(recs[0].traceId).toBe(pageViewTraceId);
  });

  test("'otel' with error_mode 'span' writes no log record", async () => {
    await boot({ errors: true, error_source: 'otel', error_mode: 'span' }, throwError);
    expect(logRecords().filter((r) => r.attrs['exception.message'] === 'boom')).toHaveLength(0);
  });

  test("default is agent: one log record with error.source", async () => {
    await boot({ errors: true }, throwError);
    const recs = logRecords().filter((r) => r.attrs['exception.message'] === 'boom');
    expect(recs).toHaveLength(1);
    expect(recs[0].attrs['error.source']).toBe('window.error');
    expect(recs[0].eventName).toBeFalsy();
  });
});

describe('navigation_events', () => {
  test('off by default', async () => {
    await boot({});
    expect(events('browser.navigation')).toHaveLength(0);
  });

  test('hard load and pushState each emit one event, with url.full scrubbed', async () => {
    try {
      await boot({ navigation_events: true }, () => {
        history.pushState({}, '', '/next?token=abc');
      });
      const nav = events('browser.navigation');
      expect(nav).toHaveLength(2);
      expect(nav[0].attrs['browser.navigation.same_document']).toBe(false);
      const push = nav[1];
      expect(push.attrs['browser.navigation.type']).toBe('push');
      expect(push.attrs['url.full']).toBe('http://localhost/next?token=%3Credacted%3E');
    } finally {
      history.replaceState({}, '', '/test.html');
    }
  });
});

describe('load_timing', () => {
  test('default is spans: no timing events', async () => {
    await boot({});
    expect(events('browser.navigation_timing')).toHaveLength(0);
    expect(events('browser.resource_timing')).toHaveLength(0);
  });

  test('spans: documentFetch and resourceFetch are CLIENT spans, documentLoad stays INTERNAL', async () => {
    // document-load needs fetchStart on the navigation entry, and reads resources from
    // getEntriesByType('resource'), not from the PerformanceObserver.
    const nav = { ...NAV_ENTRY, fetchStart: 1, responseEnd: 30 };
    const script = { name: 'https://cdn.example.com:8443/app.js', initiatorType: 'script', fetchStart: 2, responseEnd: 12 };
    const orig = global.performance.getEntriesByType;
    global.performance.getEntriesByType = (type) => (type === 'navigation' ? [nav] : type === 'resource' ? [script] : []);
    try {
      await boot({});
    } finally {
      global.performance.getEntriesByType = orig;
    }
    const all = [];
    for (const p of exportsTo('traces')) {
      for (const rs of p.resourceSpans || []) {
        for (const ss of rs.scopeSpans || []) all.push(...(ss.spans || []));
      }
    }
    const byName = (n) => all.find((sp) => sp.name === n);
    const attr = (sp, k) => {
      const a = (sp.attributes || []).find((x) => x.key === k);
      return a && (a.value.stringValue ?? a.value.intValue);
    };
    expect(byName('documentLoad').kind).toBe(1); // SPAN_KIND_INTERNAL
    expect(byName('documentFetch').kind).toBe(3); // SPAN_KIND_CLIENT
    expect(attr(byName('documentFetch'), 'server.address')).toBe('localhost');
    const res = byName('resourceFetch');
    expect(res.kind).toBe(3);
    expect(attr(res, 'server.address')).toBe('cdn.example.com');
    expect(Number(attr(res, 'server.port'))).toBe(8443);
  });

  test('spans: resourceFetch carries the sizes and whether it was a cache hit', async () => {
    const nav = { ...NAV_ENTRY, fetchStart: 1, responseEnd: 30 };
    const base = { initiatorType: 'script', fetchStart: 2, responseEnd: 12, encodedBodySize: 100 };
    const entries = [
      { ...base, name: 'http://localhost/net.js', transferSize: 400, decodedBodySize: 100, deliveryType: '', responseStatus: 200 },
      { ...base, name: 'http://localhost/cached.js', transferSize: 0, decodedBodySize: 100, deliveryType: 'cache', responseStatus: 200 },
      { ...base, name: 'https://cdn.example.com/opaque.js', transferSize: 0, decodedBodySize: 0, encodedBodySize: 0, deliveryType: '', responseStatus: 0 },
    ];
    const orig = global.performance.getEntriesByType;
    global.performance.getEntriesByType = (type) => (type === 'navigation' ? [nav] : type === 'resource' ? entries : []);
    try {
      await boot({});
    } finally {
      global.performance.getEntriesByType = orig;
    }
    const attrsByUrl = {};
    for (const p of exportsTo('traces')) {
      for (const rs of p.resourceSpans || []) {
        for (const ss of rs.scopeSpans || []) {
          for (const sp of ss.spans || []) {
            if (sp.name !== 'resourceFetch') continue;
            const a = {};
            for (const x of sp.attributes || []) a[x.key] = x.value.stringValue ?? x.value.intValue ?? x.value.boolValue;
            attrsByUrl[a['url.full']] = a;
          }
        }
      }
    }
    const net = attrsByUrl['http://localhost/net.js'];
    expect(net['browser.resource_timing.cache_hit']).toBe(false);
    expect(Number(net['browser.resource_timing.transfer_size'])).toBe(400);
    expect(Number(net['http.response.status_code'])).toBe(200);
    expect(net['browser.resource_timing.initiator_type']).toBe('script');
    const cached = attrsByUrl['http://localhost/cached.js'];
    expect(cached['browser.resource_timing.cache_hit']).toBe(true);
    expect(cached['browser.resource_timing.delivery_type']).toBe('cache');
    const opaque = attrsByUrl['https://cdn.example.com/opaque.js'];
    expect(opaque['browser.resource_timing.cache_hit']).toBeUndefined();
    expect(opaque['http.response.status_code']).toBeUndefined();
  });

  test("'events': navigation and resource timing events, no documentLoad span", async () => {
    resourceEntries = [
      { name: 'http://localhost/app.js', initiatorType: 'script', duration: 10, fetchStart: 1, responseEnd: 11 },
    ];
    await boot({ load_timing: 'events' });

    const navTiming = events('browser.navigation_timing');
    expect(navTiming).toHaveLength(1);
    expect(navTiming[0].attrs['browser.navigation_timing.load_event_end']).toBe(120);
    expect(navTiming[0].attrs['url.full']).toBe('http://localhost/test.html?token=%3Credacted%3E');

    const res = events('browser.resource_timing');
    expect(res.map((e) => e.attrs['url.full'])).toEqual(['http://localhost/app.js']);
    expect(res[0].traceId).toBe(pageViewTraceId);

    expect(spanNames()).not.toContain('documentLoad');
  });

  test("'events' drops fetch and XHR resource entries when network spans exist", async () => {
    resourceEntries = [
      { name: 'http://localhost/app.css', initiatorType: 'link', duration: 5, fetchStart: 1, responseEnd: 6 },
      { name: 'http://api.example.com/a', initiatorType: 'fetch', duration: 5, fetchStart: 1, responseEnd: 6 },
      { name: 'http://api.example.com/b', initiatorType: 'xmlhttprequest', duration: 5, fetchStart: 1, responseEnd: 6 },
    ];
    await boot({ load_timing: 'events', network_requests: true });
    expect(events('browser.resource_timing').map((e) => e.attrs['url.full'])).toEqual(['http://localhost/app.css']);
  });

  test("'events' keeps fetch and XHR resource entries when network spans are off", async () => {
    resourceEntries = [
      { name: 'http://api.example.com/a', initiatorType: 'fetch', duration: 5, fetchStart: 1, responseEnd: 6 },
    ];
    await boot({ load_timing: 'events', network_requests: false });
    expect(events('browser.resource_timing').map((e) => e.attrs['url.full'])).toEqual(['http://api.example.com/a']);
  });
});
