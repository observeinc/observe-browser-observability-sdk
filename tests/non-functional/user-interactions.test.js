/**
 * User interactions (user_interactions).
 *
 * The stock OTel user-interaction plugin records the interactions. The agent only picks
 * the parent of each interaction span: page_view (one trace) or a separate trace that is
 * linked to page_view both ways. These tests load the compiled bundle, click a button
 * whose handler makes a fetch, fire pagehide, and read the OTLP trace exports back.
 */

const fs = require('fs');
const path = require('path');

const BUNDLE_PATH = path.join(__dirname, '../../dist/observe-brum.js');
if (!fs.existsSync(BUNDLE_PATH)) throw new Error('Bundle not found. Run ./build.sh first.');
const BUNDLE = fs.readFileSync(BUNDLE_PATH, 'utf8');

beforeAll(() => {
  // Same environment stubs as agent-metrics.test.js: instrumentation-fetch needs a
  // PerformanceObserver and a global Request to patch fetch in jsdom.
  if (typeof global.PerformanceObserver === 'undefined') {
    global.PerformanceObserver = class {
      constructor(cb) { this.callback = cb; }
      observe() {}
      disconnect() {}
      takeRecords() { return []; }
    };
    global.PerformanceObserver.supportedEntryTypes = ['resource', 'navigation', 'paint'];
  }
  if (typeof global.Request === 'undefined') global.Request = class Request {};
  global.PerformanceResourceTiming = class PerformanceResourceTiming {};
  // The web-vitals attribution build checks entries against this class.
  global.PerformanceNavigationTiming = class PerformanceNavigationTiming {};
  Object.defineProperty(document, 'visibilityState', { writable: true, value: 'visible' });
  global.performance.getEntriesByType = () => [];
  global.performance.getEntriesByName = () => [];
});

let fetchMock;
let svc = '';
let bootCount = 0;

const bodyJson = (body) => JSON.parse(typeof body === 'string' ? body : new TextDecoder().decode(body));

const attrsOf = (list) => {
  const out = {};
  for (const a of list || []) {
    const v = a.value || {};
    out[a.key] = v.stringValue ?? v.intValue ?? v.doubleValue ?? v.boolValue;
  }
  return out;
};

// Spans from this boot only. Bundles from earlier tests still patch fetch and the zone,
// so each boot gets its own service.name.
const spans = () => {
  const out = [];
  for (const call of fetchMock.mock.calls) {
    if (!String(call[0]).endsWith('/v1/traces')) continue;
    let payload;
    try { payload = bodyJson(call[1].body); } catch (_) { continue; }
    for (const rs of payload.resourceSpans || []) {
      if (attrsOf((rs.resource || {}).attributes)['service.name'] !== svc) continue;
      for (const ss of rs.scopeSpans || []) {
        for (const s of ss.spans || []) out.push({ ...s, attrs: attrsOf(s.attributes) });
      }
    }
  }
  return out;
};

// The session ID that the bundle reads from sessionStorage (it persists across boots).
const sessionId = () => {
  try { return JSON.parse(sessionStorage.getItem('observe_brum_session')).id; } catch (_) { return undefined; }
};

const settle = async (ticks = 8) => {
  for (let i = 0; i < ticks; i++) await new Promise((r) => setTimeout(r, 0));
};

