/**
 * These tests load the compiled bundle (dist/observe-brum.js) and check its
 * runtime behaviour.
 */

beforeAll(() => {
  global.fetch = jest.fn(() =>
    Promise.resolve({
      ok: true,
      status: 200,
      headers: new Map(),
      json: () => Promise.resolve({}),
      text: () => Promise.resolve(''),
    })
  );

  global.XMLHttpRequest = class {
    constructor() {
      this.readyState = 0;
      this.status = 0;
      this.responseText = '';
    }
    open() {}
    send() {}
    setRequestHeader() {}
    addEventListener() {}
  };

  global.navigator = {
    userAgent: 'Mozilla/5.0 (Test Browser)',
    platform: 'Test',
    language: 'en-US',
    connection: {
      effectiveType: '4g',
      addEventListener: jest.fn(),
    },
  };

  const now = Date.now();
  global.performance = {
    now: () => Date.now() - now,
    timeOrigin: now,
    timing: {
      navigationStart: now,
      loadEventEnd: now + 1000,
    },
    getEntriesByType: jest.fn(() => []),
    getEntriesByName: jest.fn(() => []),
    mark: jest.fn(),
    measure: jest.fn(),
    clearMarks: jest.fn(),
    clearMeasures: jest.fn(),
    navigation: {
      type: 0,
    },
    observer: jest.fn(),
  };

  // jsdom supplies window.location from testEnvironmentOptions in jest.config.js.
  // Tests cannot reassign or redefine it, because jsdom location is not configurable.
  // An assignment to it causes a "Not implemented: navigation" error.

  Object.defineProperty(document, 'visibilityState', {
    writable: true,
    value: 'visible',
  });

  global.PerformanceObserver = class {
    constructor(callback) {
      this.callback = callback;
    }
    observe() {}
    disconnect() {}
  };
});