const boot = async ({ config = {}, ignore = false, query = '', waitMs = 0, clicks = 1, spaNav = false, act, exportFetch, savedState } = {}) => {
  // zone.js reuses the global Zone, so the plugin of the previous bundle still wraps
  // every task. Unpatch it, so only this bundle's interaction spans are active.
  if (window.__ogm && window.__ogm._internal && window.__ogm._internal.unregisterInstrumentations) {
    window.__ogm._internal.unregisterInstrumentations();
  }
  delete window.OBSERVE_BRUM;
  delete window.__ogm;
  delete global[Symbol.for('opentelemetry.js.api.1')];
  jest.resetModules();
  svc = `ui-app-${++bootCount}`;

  fetchMock = jest.fn((input, init) => {
    if (exportFetch && /\/v1\/(traces|metrics|logs)$/.test(String(input))) return exportFetch(input, init);
    return Promise.resolve({
      ok: true,
      status: 200,
      statusText: 'OK',
      url: typeof input === 'string' ? input : (input && input.url) || '',
      headers: { get: () => null },
      text: () => Promise.resolve(''),
      clone() { return this; },
    });
  });
  global.fetch = fetchMock;

  window.OBSERVE_BRUM = {
    endpoint: 'http://localhost:4318',
    service_name: svc,
    traces: true,
    metrics: false,
    logs: false,
    cwv_metrics: false,
    errors: false,
    console_capture: false,
    ...config,
  };

  // jsdom keeps sessionStorage between boots, so an export result from an earlier test
  // would decide the gate. savedState(session) returns the session entry to start with.
  {
    const session = JSON.parse(sessionStorage.getItem('observe_brum_session') || 'null');
    if (session) {
      delete session.export_ok;
      sessionStorage.setItem('observe_brum_session', JSON.stringify(session));
    }
    if (savedState) sessionStorage.setItem('observe_brum_session', JSON.stringify(savedState(session)));
  }
  // eslint-disable-next-line no-eval
  eval(BUNDLE);

  if (query) history.replaceState(null, '', `/test.html${query}`);

  document.body.innerHTML = '';
  const button = document.createElement('button');
  button.id = 'ui-target';
  if (ignore) button.setAttribute('data-brum-ignore', '');
  document.body.appendChild(button);
  button.addEventListener('click', () => {
    window.fetch('http://localhost/api/accounts', { method: 'GET' }).catch(() => {});
  });
  if (clicks > 0) button.click();
  await settle(4);
  // These are more clicks on the same page. With spaNav, one SPA route change comes before each click.
  for (let i = 1; i < clicks; i++) {
    if (spaNav) { history.pushState(null, '', `/route-${i}`); await settle(4); }
    button.click();
    await settle(4);
  }

  if (act) { await act(); await settle(4); }

  window.dispatchEvent(new Event('pagehide'));
  await settle();
  if (waitMs) await new Promise((r) => setTimeout(r, waitMs));
  if (query || spaNav) history.replaceState(null, '', '/test.html');
};

const byType = (all, type) => all.filter((s) => s.attrs['browser.span_type'] === type);
const clickSpan = (all) => byType(all, 'user_interaction').find((s) => s.name === 'click');
const fetchSpan = (all) => all.find((s) => s.attrs['url.full'] === 'http://localhost/api/accounts');

describe('user_interactions configuration', () => {
  test('omitted: no interaction spans', async () => {
    await boot();
    expect(byType(spans(), 'user_interaction')).toHaveLength(0);
  });

  test('true: click spans with the stock plugin attributes', async () => {
    await boot({ config: { user_interactions: true } });
    const click = clickSpan(spans());
    expect(click).toBeDefined();
    expect(click.attrs.event_type).toBe('click');
    expect(click.attrs.target_element).toBe('BUTTON');
    expect(click.attrs.target_xpath).toBeDefined();
  });

  test('object without enabled means on', async () => {
    await boot({ config: { user_interactions: { event_names: ['click'] } } });
    expect(clickSpan(spans())).toBeDefined();
  });

  test('enabled false turns it off', async () => {
    await boot({ config: { user_interactions: { enabled: false } } });
    expect(byType(spans(), 'user_interaction')).toHaveLength(0);
  });

  // The plugin wraps addEventListener, so each event needs a listener before it can record a span.
  const fireAll = (names) => () => {
    for (const n of names) {
      const el = document.createElement(n === 'submit' || n === 'reset' ? 'form' : 'div');
      document.body.appendChild(el);
      el.addEventListener(n, () => {});
      el.dispatchEvent(new Event(n, { bubbles: true }));
    }
  };
  const defaults = ['click', 'dblclick', 'auxclick', 'contextmenu', 'submit', 'reset', 'change',
    'copy', 'cut', 'paste', 'command', 'beforetoggle', 'toggle', 'interest', 'loseinterest',
    'dragstart', 'dragend', 'drop'];

  test('the default list records every discrete user action, and not continuous events', async () => {
    await boot({ config: { user_interactions: true }, clicks: 0, act: fireAll([...defaults, 'dragover', 'input']) });
    const names = new Set(byType(spans(), 'user_interaction').map((s) => s.attrs.event_type));
    for (const n of defaults) expect(names).toContain(n);
    expect(names).not.toContain('dragover');
    expect(names).not.toContain('input');
  });

  test('event_names replaces the default list', async () => {
    await boot({ config: { user_interactions: { event_names: ['dblclick'] } } });
    expect(clickSpan(spans())).toBeUndefined();
  });

  test('data-brum-ignore suppresses the span', async () => {
    await boot({ config: { user_interactions: true }, ignore: true });
    expect(byType(spans(), 'user_interaction')).toHaveLength(0);
  });

  test('url.full is scrubbed', async () => {
    await boot({ config: { user_interactions: true }, query: '?token=secret&q=1' });
    const click = clickSpan(spans());
    expect(click.attrs['url.full']).not.toContain('secret');
    expect(click.attrs['url.full']).toContain('q=1');
  });
});

describe("trace: 'page_view'", () => {
  test('the click nests under page_view and the fetch nests under the click', async () => {
    await boot({ config: { user_interactions: { trace: 'page_view' }, network_requests: true } });
    const all = spans();
    const pv = byType(all, 'page_view')[0];
    const click = clickSpan(all);
    const req = fetchSpan(all);
    expect(click.traceId).toBe(pv.traceId);
    expect(click.parentSpanId).toBe(pv.spanId);
    expect(req.traceId).toBe(pv.traceId);
    expect(req.parentSpanId).toBe(click.spanId);
    expect(byType(all, 'user_interaction_link')).toHaveLength(0);
    expect(click.attrs['page_view.trace_id']).toBeUndefined();
  });
});

describe("trace: 'separate' (default)", () => {
  const cfgSeparate = { user_interactions: { trace: 'separate' }, network_requests: true };
  const clicks = (all) => byType(all, 'user_interaction').filter((s) => s.name === 'click' || s.name.startsWith('Navigation'));

  test('true and an object without trace both default to separate', async () => {
    for (const ui of [true, { event_names: ['click'] }]) {
      await boot({ config: { user_interactions: ui } });
      const all = spans();
      expect(clickSpan(all).traceId).not.toBe(byType(all, 'page_view')[0].traceId);
    }
  });

  test('page_view carries the pre-spun trace ID, and every click on the page uses it', async () => {
    await boot({ config: cfgSeparate, clicks: 3 });
    const all = spans();
    const pv = byType(all, 'page_view')[0];
    const uiTrace = pv.attrs['user_interaction.trace_id'];
    expect(uiTrace).toMatch(/^[0-9a-f]{32}$/);
    expect(uiTrace).not.toBe(pv.traceId);
    expect(clicks(all)).toHaveLength(3);
    for (const c of clicks(all)) {
      expect(c.traceId).toBe(uiTrace);
      // Each click is a root span of the interaction trace. No fake parent span ID.
      expect(c.parentSpanId || '').toBe('');
      expect(c.attrs['page_view.trace_id']).toBe(pv.traceId);
      expect(c.attrs['page_view.span_id']).toBe(pv.spanId);
      expect(c.attrs['page_view.id']).toBe(pv.attrs['page_view.id']);
      expect(c.links).toEqual([expect.objectContaining({ traceId: pv.traceId, spanId: pv.spanId })]);
    }
  });

  test('no extra span in either trace', async () => {
    await boot({ config: cfgSeparate });
    const all = spans();
    const pv = byType(all, 'page_view')[0];
    const types = new Set(all.map((s) => s.attrs['browser.span_type']).filter(Boolean));
    expect(types).toEqual(new Set(['page_view', 'user_interaction', 'page_visit']));
    expect(all.filter((s) => s.traceId === pv.traceId).map((s) => s.attrs['browser.span_type'])).not.toContain('user_interaction');
  });

  test('with no interaction, the interaction trace holds only the page_visit span', async () => {
    await boot({ config: cfgSeparate, clicks: 0 });
    const all = spans();
    const pv = byType(all, 'page_view')[0];
    expect(pv.attrs['user_interaction.trace_id']).toMatch(/^[0-9a-f]{32}$/);
    const inUiTrace = all.filter((s) => s.traceId === pv.attrs['user_interaction.trace_id']);
    expect(inUiTrace.map((s) => s.attrs['browser.span_type'])).toEqual(['page_visit']);
  });

  test("trace: 'page_view' sets no user_interaction.trace_id", async () => {
    await boot({ config: { user_interactions: { trace: 'page_view' } } });
    expect(byType(spans(), 'page_view')[0].attrs['user_interaction.trace_id']).toBeUndefined();
  });

  test('disabled sets no user_interaction.trace_id', async () => {
    await boot();
    expect(byType(spans(), 'page_view')[0].attrs['user_interaction.trace_id']).toBeUndefined();
  });

  test('the fetch stays in the interaction trace and names the page_view trace', async () => {
    await boot({ config: cfgSeparate });
    const all = spans();
    const pv = byType(all, 'page_view')[0];
    const click = clickSpan(all);
    const req = fetchSpan(all);
    expect(req.traceId).toBe(click.traceId);
    expect(req.parentSpanId).toBe(click.spanId);
    expect(req.attrs['page_view.trace_id']).toBe(pv.traceId);
    // The traceparent header carries the interaction trace to the backend.
    const call = fetchMock.mock.calls.find((c) => c[0] === 'http://localhost/api/accounts');
    const headers = call[1].headers;
    const tp = typeof headers.get === 'function' ? headers.get('traceparent') : headers.traceparent;
    expect(tp).toContain(click.traceId);
  });

  test('every span in the interaction trace names the page_view trace', async () => {
    await boot({ config: cfgSeparate });
    const all = spans();
    const pv = byType(all, 'page_view')[0];
    const inUiTrace = all.filter((s) => s.traceId === pv.attrs['user_interaction.trace_id']);
    expect(inUiTrace.length).toBeGreaterThan(1);
    for (const s of inUiTrace) expect(s.attrs['page_view.trace_id']).toBe(pv.traceId);
  });

  test('SPA: each route change starts a new page view with a new interaction trace ID', async () => {
    await boot({ config: { ...cfgSeparate, spa_routes: true }, clicks: 3, spaNav: true });
    const all = spans();
    const pvs = byType(all, 'page_view');
    expect(pvs).toHaveLength(3);
    const ids = pvs.map((pv) => pv.attrs['user_interaction.trace_id']);
    expect(new Set(ids).size).toBe(3);
    for (const pv of pvs) {
      // Each page view has one click, in the interaction trace of that page view.
      const cs = clicks(all).filter((c) => c.traceId === pv.attrs['user_interaction.trace_id']);
      expect(cs).toHaveLength(1);
      expect(cs[0].attrs['page_view.trace_id']).toBe(pv.traceId);
      expect(cs[0].attrs['page_view.id']).toBe(pv.attrs['page_view.id']);
    }
  });

  test('SPA: without spa_routes, route changes stay in one page view and one interaction trace', async () => {
    await boot({ config: cfgSeparate, clicks: 3, spaNav: true });
    const all = spans();
    const pvs = byType(all, 'page_view');
    expect(pvs).toHaveLength(1);
    expect(new Set(clicks(all).map((c) => c.traceId))).toEqual(new Set([pvs[0].attrs['user_interaction.trace_id']]));
  });

  test('an unsampled page_view gets no interaction trace', async () => {
    await boot({ config: { ...cfgSeparate, trace_sample_rate: 0 } });
    expect(spans()).toHaveLength(0);
  });

  test("split trace_mode: each interaction is its own trace, with no page_view to name", async () => {
    // In split mode, pagehide flushes only metrics. Thus the test waits for the 1 s span batch timer.
    await boot({ config: { user_interactions: true, trace_mode: 'split', network_requests: false }, waitMs: 1300 });
    const all = spans();
    const click = clickSpan(all);
    expect(click).toBeDefined();
    expect(click.parentSpanId || '').toBe('');
    expect(click.attrs['page_view.trace_id']).toBeUndefined();
  });
});