describe('BRUM Compiled Bundle Integration', () => {
  let originalConsole;

  beforeAll(() => {
    originalConsole = global.console;
    global.console = {
      ...originalConsole,
      log: jest.fn(),
      info: jest.fn(),
      warn: jest.fn(),
      error: jest.fn(),
    };
  });

  afterAll(() => {
    global.console = originalConsole;
  });

  beforeEach(() => {
    delete window.OBSERVE_BRUM;
    delete window.__ogm;
    jest.resetModules();
  });

  test('bundle loads without throwing', () => {
    window.OBSERVE_BRUM = {
      endpoint: 'http://localhost:4318/v1/otel',
      service_name: 'test-app',
      traces: false, // This stops OTLP requests.
      metrics: false,
      logs: false,
    };

    expect(() => {
      const fs = require('fs');
      const path = require('path');
      const bundlePath = path.join(__dirname, '../../dist/observe-brum.js');
      
      if (fs.existsSync(bundlePath)) {
        const bundleCode = fs.readFileSync(bundlePath, 'utf8');
        eval(bundleCode);
      } else {
        throw new Error('Bundle not found. Run ./build.sh first.');
      }
    }).not.toThrow();
  });

  test('__ogm API is created after bundle loads', () => {
    window.OBSERVE_BRUM = {
      endpoint: 'http://localhost:4318/v1/otel',
      service_name: 'test-app',
      traces: false,
      metrics: false,
      logs: false,
    };

    const fs = require('fs');
    const path = require('path');
    const bundlePath = path.join(__dirname, '../../dist/observe-brum.js');

    if (fs.existsSync(bundlePath)) {
      const bundleCode = fs.readFileSync(bundlePath, 'utf8');
      eval(bundleCode);

      expect(window.__ogm).toBeDefined();
      expect(typeof window.__ogm.withPageContext).toBe('function');
      expect(typeof window.__ogm.endPageView).toBe('function');
      expect(typeof window.__ogm.sessionId).toBe('string');
      expect(typeof window.__ogm.pageViewId).toBe('string');
      expect(typeof window.__ogm.version).toBe('string');
    }
  });

  test('withPageContext executes functions', () => {
    window.OBSERVE_BRUM = {
      endpoint: 'http://localhost:4318/v1/otel',
      trace_mode: 'unified',
      traces: false,
      metrics: false,
      logs: false,
    };

    const fs = require('fs');
    const path = require('path');
    const bundlePath = path.join(__dirname, '../../dist/observe-brum.js');
    
    if (fs.existsSync(bundlePath)) {
      const bundleCode = fs.readFileSync(bundlePath, 'utf8');
      eval(bundleCode);

      if (window.__ogm) {
        let executed = false;
        window.__ogm.withPageContext(() => {
          executed = true;
        });
        expect(executed).toBe(true);

        const result = window.__ogm.withPageContext(() => 42);
        expect(result).toBe(42);
      }
    }
  });

  test('sessionId and pageViewId are valid UUIDs', () => {
    window.OBSERVE_BRUM = {
      endpoint: 'http://localhost:4318/v1/otel',
      traces: false,
      metrics: false,
      logs: false,
    };

    const fs = require('fs');
    const path = require('path');
    const bundlePath = path.join(__dirname, '../../dist/observe-brum.js');
    
    if (fs.existsSync(bundlePath)) {
      const bundleCode = fs.readFileSync(bundlePath, 'utf8');
      eval(bundleCode);

      if (window.__ogm) {
        const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

        // The sessionStorage mock can return nothing, so sessionId can be null here.
        if (window.__ogm.sessionId) {
          expect(window.__ogm.sessionId).toMatch(uuidRegex);
        }
        
        expect(window.__ogm.pageViewId).toMatch(uuidRegex);
      }
    }
  });

  test('configuration is respected', () => {
    const configs = [
      { trace_mode: 'unified' },
      { trace_mode: 'split' },
      { trace_mode: 'stock' },
      { error_mode: 'logs' },
      { error_mode: 'span' },
      { error_mode: 'dual' },
    ];

    configs.forEach((config) => {
      delete window.OBSERVE_BRUM;
      delete window.__ogm;
      jest.resetModules();

      window.OBSERVE_BRUM = {
        ...config,
        endpoint: 'http://localhost:4318/v1/otel',
        traces: false,
        metrics: false,
        logs: false,
      };

      expect(() => {
        const fs = require('fs');
        const path = require('path');
        const bundlePath = path.join(__dirname, '../../dist/observe-brum.js');
        
        if (fs.existsSync(bundlePath)) {
          const bundleCode = fs.readFileSync(bundlePath, 'utf8');
          eval(bundleCode);
        }
      }).not.toThrow();
    });
  });
});