describe('time on page (page_visit span)', () => {
  const visits = (all) => byType(all, 'page_visit');
  const nanos = (v) => BigInt(v);
  const durationSec = (s) => Number(nanos(s.endTimeUnixNano) - nanos(s.startTimeUnixNano)) / 1e9;
  const setVisibility = (state) => {
    document.visibilityState = state;
    document.dispatchEvent(new Event('visibilitychange'));
  };

  test('separate: one root span in the interaction trace, from page_view start to pagehide', async () => {
    await boot({ config: { user_interactions: true } });
    const all = spans();
    const pv = byType(all, 'page_view')[0];
    expect(visits(all)).toHaveLength(1);
    const v = visits(all)[0];
    expect(v.name).toBe('visit /test.html');
    expect(v.kind).toBe(1); // SPAN_KIND_INTERNAL
    expect(v.traceId).toBe(pv.attrs['user_interaction.trace_id']);
    expect(v.parentSpanId || '').toBe('');
    expect(v.startTimeUnixNano).toBe(pv.startTimeUnixNano);
    expect(v.attrs['page_view.trace_id']).toBe(pv.traceId);
    expect(v.attrs['page_view.id']).toBe(pv.attrs['page_view.id']);
    expect(v.attrs['page_view.end_reason']).toBe('pagehide');
    expect(v.links).toEqual([expect.objectContaining({ traceId: pv.traceId, spanId: pv.spanId })]);
    // The visit span ends at pagehide, not with the load subtree. Thus it ends after page_view.
    expect(nanos(v.endTimeUnixNano) >= nanos(pv.endTimeUnixNano)).toBe(true);
  });

  test('visible_duration leaves out the time the tab was hidden', async () => {
    await boot({
      config: { user_interactions: true },
      clicks: 0,
      act: () => {
        setVisibility('hidden');
        const until = Date.now() + 120;
        while (Date.now() < until) { /* hidden for 120ms */ }
        setVisibility('visible');
      },
    });
    const v = visits(spans())[0];
    const visible = v.attrs['page_view.visible_duration'];
    expect(typeof visible).toBe('number');
    expect(visible).toBeGreaterThanOrEqual(0);
    expect(durationSec(v) - visible).toBeGreaterThanOrEqual(0.1);
  });

  test("trace: 'page_view': the visit span is a child of page_view", async () => {
    await boot({ config: { user_interactions: { trace: 'page_view' } } });
    const all = spans();
    const pv = byType(all, 'page_view')[0];
    const v = visits(all)[0];
    expect(v.traceId).toBe(pv.traceId);
    expect(v.parentSpanId).toBe(pv.spanId);
  });

  test('SPA: one visit per page view, ended by the route change', async () => {
    await boot({ config: { user_interactions: true, spa_routes: true }, clicks: 3, spaNav: true });
    const all = spans();
    const pvs = byType(all, 'page_view');
    const vs = visits(all);
    expect(vs).toHaveLength(3);
    for (const pv of pvs) {
      const v = vs.find((x) => x.traceId === pv.attrs['user_interaction.trace_id']);
      expect(v).toBeDefined();
      expect(v.name).toBe(`visit ${pv.attrs['http.route']}`);
      expect(v.attrs['page_view.id']).toBe(pv.attrs['page_view.id']);
    }
    expect(vs.map((v) => v.attrs['page_view.end_reason']).sort()).toEqual(['pagehide', 'route_change', 'route_change']);
  });

  test('disabled user_interactions: no visit span', async () => {
    await boot();
    expect(visits(spans())).toHaveLength(0);
  });
});