describe('BRUM Trace Linkage (unified mode)', () => {
  const loadBundle = () => {
    const fs = require('fs');
    const path = require('path');
    const bundlePath = path.join(__dirname, '../../dist/observe-brum.js');
    if (!fs.existsSync(bundlePath)) throw new Error('Bundle not found. Run ./build.sh first.');
    // eslint-disable-next-line no-eval
    eval(fs.readFileSync(bundlePath, 'utf8'));
  };

  beforeEach(() => {
    delete window.OBSERVE_BRUM;
    delete window.__ogm;
    // A load in an earlier test can leave a traceparent meta.
    document.querySelectorAll('meta[name="traceparent"]').forEach((m) => m.remove());
    // This mock catches OTLP exports, so the later flush of the batch processor uses no real network.
    global.fetch = jest.fn(() =>
      Promise.resolve({ ok: true, status: 200, headers: { get: () => null }, text: () => Promise.resolve('') })
    );
    try { navigator.sendBeacon = jest.fn(() => true); } catch (_) { /* read-only in some environments */ }
    jest.resetModules();
    window.OBSERVE_BRUM = {
      endpoint: 'http://localhost:4318/v1/otel',
      service_name: 'test-app',
      traces: true,   // The page_view span and the traceparent meta need this.
      metrics: false,
      logs: false,
    };
  });

  test('injects <meta name="traceparent"> matching the page_view trace (document-load nesting)', () => {
    loadBundle();
    const meta = document.querySelector('meta[name="traceparent"]');
    expect(meta).not.toBeNull();
    // W3C traceparent: version(00)-traceId(32hex)-spanId(16hex)-flags(2hex)
    const content = meta.getAttribute('content');
    expect(content).toMatch(/^00-[0-9a-f]{32}-[0-9a-f]{16}-0[01]$/);
    // document-load uses this traceId, so it must be the page_view trace.
    expect(content.split('-')[1]).toBe(window.__ogm.pageViewTraceId);
    expect(window.__ogm.pageViewTraceId).toMatch(/^[0-9a-f]{32}$/);
  });

  test('withPageContext activates the page_view span (the context fetch + XHR wrappers reuse)', () => {
    loadBundle();
    const api = require('@opentelemetry/api');
    let insideTraceId;
    // The fetch wrapper and the XHR open() wrapper run their inner call in
    // context.with(_pageViewCtx, ...). withPageContext uses the same context.
    window.__ogm.withPageContext(() => {
      const sc = api.trace.getSpanContext(api.context.active());
      insideTraceId = sc && sc.traceId;
    });
    expect(insideTraceId).toBe(window.__ogm.pageViewTraceId);
  });

  test('wraps XMLHttpRequest.prototype.open', () => {
    const nativeOpen = XMLHttpRequest.prototype.open;
    loadBundle();
    // After the load, the auto-instrumentation and the page_view wrapper both wrap open().
    expect(XMLHttpRequest.prototype.open).not.toBe(nativeOpen);
    expect(typeof XMLHttpRequest.prototype.open).toBe('function');
  });

  test('network_requests: false leaves fetch and XHR.prototype.open unwrapped', () => {
    const nativeFetch = global.fetch;
    const nativeOpen = XMLHttpRequest.prototype.open;
    window.OBSERVE_BRUM.network_requests = false;
    loadBundle();
    // The auto-instrumentation and the page_view-context wrapper both depend on
    // network_requests. If an app turns it off, the app must get its own fetch and XHR back.
    expect(window.fetch).toBe(nativeFetch);
    expect(XMLHttpRequest.prototype.open).toBe(nativeOpen);
  });

  test('stock mode does not inject a traceparent meta (no page_view span)', () => {
    delete window.OBSERVE_BRUM;
    delete window.__ogm;
    jest.resetModules();
    window.OBSERVE_BRUM = {
      endpoint: 'http://localhost:4318/v1/otel',
      traces: true, metrics: false, logs: false, trace_mode: 'stock',
    };
    loadBundle();
    expect(document.querySelector('meta[name="traceparent"]')).toBeNull();
  });
});

describe('Duplicate resource-span suppression', () => {
  // document-load emits a resourceFetch span for each PerformanceResourceTiming entry.
  // This includes fetch and XHR calls that already have their own instrumentation span.
  // The bundle flags those spans with 'brum.internal.drop', and a wrapping processor
  // removes them from the export. jsdom cannot drive document-load with real timing
  // entries. Thus this test uses the real _dropFilterProcessor from window.__ogm._internal.
  const loadBundle = () => {
    const fs = require('fs');
    const path = require('path');
    const bundlePath = path.join(__dirname, '../../dist/observe-brum.js');
    if (!fs.existsSync(bundlePath)) throw new Error('Bundle not found. Run ./build.sh first.');
    // eslint-disable-next-line no-eval
    eval(fs.readFileSync(bundlePath, 'utf8'));
  };

  beforeEach(() => {
    delete window.OBSERVE_BRUM;
    delete window.__ogm;
    global.fetch = jest.fn(() =>
      Promise.resolve({ ok: true, status: 200, headers: { get: () => null }, text: () => Promise.resolve('') })
    );
    try { navigator.sendBeacon = jest.fn(() => true); } catch (_) { /* read-only in some environments */ }
    jest.resetModules();
    window.OBSERVE_BRUM = {
      endpoint: 'http://localhost:4318/v1/otel',
      service_name: 'test-app',
      traces: true, metrics: false, logs: false,
    };
  });

  test('flagged (fetch/XHR) resourceFetch spans are not exported; static ones are', async () => {
    loadBundle();
    // These are the processor and marker from the bundle, not a copy.
    const { dropFilterProcessor, DROP_ATTR } = window.__ogm._internal;
    const {
      TracerProvider, InMemorySpanExporter, SimpleSpanProcessor,
    } = require('@opentelemetry/sdk-trace');

    const exporter = new InMemorySpanExporter();
    const provider = new TracerProvider({
      spanProcessors: [dropFilterProcessor(new SimpleSpanProcessor({ exporter }))],
    });
    const tracer = provider.getTracer('test');

    const keep = tracer.startSpan('resourceFetch');
    keep.setAttribute('resource.initiator_type', 'script');
    keep.end();

    // The bundle flags fetch and XHR resources for drop, because they duplicate the fetch or XHR span.
    const drop = tracer.startSpan('resourceFetch');
    drop.setAttribute(DROP_ATTR, true);
    drop.end();

    await provider.forceFlush();
    const exported = exporter.getFinishedSpans();
    expect(exported).toHaveLength(1);
    expect(exported[0].attributes[DROP_ATTR]).toBeUndefined();
  });
});