describe('trace age cap (trace_max_age_ms)', () => {
  const MIN = 60 * 1000;
  const cont = (all) => byType(all, 'page_view_continuation');
  const visits = (all) => byType(all, 'page_visit');
  const reqTo = (all, url) => all.find((s) => s.attrs['url.full'] === url);
  const fetchUrl = (url) => window.fetch(url, { method: 'GET' }).catch(() => {});
  const rollover = () => window.__ogm._internal.rolloverTrace();

  test('defaults to 30 minutes, clamps to 1 minute .. 24 hours, and 0 turns it off', async () => {
    const cases = [[undefined, 30 * MIN], [0, 0], [-5, 0], [5000, MIN], [2 * 60 * MIN, 2 * 60 * MIN], [1e12, 24 * 60 * MIN], ['10', 30 * MIN]];
    for (const [value, expected] of cases) {
      await boot({ config: value === undefined ? {} : { trace_max_age_ms: value }, clicks: 0 });
      expect(window.__ogm._internal.traceMaxAgeMs).toBe(expected);
    }
  });

  test('unified: later requests go into a new trace under a page_view_continuation root', async () => {
    await boot({
      config: { network_requests: true },
      clicks: 0,
      act: async () => {
        fetchUrl('http://localhost/api/before');
        await settle(4);
        rollover();
        fetchUrl('http://localhost/api/after');
      },
    });
    const all = spans();
    const pv = byType(all, 'page_view')[0];
    const [c] = cont(all);
    expect(cont(all)).toHaveLength(1);
    expect(c.traceId).not.toBe(pv.traceId);
    expect(c.name).toBe('continue /test.html');
    expect(c.kind).toBe(1); // SPAN_KIND_INTERNAL
    expect(c.parentSpanId || '').toBe('');
    expect(c.attrs['page_view.id']).toBe(pv.attrs['page_view.id']);
    expect(c.attrs['page_view.trace_id']).toBe(pv.traceId);
    expect(c.attrs['page_view.span_id']).toBe(pv.spanId);
    expect(Number(c.attrs['page_view.trace_segment'])).toBe(1);
    expect(c.links).toEqual([expect.objectContaining({ traceId: pv.traceId, spanId: pv.spanId })]);
    expect(reqTo(all, 'http://localhost/api/before').traceId).toBe(pv.traceId);
    const after = reqTo(all, 'http://localhost/api/after');
    expect(after.traceId).toBe(c.traceId);
    expect(after.parentSpanId).toBe(c.spanId);
  });

  test('each rollover starts a new trace and numbers the segment', async () => {
    await boot({ clicks: 0, act: () => { rollover(); rollover(); } });
    const cs = cont(spans());
    expect(cs).toHaveLength(2);
    expect(new Set(cs.map((c) => c.traceId)).size).toBe(2);
    expect(cs.map((c) => Number(c.attrs['page_view.trace_segment'])).sort()).toEqual([1, 2]);
  });

  test("separate: a new interaction trace and visit span pair with the continuation", async () => {
    await boot({
      config: { user_interactions: true, network_requests: true },
      act: async () => {
        rollover();
        document.getElementById('ui-target').click();
      },
    });
    const all = spans();
    const pv = byType(all, 'page_view')[0];
    const [c] = cont(all);
    const uiTrace = c.attrs['user_interaction.trace_id'];
    expect(uiTrace).toMatch(/^[0-9a-f]{32}$/);
    expect(uiTrace).not.toBe(pv.attrs['user_interaction.trace_id']);

    const cs = byType(all, 'user_interaction').filter((s) => s.name === 'click');
    expect(cs).toHaveLength(2);
    const late = cs.find((s) => s.traceId === uiTrace);
    expect(late).toBeDefined();
    expect(late.attrs['page_view.trace_id']).toBe(pv.traceId);
    expect(late.links).toEqual([expect.objectContaining({ traceId: c.traceId, spanId: c.spanId })]);
    // The fetch in the handler stays in the interaction trace.
    const reqs = all.filter((s) => s.attrs['url.full'] === 'http://localhost/api/accounts');
    expect(reqs.some((r) => r.traceId === uiTrace && r.parentSpanId === late.spanId)).toBe(true);

    const vs = visits(all);
    expect(vs).toHaveLength(2);
    const first = vs.find((v) => v.traceId === pv.attrs['user_interaction.trace_id']);
    const second = vs.find((v) => v.traceId === uiTrace);
    expect(first.attrs['page_view.end_reason']).toBe('trace_rollover');
    expect(second.attrs['page_view.end_reason']).toBe('pagehide');
    expect(second.links).toEqual([expect.objectContaining({ traceId: c.traceId, spanId: c.spanId })]);
    expect(BigInt(second.startTimeUnixNano) >= BigInt(first.endTimeUnixNano)).toBe(true);
  });

  test("trace: 'page_view': later interactions and the new visit span are children of the continuation", async () => {
    await boot({
      config: { user_interactions: { trace: 'page_view' } },
      act: () => { rollover(); document.getElementById('ui-target').click(); },
    });
    const all = spans();
    const [c] = cont(all);
    const cs = byType(all, 'user_interaction').filter((s) => s.name === 'click');
    expect(cs.filter((s) => s.traceId === c.traceId && s.parentSpanId === c.spanId)).toHaveLength(1);
    expect(visits(all).filter((v) => v.parentSpanId === c.spanId)).toHaveLength(1);
  });

  test('a request after the cap rolls over even when the timer has not fired', async () => {
    const realNow = Date.now;
    try {
      await boot({
        config: { network_requests: true, trace_max_age_ms: MIN },
        clicks: 0,
        act: () => {
          Date.now = () => realNow() + 2 * MIN;
          fetchUrl('http://localhost/api/after');
        },
      });
    } finally {
      Date.now = realNow;
    }
    const all = spans();
    const [c] = cont(all);
    expect(c).toBeDefined();
    expect(reqTo(all, 'http://localhost/api/after').traceId).toBe(c.traceId);
  });

  test('0 turns the cap off: no rollover, the request stays in the page_view trace', async () => {
    const realNow = Date.now;
    try {
      await boot({
        config: { network_requests: true, trace_max_age_ms: 0 },
        clicks: 0,
        act: () => {
          Date.now = () => realNow() + 48 * 60 * MIN;
          rollover();
          fetchUrl('http://localhost/api/after');
        },
      });
    } finally {
      Date.now = realNow;
    }
    const all = spans();
    expect(cont(all)).toHaveLength(0);
    expect(reqTo(all, 'http://localhost/api/after').traceId).toBe(byType(all, 'page_view')[0].traceId);
  });

  test('SPA: a route change ends the continuation and the next page view starts at segment 0', async () => {
    await boot({
      config: { spa_routes: true, network_requests: true },
      clicks: 0,
      act: async () => {
        rollover();
        history.pushState(null, '', '/route-x');
        await settle(4);
        fetchUrl('http://localhost/api/after');
      },
    });
    history.replaceState(null, '', '/test.html');
    const all = spans();
    const pvs = byType(all, 'page_view');
    expect(pvs).toHaveLength(2);
    expect(cont(all)).toHaveLength(1);
    expect(reqTo(all, 'http://localhost/api/after').traceId).toBe(pvs[1].traceId);
  });

  test('split mode: no continuation span', async () => {
    await boot({ config: { trace_mode: 'split' }, clicks: 0, act: () => rollover(), waitMs: 1300 });
    expect(cont(spans())).toHaveLength(0);
  });
});