describe('Client-IP probe excluded from instrumentation', () => {
  // The client-IP enrichment sends a GET to cfg.client_ip.trace_url (by default,
  // Cloudflare cdn-cgi/trace). The bundle adds an escaped regex of that URL to the
  // fetch and XHR ignoreUrls, so the GET is not traced. These tests read the real
  // ignore list from window.__ogm._internal.netIgnoreUrls, not a copy.
  const loadBundle = () => {
    const fs = require('fs');
    const path = require('path');
    const bundlePath = path.join(__dirname, '../../dist/observe-brum.js');
    if (!fs.existsSync(bundlePath)) throw new Error('Bundle not found. Run ./build.sh first.');
    // eslint-disable-next-line no-eval
    eval(fs.readFileSync(bundlePath, 'utf8'));
  };

  // netIgnoreUrls also holds the regex for the OTLP export. That regex never matches
  // an app or probe URL, so find() returns the regex for the trace_url.
  const ignoreRegexFor = (traceUrl) => {
    delete window.OBSERVE_BRUM;
    delete window.__ogm;
    global.fetch = jest.fn(() =>
      Promise.resolve({ ok: true, status: 200, headers: { get: () => null }, text: () => Promise.resolve('') })
    );
    try { navigator.sendBeacon = jest.fn(() => true); } catch (_) { /* read-only in some environments */ }
    jest.resetModules();
    window.OBSERVE_BRUM = {
      endpoint: 'http://localhost:4318/v1/otel',
      service_name: 'test-app',
      traces: true, metrics: false, logs: false,
      client_ip: { enabled: true, trace_url: traceUrl },
    };
    loadBundle();
    return window.__ogm._internal.netIgnoreUrls.find((rx) => rx.test(traceUrl));
  };

  test('ignore pattern matches the trace_url but not app calls', () => {
    const rx = ignoreRegexFor('https://www.cloudflare.com/cdn-cgi/trace');
    expect(rx).toBeDefined();
    expect(rx.test('https://www.cloudflare.com/cdn-cgi/trace')).toBe(true);
    expect(rx.test('https://app.example.com/api/accounts')).toBe(false);
  });

  test('regex-special chars in a custom trace_url are treated literally', () => {
    const custom = 'https://ip.example.com/whoami?fmt=json';
    const rx = ignoreRegexFor(custom);
    expect(rx).toBeDefined();
    expect(rx.test(custom)).toBe(true);
    // The bundle escapes '?', so it is not a regex optional-character match.
    expect(rx.test('https://ip.example.com/whoamifmt=json')).toBe(false);
  });
});