describe('export check (export_check)', () => {
  const traceparentOf = (url) => {
    const call = fetchMock.mock.calls.find((c) => c[0] === url);
    const h = call && call[1] && call[1].headers;
    if (!h) return undefined;
    return typeof h.get === 'function' ? h.get('traceparent') : h.traceparent;
  };
  const fetchUrl = (url) => window.fetch(url, { method: 'GET' }).catch(() => {});
  // Bundles from earlier tests stay loaded. They retry in the background and write this entry
  // on pagehide, so the tests read it before the pagehide at the end of boot().
  const saved = () => {
    const v = JSON.parse(sessionStorage.getItem('observe_brum_session') || 'null');
    return v ? { session: v.id, ok: v.export_ok } : null;
  };
  // A tab switch flushes every signal, so the first export happens now.
  // page_view stays open in jsdom, so a fetch span gives the flush an ended span to export.
  // The fetch instrumentation ends its span up to 300 ms late, to collect resource timing.
  const flushNow = async () => {
    fetchUrl('http://localhost/api/warmup');
    await new Promise((r) => setTimeout(r, 350));
    document.visibilityState = 'hidden';
    document.dispatchEvent(new Event('visibilitychange'));
    // The export result comes back some ticks after the flush starts.
    await new Promise((r) => setTimeout(r, 20));
    document.visibilityState = 'visible';
    document.dispatchEvent(new Event('visibilitychange'));
  };
  const blocked = () => Promise.reject(new TypeError('Failed to fetch'));
  const answer = (status) => () => Promise.resolve({ ok: status < 300, status, headers: { get: () => null } });

  test('a successful first export saves an open state for the session', async () => {
    let state;
    await boot({ clicks: 0, act: async () => { await flushNow(); state = saved(); } });
    expect(window.__ogm.traceExport).toBe('open');
    expect(state).toEqual({ session: sessionId(), ok: true });
  });

  test('a fast network failure closes the gate: no traceparent, no more spans', async () => {
    let state;
    await boot({
      config: { network_requests: true },
      clicks: 0,
      exportFetch: blocked,
      act: async () => {
        await flushNow();
        state = saved();
        fetchUrl('http://localhost/api/after');
      },
    });
    expect(window.__ogm.traceExport).toBe('closed');
    expect(state).toEqual({ session: sessionId(), ok: false });
    expect(traceparentOf('http://localhost/api/after')).toBeFalsy();
  });

  test('a network failure slower than fast_fail_ms keeps the gate open', async () => {
    await boot({
      config: { export_check: { fast_fail_ms: 5 } },
      clicks: 0,
      exportFetch: () => new Promise((_, reject) => setTimeout(() => reject(new TypeError('Failed to fetch')), 30)),
      act: async () => { await flushNow(); await new Promise((r) => setTimeout(r, 50)); },
    });
    expect(window.__ogm.traceExport).toBe('open');
  });

  test('an HTTP error status keeps the gate open', async () => {
    for (const status of [400, 401, 500, 503]) {
      let state;
      await boot({ clicks: 0, exportFetch: answer(status), act: async () => { await flushNow(); state = saved(); } });
      expect(window.__ogm.traceExport).toBe('open');
      expect(state).toEqual({ session: sessionId(), ok: true });
    }
  });

  test('a saved closed state for this session starts closed', async () => {
    await boot({
      config: { network_requests: true },
      clicks: 0,
      savedState: (session) => ({ id: session ? session.id : 'tab-session', last: Date.now(), export_ok: false }),
      act: () => fetchUrl('http://localhost/api/early'),
    });
    expect(window.__ogm.traceExport).toBe('closed');
    expect(spans()).toHaveLength(0);
    expect(traceparentOf('http://localhost/api/early')).toBeFalsy();
  });

  test('a saved closed state from another session is ignored', async () => {
    await boot({
      config: { network_requests: true },
      clicks: 0,
      // An entry older than the 30-minute inactivity limit belongs to an old session.
      savedState: () => ({ id: 'old-session', last: Date.now() - 31 * 60 * 1000, export_ok: false }),
      act: () => fetchUrl('http://localhost/api/early'),
    });
    expect(window.__ogm.traceExport).toBe('open');
    expect(traceparentOf('http://localhost/api/early')).toMatch(/^00-[0-9a-f]{32}-/);
  });

  test('a new session reopens the gate', async () => {
    const realNow = Date.now;
    let before;
    let after;
    try {
      await boot({
        clicks: 0,
        exportFetch: blocked,
        act: async () => {
          await flushNow();
          before = window.__ogm.traceExport;
          Date.now = () => realNow() + 31 * 60 * 1000;
          void window.__ogm.sessionId; // the session times out and rotates
          // Read now: the pagehide flush at the end of boot() fails again and closes the gate.
          after = window.__ogm.traceExport;
        },
      });
    } finally {
      Date.now = realNow;
    }
    expect(before).toBe('closed');
    expect(after).toBe('open');
  });

  test('false turns the check off', async () => {
    await boot({
      config: { export_check: false, network_requests: true },
      clicks: 0,
      exportFetch: blocked,
      act: async () => {
        await flushNow();
        fetchUrl('http://localhost/api/after');
      },
    });
    expect(window.__ogm.traceExport).toBe('open');
    expect(traceparentOf('http://localhost/api/after')).toMatch(/^00-[0-9a-f]{32}-/);
  });
});

describe('network instrumentations (upstream fetch and XHR)', () => {
  const fetchUrl = (url) => window.fetch(url, { method: 'GET' }).catch(() => {});
  const named = (all, url) => all.find((s) => typeof s.attrs['url.full'] === 'string' && s.attrs['url.full'].startsWith(url));

  test('url.full keeps the semconv redaction and the scrub_url_params scrub', async () => {
    await boot({
      config: { network_requests: true },
      clicks: 0,
      act: async () => {
        fetchUrl('http://localhost/api/s3?Signature=abc&AWSAccessKeyId=k&token=t&page=2');
        await new Promise((r) => setTimeout(r, 20));
      },
    });
    const req = named(spans(), 'http://localhost/api/s3');
    expect(req.attrs['url.full']).toBe('http://localhost/api/s3?Signature=REDACTED&AWSAccessKeyId=REDACTED&token=%3Credacted%3E&page=2');
    expect(req.name).toBe('GET /api/s3');
    expect(req.attrs['server.address']).toBe('localhost');
  });

  test('an XHR call outside an interaction is a child of page_view', async () => {
    await boot({
      config: { network_requests: true },
      clicks: 0,
      act: async () => {
        const xhr = new XMLHttpRequest();
        xhr.open('GET', 'http://localhost/api/xhr');
        xhr.send();
        await new Promise((r) => setTimeout(r, 50));
      },
    });
    const all = spans();
    const pv = byType(all, 'page_view')[0];
    const req = named(all, 'http://localhost/api/xhr');
    expect(req).toBeDefined();
    expect(req.kind).toBe(3); // SPAN_KIND_CLIENT
    expect(req.traceId).toBe(pv.traceId);
    expect(req.parentSpanId).toBe(pv.spanId);
  });

  test('a fetch network error has ERROR status and error.type', async () => {
    await boot({
      config: { network_requests: true },
      clicks: 0,
      act: async () => {
        // The instrumentation holds the mock itself, so change its implementation.
        // Only the app call fails. Exports still succeed.
        const impl = fetchMock.getMockImplementation();
        fetchMock.mockImplementation((input, init) => (String(input).includes('/api/down')
          ? Promise.reject(new TypeError('Failed to fetch')) : impl(input, init)));
        fetchUrl('http://localhost/api/down');
        await new Promise((r) => setTimeout(r, 20));
      },
    });
    const req = named(spans(), 'http://localhost/api/down');
    expect(req.status.code).toBe(2); // STATUS_CODE_ERROR
    expect(req.attrs['error.type']).toBe('TypeError');
  });
});

describe('spa_routes (OTel NavigationInstrumentation)', () => {
  const pageViews = async (act) => {
    await boot({ config: { spa_routes: true }, clicks: 0, act });
    history.replaceState(null, '', '/test.html');
    return byType(spans(), 'page_view').map((pv) => pv.attrs['url.full']);
  };

  test('a pushState to a new URL starts a page view', async () => {
    const urls = await pageViews(() => history.pushState(null, '', '/next'));
    expect(urls).toEqual(['http://localhost/test.html', 'http://localhost/next']);
  });

  test('a pushState to the same URL does not start a page view', async () => {
    const urls = await pageViews(() => history.pushState(null, '', '/test.html'));
    expect(urls).toEqual(['http://localhost/test.html']);
  });

  test('replaceState does not start a page view', async () => {
    const urls = await pageViews(() => history.replaceState(null, '', '/replaced'));
    expect(urls).toEqual(['http://localhost/test.html']);
  });

  test('a hash change starts a page view', async () => {
    const urls = await pageViews(async () => {
      window.location.hash = 'section';
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(urls).toEqual(['http://localhost/test.html', 'http://localhost/test.html#section']);
  });
});