describe('page_view failsafe close', () => {
  const loadBundle = () => {
    const fs = require('fs');
    const path = require('path');
    const bundlePath = path.join(__dirname, '../../dist/observe-brum.js');
    if (!fs.existsSync(bundlePath)) throw new Error('Bundle not found. Run ./build.sh first.');
    // eslint-disable-next-line no-eval
    eval(fs.readFileSync(bundlePath, 'utf8'));
  };

  beforeEach(() => {
    delete window.OBSERVE_BRUM;
    delete window.__ogm;
    document.querySelectorAll('meta[name="traceparent"]').forEach((m) => m.remove());
    global.fetch = jest.fn(() =>
      Promise.resolve({ ok: true, status: 200, headers: { get: () => null }, text: () => Promise.resolve('') })
    );
    try { navigator.sendBeacon = jest.fn(() => true); } catch (_) { /* read-only in some environments */ }
    // The patched fetch from instrumentation-fetch first runs `args[0] instanceof Request`.
    // jsdom has no global Request. Without this stub, the export from the failsafe
    // flush throws ReferenceError and does not reach the mock.
    if (typeof global.Request === 'undefined') global.Request = class Request {};
    // The OTel API keeps its global provider on this symbol, not on the module
    // instance. A loadBundle() call in an earlier describe block can leave the symbol
    // on an old provider. Then registerGlobal() keeps the old provider with no error.
    // The tracer provider of this test does not install, and the flush goes to the
    // wrong provider.
    delete global[Symbol.for('opentelemetry.js.api.1')];
    jest.resetModules();
    window.OBSERVE_BRUM = {
      endpoint: 'http://localhost:4318/v1/otel',
      service_name: 'test-app',
      traces: true,
      metrics: false,
      logs: false,
      // dom_elements keeps its default value, true, so page_view waits for the
      // documentLoad-end callback. The PerformanceObserver stub never fires that
      // callback. Thus only the 30-second failsafe timer can close and flush the span.
    };
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  test('closes and flushes page_view after 30s when documentLoad never ends', async () => {
    jest.useFakeTimers();
    const fetchMock = global.fetch;
    loadBundle();

    expect(fetchMock).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(30000);
    expect(fetchMock).toHaveBeenCalled();
  });
});

describe('Console capture routing by error_mode', () => {
  // console_capture sends console.* output to the destination that error_mode sets.
  // The error capture uses the same switch. 'logs' emits a log record. 'span' adds a
  // 'console' span event on the active or page_view span. 'dual' emits both.
  let fetchMock;
  let originalConsole;

  const loadBundle = () => {
    const fs = require('fs');
    const path = require('path');
    const bundlePath = path.join(__dirname, '../../dist/observe-brum.js');
    if (!fs.existsSync(bundlePath)) throw new Error('Bundle not found. Run ./build.sh first.');
    // eslint-disable-next-line no-eval
    eval(fs.readFileSync(bundlePath, 'utf8'));
  };

  const bodyJson = (body) => {
    const text = typeof body === 'string' ? body : new TextDecoder().decode(body);
    return JSON.parse(text);
  };

  const settle = async (ticks = 8) => {
    for (let i = 0; i < ticks; i++) await new Promise((r) => setTimeout(r, 0));
  };

  const attrText = (attrs) => {
    const out = {};
    for (const a of attrs || []) out[a.key] = a.value && a.value.stringValue;
    return out;
  };

  const spanEvents = (name) => {
    const out = [];
    for (const call of fetchMock.mock.calls) {
      if (!String(call[0]).endsWith('/v1/traces')) continue;
      let payload;
      try { payload = bodyJson(call[1].body); } catch (_) { continue; }
      for (const rs of payload.resourceSpans || []) {
        for (const ss of rs.scopeSpans || []) {
          for (const span of ss.spans || []) {
            for (const ev of span.events || []) {
              if (ev.name === name) out.push(ev);
            }
          }
        }
      }
    }
    return out;
  };

  const logBodies = () => {
    const out = [];
    for (const call of fetchMock.mock.calls) {
      if (!String(call[0]).endsWith('/v1/logs')) continue;
      let payload;
      try { payload = bodyJson(call[1].body); } catch (_) { continue; }
      for (const rl of payload.resourceLogs || []) {
        for (const sl of rl.scopeLogs || []) {
          for (const lr of sl.logRecords || []) out.push(lr.body && lr.body.stringValue);
        }
      }
    }
    return out;
  };

  beforeAll(() => {
    originalConsole = global.console;
  });

  afterAll(() => {
    global.console = originalConsole;
  });

  beforeEach(() => {
    // Each load gets a new silent console. Thus the bundle wraps clean methods,
    // not a chain of wrappers from an earlier boot.
    global.console = {
      ...originalConsole,
      debug: jest.fn(), log: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn(),
    };
  });

  const boot = (errorMode) => {
    delete window.OBSERVE_BRUM;
    delete window.__ogm;
    // Each eval registers the OTel global API again. We clear it, so that loads stay isolated.
    delete global[Symbol.for('opentelemetry.js.api.1')];
    document.querySelectorAll('meta[name="traceparent"]').forEach((m) => m.remove());
    jest.resetModules();

    fetchMock = jest.fn((input) =>
      Promise.resolve({
        ok: true, status: 200, statusText: 'OK',
        url: typeof input === 'string' ? input : (input && input.url) || '',
        headers: { get: () => null },
        text: () => Promise.resolve(''),
        clone() { return this; },
      })
    );
    global.fetch = fetchMock;
    try { navigator.sendBeacon = jest.fn(() => true); } catch (_) { /* read-only in some environments */ }

    window.OBSERVE_BRUM = {
      endpoint: 'http://localhost:4318',
      service_name: 'test-app',
      traces: true, metrics: false, logs: true,
      cwv_metrics: false, errors: false, network_requests: false,
      compress: false,   // The assertions need OTLP bodies as plain JSON.
      console_capture: true,
      error_mode: errorMode,
    };
    loadBundle();
  };

  // pagehide ends page_view and force-flushes the tracer and logger providers.
  const flush = async () => {
    window.dispatchEvent(new Event('pagehide'));
    await settle();
  };

  test("span mode: a console call becomes a 'console' span event, not a log record", async () => {
    boot('span');
    console.warn('probe-span');
    await flush();

    const matched = spanEvents('console')
      .find((ev) => attrText(ev.attributes)['log.record.original'] === 'probe-span');
    expect(matched).toBeDefined();
    expect(attrText(matched.attributes)['console.method']).toBe('warn');
    // The routing is exclusive. Span mode emits no OTel log record for the console call.
    expect(logBodies()).not.toContain('probe-span');
  });

  test('logs mode: a console call becomes a log record, not a span event', async () => {
    boot('logs');
    console.warn('probe-logs');
    await flush();

    expect(logBodies()).toContain('probe-logs');
    const matched = spanEvents('console')
      .find((ev) => attrText(ev.attributes)['log.record.original'] === 'probe-logs');
    expect(matched).toBeUndefined();
  });

  test('dual mode: a console call becomes both a span event and a log record', async () => {
    boot('dual');
    console.warn('probe-dual');
    await flush();

    expect(logBodies()).toContain('probe-dual');
    const matched = spanEvents('console')
      .find((ev) => attrText(ev.attributes)['log.record.original'] === 'probe-dual');
    expect(matched).toBeDefined();
  });
});

describe('Destinations per signal', () => {
  // A non-empty destinations[signal] list replaces the default destination of that
  // signal. An absent or empty entry field takes the default value.
  let fetchMock;
  let originalConsole;

  const settle = async (ticks = 8) => {
    for (let i = 0; i < ticks; i++) await new Promise((r) => setTimeout(r, 0));
  };

  const headerObj = (h) => {
    if (!h) return {};
    if (typeof h.forEach === 'function' && !(h instanceof Object && h.constructor === Object)) {
      const out = {};
      h.forEach((v, k) => { out[k.toLowerCase()] = v; });
      return out;
    }
    const out = {};
    for (const k of Object.keys(h)) out[k.toLowerCase()] = h[k];
    return out;
  };

  // One entry per request: { url, auth, pkg }.
  const requests = (suffix) => fetchMock.mock.calls
    .filter((c) => String(c[0]).endsWith(suffix))
    .map((c) => {
      const h = headerObj(c[1] && c[1].headers);
      return { url: String(c[0]), auth: h.authorization, pkg: h['x-observe-target-package'] };
    });

  const unique = (list) => [...new Map(list.map((r) => [JSON.stringify(r), r])).values()];

  beforeAll(() => { originalConsole = global.console; });
  afterAll(() => { global.console = originalConsole; });

  const boot = (extra) => {
    global.console = {
      ...originalConsole,
      debug: jest.fn(), log: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn(),
    };
    delete window.OBSERVE_BRUM;
    delete window.__ogm;
    delete global[Symbol.for('opentelemetry.js.api.1')];
    document.querySelectorAll('meta[name="traceparent"]').forEach((m) => m.remove());
    jest.resetModules();

    fetchMock = jest.fn((input) =>
      Promise.resolve({
        ok: true, status: 200, statusText: 'OK',
        url: typeof input === 'string' ? input : (input && input.url) || '',
        headers: { get: () => null },
        text: () => Promise.resolve(''),
        clone() { return this; },
      })
    );
    global.fetch = fetchMock;
    try { navigator.sendBeacon = jest.fn(() => true); } catch (_) { /* read-only in some environments */ }

    window.OBSERVE_BRUM = {
      endpoint: 'http://default.example.com',
      bearer_token: 'default-token',
      observe_target: 'Default/Package',
      service_name: 'test-app',
      traces: true, metrics: false, logs: true,
      cwv_metrics: false, errors: false, network_requests: false,
      compress: false,
      console_capture: true,
      error_mode: 'dual',
      ...extra,
    };
    const fs = require('fs');
    const path = require('path');
    const bundlePath = path.join(__dirname, '../../dist/observe-brum.js');
    if (!fs.existsSync(bundlePath)) throw new Error('Bundle not found. Run ./build.sh first.');
    // eslint-disable-next-line no-eval
    eval(fs.readFileSync(bundlePath, 'utf8'));
  };

  const flush = async () => {
    console.warn('probe-destinations');
    window.dispatchEvent(new Event('pagehide'));
    await settle();
  };

  test('with no destinations, each signal uses the default destination', async () => {
    boot({});
    await flush();
    expect(unique(requests('/v1/logs'))).toEqual([
      { url: 'http://default.example.com/v1/logs', auth: 'Bearer default-token', pkg: 'Default/Package' },
    ]);
  });

  test('a logs list replaces the default for logs, and traces keep the default', async () => {
    boot({
      destinations: {
        logs: [{ endpoint: 'http://iceberg.example.com', token: 'logs-token', package: 'Iceberg/Logs' }],
      },
    });
    await flush();
    expect(unique(requests('/v1/logs'))).toEqual([
      { url: 'http://iceberg.example.com/v1/logs', auth: 'Bearer logs-token', pkg: 'Iceberg/Logs' },
    ]);
    const traces = unique(requests('/v1/traces'));
    expect(traces.length).toBeGreaterThan(0);
    expect(traces).toEqual([
      { url: 'http://default.example.com/v1/traces', auth: 'Bearer default-token', pkg: 'Default/Package' },
    ]);
  });

  test('a list with more entries sends to each, and an empty entry is the default', async () => {
    boot({
      destinations: {
        logs: [{}, { token: 'second-token' }],
      },
    });
    await flush();
    const logs = unique(requests('/v1/logs'));
    expect(logs).toHaveLength(2);
    expect(logs).toEqual(expect.arrayContaining([
      { url: 'http://default.example.com/v1/logs', auth: 'Bearer default-token', pkg: 'Default/Package' },
      { url: 'http://default.example.com/v1/logs', auth: 'Bearer second-token', pkg: 'Default/Package' },
    ]));
  });
});
