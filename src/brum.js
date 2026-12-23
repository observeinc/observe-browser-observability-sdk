// Copyright 2026 Snowflake Inc.
//
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
//     http://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.

// brum.js is the Observe BRUM bundle. Configure via window.OBSERVE_BRUM in the
// page <head> before this script loads.

import { trace, metrics, logs, context, propagation, ROOT_CONTEXT, SpanKind, SpanStatusCode, SeverityNumber, TraceFlags, ValueType } from '@opentelemetry/api';
import { defaultResource, resourceFromAttributes, detectResources } from '@opentelemetry/resources';

import { TracerProvider, BatchSpanProcessor, TraceIdRatioBasedSampler, ParentBasedSampler, RandomIdGenerator, SamplingDecision } from '@opentelemetry/sdk-trace';
import { ZoneContextManager } from '@opentelemetry/context-zone';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http';

import {
    MeterProvider,
    PeriodicExportingMetricReader,
    AggregationType,
    createAllowListAttributesProcessor,
} from '@opentelemetry/sdk-metrics';
import { OTLPMetricExporter } from '@opentelemetry/exporter-metrics-otlp-http';

import { LoggerProvider, BatchLogRecordProcessor } from '@opentelemetry/sdk-logs';
import { OTLPLogExporter } from '@opentelemetry/exporter-logs-otlp-http';

import { ExportResultCode, CompositePropagator, W3CTraceContextPropagator, W3CBaggagePropagator } from '@opentelemetry/core';

import { registerInstrumentations } from '@opentelemetry/instrumentation';
import { DocumentLoadInstrumentation } from '@opentelemetry/instrumentation-document-load';
import { UserInteractionInstrumentation } from '@opentelemetry/instrumentation-user-interaction';
import { browserDetector } from '@opentelemetry/browser-sdk/browser-detector';

import {
    ATTR_HTTP_REQUEST_METHOD,
    ATTR_HTTP_ROUTE,
    ATTR_HTTP_RESPONSE_STATUS_CODE,
    ATTR_URL_FULL,
    ATTR_URL_PATH,
    ATTR_URL_SCHEME,
    ATTR_SERVER_ADDRESS,
    ATTR_SERVER_PORT,
    ATTR_SERVICE_NAME,
    ATTR_SERVICE_VERSION,
    ATTR_SERVICE_NAMESPACE,
    ATTR_CLIENT_ADDRESS,
    ATTR_EXCEPTION_TYPE,
    ATTR_EXCEPTION_MESSAGE,
    ATTR_EXCEPTION_STACKTRACE,
} from '@opentelemetry/semantic-conventions';
import {
    ATTR_URL_TEMPLATE,
    ATTR_URL_DOMAIN,
    ATTR_SESSION_ID,
    ATTR_NETWORK_CONNECTION_TYPE,
    ATTR_DEPLOYMENT_ENVIRONMENT_NAME,
    ATTR_TELEMETRY_DISTRO_NAME,
    ATTR_TELEMETRY_DISTRO_VERSION,
    ATTR_RPC_GRPC_STATUS_CODE,
    ATTR_PROCESS_RUNTIME_NAME,
    ATTR_PROCESS_RUNTIME_VERSION,
    ATTR_LOG_RECORD_ORIGINAL,
} from '@opentelemetry/semantic-conventions/incubating';


// Event-based instrumentations from opentelemetry-browser. Each emits OTel log events
// and sits behind its own option. The agent's own capture stays the default.
import { WebVitalsInstrumentation } from '@opentelemetry/browser-instrumentation/experimental/web-vitals';
import { FetchInstrumentation } from '@opentelemetry/browser-instrumentation/experimental/fetch';
import { XhrInstrumentation } from '@opentelemetry/browser-instrumentation/experimental/xhr';
import { ErrorsInstrumentation } from '@opentelemetry/browser-instrumentation/experimental/errors';
import { NavigationInstrumentation } from '@opentelemetry/browser-instrumentation/experimental/navigation';
import { NavigationTimingInstrumentation } from '@opentelemetry/browser-instrumentation/experimental/navigation-timing';
import { ResourceTimingInstrumentation } from '@opentelemetry/browser-instrumentation/experimental/resource-timing';

import {
    BRUM_SDK_NAME,
    BRUM_VERSION,
    OTEL_SCHEMA_URL,
} from './sdk-constants.js';

// Replaced at build time by esbuild --define. false in prod, true in dev.
const _isDev = (typeof __BRUM_DEV__ !== 'undefined') && __BRUM_DEV__;

// The OBV1: prefix marks a versioned encoding. Raw tokens are accepted for dev convenience.
function decodeBrumToken(s) {
    if (!s) return '';
    if (s.indexOf('OBV1:') !== 0) return s;
    try {
        const a = atob(s.slice(5));
        const b = a.split('').reverse().join('');
        const c = atob(b);
        return c.split('').reverse().join('');
    } catch (_) {
        return '';
    }
}

function uuidv4() {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
        return crypto.randomUUID();
    }
    const a = new Uint8Array(16);
    if (typeof crypto !== 'undefined' && crypto.getRandomValues) {
        crypto.getRandomValues(a);
    } else {
        for (let i = 0; i < 16; i++) a[i] = Math.floor(Math.random() * 256);
    }
    a[6] = (a[6] & 0x0f) | 0x40;
    a[8] = (a[8] & 0x3f) | 0x80;
    const h = Array.from(a, (b) => b.toString(16).padStart(2, '0'));
    return `${h.slice(0, 4).join('')}-${h.slice(4, 6).join('')}-${h.slice(6, 8).join('')}-${h.slice(8, 10).join('')}-${h.slice(10).join('')}`;
}

const _c = (typeof window !== 'undefined' && window.OBSERVE_BRUM) || {};
const _bool = (val, def = true) => val === undefined ? def : Boolean(val);

// Query params to redact from URLs. The default and the banner check share this list.
const _DEFAULT_SCRUB_PARAMS = [
    'token', 'session', 'password', 'access_token', 'refresh_token',
    // OTel semconv default sensitive query keys.
    'sig', 'X-Amz-Signature', 'X-Amz-Credential', 'X-Amz-Security-Token', 'X-Goog-Signature',
];

// Default user-interaction events: every discrete user action from HTMLElement and its
// inherited Element events (https://developer.mozilla.org/en-US/docs/Web/API/HTMLElement#events).
// The plugin records an event only when the page listens for it, and makes one span per
// listener call. Continuous events (drag, dragover, dragenter, dragleave, input, key*,
// pointer*, mouse*, touch*, wheel, scroll, focus*) and resource events (load, error) stay
// opt-in through user_interactions.event_names.
const _DEFAULT_UI_EVENTS = [
    'click', 'dblclick', 'auxclick', 'contextmenu',
    'submit', 'reset', 'change',
    'copy', 'cut', 'paste',
    // HTMLElement: invoker commands, popovers, <dialog> and <details>, interest invokers.
    'command', 'beforetoggle', 'toggle', 'interest', 'loseinterest',
    // HTMLElement: drag and drop, start and end only.
    'dragstart', 'dragend', 'drop',
];

const cfg = {
    endpoint:          _c.endpoint !== undefined ? _c.endpoint : '',
    bearer_token:      _c.bearer_token || '',

    // Per-signal datastream routing (x-observe-target-package). A bare string applies to all three.
    observe_target: (() => {
        const t = _c.observe_target;
        if (typeof t === 'string') return { traces: t, metrics: t, logs: t };
        if (t && typeof t === 'object') {
            return {
                traces:  typeof t.traces  === 'string' ? t.traces  : '',
                metrics: typeof t.metrics === 'string' ? t.metrics : '',
                logs:    typeof t.logs    === 'string' ? t.logs    : '',
            };
        }
        return { traces: '', metrics: '', logs: '' };
    })(),

    // Destinations per signal. A signal with a non-empty list sends to each entry in the
    // list and not to the default destination. A signal with no list uses the default
    // (endpoint, bearer_token, observe_target[signal]). Each entry field is optional: an
    // absent or empty field takes the default value, so {} is the default destination.
    // Example: logs and metrics to Iceberg with their own tokens, traces to the default.
    // destinations: { logs: [{ endpoint, token, package }], metrics: [...], traces: [...] }
    destinations: (() => {
        const d = _c.destinations;
        const str = (v) => (typeof v === 'string' ? v : '');
        const norm = (list) => (Array.isArray(list) ? list : [])
            .filter(e => e && typeof e === 'object')
            .map(e => ({ endpoint: str(e.endpoint), token: str(e.token), package: str(e.package) }));
        const src = (d && typeof d === 'object') ? d : {};
        return { traces: norm(src.traces), metrics: norm(src.metrics), logs: norm(src.logs) };
    })(),

    service_name:      _c.service_name    || 'observe-brum-app',
    environment:       _c.environment     || 'production',
    service_version:   _c.service_version || '',
    // null (absent, null, or an empty string) keeps the key off the resource. Only the
    // RED metrics resource falls back to '' (see redMetricsResource).
    service_namespace: (typeof _c.service_namespace === 'string' && _c.service_namespace.trim() !== '')
        ? _c.service_namespace : null,

    trace_mode:        ['unified', 'split', 'stock'].indexOf(_c.trace_mode) >= 0 ? _c.trace_mode : 'unified',

    traces:            _bool(_c.traces),
    metrics:           _bool(_c.metrics),
    logs:              _bool(_c.logs),
    cwv_metrics:       _bool(_c.cwv_metrics),
    // Core Web Vitals destination, when cwv_metrics is on.
    // 'metrics' = web.vitals.* histograms (default)
    // 'events'  = browser.web_vital log events from the OTel WebVitalsInstrumentation (needs logs)
    cwv_mode:          _c.cwv_mode === 'events' ? 'events' : 'metrics',
    errors:            _bool(_c.errors),
    // 'logs' = OTel log records only (default)
    // 'span' = span events only (recordException on page_view span)
    // 'dual' = both
    error_mode:        (['logs', 'span', 'dual'].indexOf(_c.error_mode) >= 0 ? _c.error_mode : 'logs'),
    // Who writes the error log record when error_mode includes logs.
    // 'agent' = the agent's own capture (default)
    // 'otel'  = 'exception' log events from the OTel ErrorsInstrumentation
    // The span event and the page_view ERROR status stay with the agent in both.
    error_source:      _c.error_source === 'otel' ? 'otel' : 'agent',
    // browser.navigation log events (hard load and each route change) from the OTel
    // NavigationInstrumentation. Off by default. Independent of spa_routes (needs logs).
    navigation_events: _bool(_c.navigation_events, false),
    // Page-load timing.
    // 'spans'  = document-load spans under page_view (default, also needs dom_elements)
    // 'events' = browser.navigation_timing and browser.resource_timing log events from the
    //            OTel NavigationTimingInstrumentation and ResourceTimingInstrumentation (needs logs)
    load_timing:       _c.load_timing === 'events' ? 'events' : 'spans',
    console_capture:   _bool(_c.console_capture),
    network_requests:  _bool(_c.network_requests),
    // true, false, or { enabled, event_names, trace }. An object without enabled means on.
    //   event_names: passed to the stock plugin as eventNames.
    //   trace: 'separate' (default) starts a new trace per interaction, linked to the
    //          page_view trace. 'page_view' nests interactions under page_view (one trace).
    user_interactions: (() => {
        const u = _c.user_interactions;
        const o = (u && typeof u === 'object') ? u : {};
        const names = Array.isArray(o.event_names) ? o.event_names.filter(n => typeof n === 'string' && n) : [];
        return {
            enabled:     (u && typeof u === 'object') ? _bool(o.enabled, true) : _bool(u, false),
            event_names: names.length ? names : _DEFAULT_UI_EVENTS,
            trace:       o.trace === 'page_view' ? 'page_view' : 'separate',
        };
    })(),
    dom_elements:      _bool(_c.dom_elements),
    spa_routes:        _bool(_c.spa_routes, false),

    // Normalises pathname used as a metric dimension or span name. Raw path stays in url.*.
    auto_path_normalization: _bool(_c.auto_path_normalization, true),
    normalize_path:          typeof _c.normalize_path === 'function' ? _c.normalize_path : null,
    // App route resolver: (url, path) => template or null. Feeds http.route and url.template,
    // falling back to normalize_path(). Semconv: a route is routing info, not a raw path.
    resolve_route:           typeof _c.resolve_route === 'function' ? _c.resolve_route : null,

    trace_sample_rate: typeof _c.trace_sample_rate === 'number' ? Math.max(0, Math.min(1, _c.trace_sample_rate)) : 1.0,

    // Export check. A network error that comes back within fast_fail_ms on any export means
    // that something blocks the endpoint (ad blocker, DNS blocker, CORS, offline). Tracing then
    // stops until the session changes, so no backend trace names a browser span that never
    // arrives. A slower failure, a timeout or an HTTP error status counts as a working
    // endpoint: the retry logic handles it. true, false, or { enabled, fast_fail_ms }.
    export_check: (() => {
        const e = _c.export_check;
        const o = (e && typeof e === 'object') ? e : {};
        const t = typeof o.fast_fail_ms === 'number' && isFinite(o.fast_fail_ms) ? o.fast_fail_ms : 1000;
        return {
            enabled:      (e && typeof e === 'object') ? _bool(o.enabled, true) : _bool(e, true),
            fast_fail_ms: Math.max(1, Math.min(10000, t)),
        };
    })(),

    // Cap on the life of one trace ID, in ms. Default 30 minutes. 0 or less turns the cap off.
    // Clamped to 1 minute .. 24 hours. The 1-minute floor puts a rollover after the page_view
    // failsafe (30s), so page_view is always over before a rollover.
    trace_max_age_ms: (() => {
        const v = _c.trace_max_age_ms;
        if (typeof v !== 'number' || isNaN(v)) return 30 * 60 * 1000;
        if (v <= 0) return 0;
        return Math.max(60 * 1000, Math.min(24 * 60 * 60 * 1000, v));
    })(),

    scrub_url_params:  Array.isArray(_c.scrub_url_params) ? _c.scrub_url_params : _DEFAULT_SCRUB_PARAMS,
    compress:          _bool(_c.compress, true),

    // Retry and backoff. Wraps each OTLP exporter to retry transient failures with
    // exponential backoff and jitter. Honours Retry-After. enabled=false sends once, with no retry.
    retry: (() => {
        const r = (_c.retry && typeof _c.retry === 'object') ? _c.retry : {};
        const num = (v, def, lo, hi) => {
            const n = typeof v === 'number' && isFinite(v) ? v : def;
            return Math.max(lo, Math.min(hi, n));
        };
        return {
            enabled:            _bool(r.enabled, true),
            max_retries:        num(r.max_retries,        5,    0, 20),
            initial_backoff_ms: num(r.initial_backoff_ms, 1000, 1, 60000),
            max_backoff_ms:     num(r.max_backoff_ms,     30000, 1, 600000),
            multiplier:         num(r.multiplier,         1.5,  1, 10),
            max_elapsed_ms:     num(r.max_elapsed_ms,     120000, 1, 1800000),
        };
    })(),

    // Client-IP enrichment, off by default. Probes Cloudflare cdn-cgi/trace once, stamps
    // client.address on every signal, and fails open. Prefer server-side capture at ingest.
    client_ip: (() => {
        const c = (_c.client_ip && typeof _c.client_ip === 'object') ? _c.client_ip : {};
        const numClamp = (v, def, lo, hi) => {
            const n = typeof v === 'number' && isFinite(v) ? v : def;
            return Math.max(lo, Math.min(hi, n));
        };
        return {
            enabled:    _bool(c.enabled, false),
            timeout_ms: numClamp(c.timeout_ms, 5000, 100, 30000),
            // localStorage TTL for the IP. One hour balances fetch cost against network changes.
            cache_ttl_ms: numClamp(c.cache_ttl_ms, 60 * 60 * 1000, 0, 24 * 60 * 60 * 1000),
            // One endpoint lets the OS pick v4 or v6, matching the real egress address.
            trace_url:  typeof c.trace_url === 'string' && c.trace_url ? c.trace_url : 'https://www.cloudflare.com/cdn-cgi/trace',
        };
    })(),

    // Agent-side RED metrics (rate, errors, duration), off by default. Observe's Service
    // Explorer reads rate and latency from traces.span.metrics.calls and .duration, not
    // spans. With APM.flagREDMetricsGeneratedByAgent on (tenants after 2026-07-01) and this
    // off, browser traffic shows 0 req/s. This derives the metrics from spans, read-only.
    agent_metrics: (() => {
        const a = (_c.agent_metrics && typeof _c.agent_metrics === 'object') ? _c.agent_metrics : {};
        const numClamp = (v, def, lo, hi) => {
            const n = typeof v === 'number' && isFinite(v) ? v : def;
            return Math.max(lo, Math.min(hi, n));
        };
        // SpanKinds metered. Widens filter/drop_non_apm_spans to CLIENT, since browser-observed
        // API latency is unique to a browser agent. INTERNAL excluded (not requests).
        const _KINDS = ['SERVER', 'CLIENT', 'CONSUMER', 'PRODUCER', 'INTERNAL'];
        const kinds = Array.isArray(a.span_kinds)
            ? a.span_kinds.filter(k => _KINDS.indexOf(k) >= 0)
            : null;
        return {
            enabled:        _bool(a.enabled, false),
            // Also emit reduced-dimension .summary streams (spanmetrics/summary connector parity).
            summary_stream: _bool(a.summary_stream, true),
            span_kinds:     (kinds && kinds.length) ? kinds : ['SERVER', 'CLIENT'],
            // server.address on CLIENT metrics = the collector's groupbyattrs/peers. Draws the
            // browser-to-API edge on the service map.
            peer_dimensions: _bool(a.peer_dimensions, true),
            // Duration ceiling (filter/drop_long_spans). 1h matches the collector default.
            max_span_duration_ms: numClamp(a.max_span_duration_ms, 3600000, 1, 86400000),
            // Sampled spans undercount, so scale the counter by 1/rate. Histogram stays unscaled.
            scale_by_sample_rate: _bool(a.scale_by_sample_rate, true),
            // Cap on unique attribute combos per stream.
            cardinality_limit: numClamp(a.cardinality_limit, 200, 1, 10000),
        };
    })(),

    console_banner:    _bool(_c.console_banner, _isDev),
};

// Only unified mode has a single page trace to nest interactions under.
if (cfg.trace_mode !== 'unified') cfg.user_interactions.trace = 'separate';

// Empty endpoint = same-origin (collector or auth-injecting proxy). Else the config wins.
const baseUrl = cfg.endpoint || (typeof window !== 'undefined' && window.location ? window.location.origin : '');

// Bearer token, when set, becomes the Authorization header. observe_target[signal]
// becomes x-observe-target-package for per-signal routing. Both are non-safelisted,
// so they trigger a CORS preflight the upstream must answer.
const _decodedToken = decodeBrumToken(cfg.bearer_token);
function exportHeaders(signal) {
    const h = {};
    if (_decodedToken)            h['Authorization']            = `Bearer ${_decodedToken}`;
    const target = cfg.observe_target[signal];
    if (target)                   h['x-observe-target-package'] = target;
    return h;
}

// Headers for one destinations[signal] entry. An empty token or package takes the
// default (bearer_token, observe_target[signal]).
function _destHeaders(entry, signal) {
    const h = {};
    const tok = (entry.token && decodeBrumToken(entry.token)) || _decodedToken;
    const pkg = entry.package || cfg.observe_target[signal];
    if (tok) h['Authorization']            = `Bearer ${tok}`;
    if (pkg) h['x-observe-target-package'] = pkg;
    return h;
}

// Exponential backoff with full jitter. The agent removes the OTel retry layer (see
// _wrapExportTransport), so this class is the one retry layer, with the retry.* settings.
// Honours Retry-After.
class RetryingExporter {
    constructor(inner, opts) {
        this._inner             = inner;
        this._maxRetries        = opts.max_retries;
        this._initialBackoffMs  = opts.initial_backoff_ms;
        this._maxBackoffMs      = opts.max_backoff_ms;
        this._multiplier        = opts.multiplier;
        this._maxElapsedMs      = opts.max_elapsed_ms;
        this._signal            = opts.signal || 'unknown';
    }

    export(items, resultCallback) {
        const start = Date.now();
        const attempt = (n) => {
            this._inner.export(items, (result) => {
                if (result.code === ExportResultCode.SUCCESS) {
                    resultCallback(result);
                    return;
                }
                const elapsed = Date.now() - start;
                if (n >= this._maxRetries || elapsed >= this._maxElapsedMs) {
                    resultCallback(result);
                    return;
                }
                const retryAfterMs = _retryAfterMs(result && result.error);
                const expBackoff   = Math.min(
                    this._maxBackoffMs,
                    this._initialBackoffMs * Math.pow(this._multiplier, n)
                );
                // Full jitter: pick uniformly in (0, expBackoff].
                const jittered = expBackoff * (Math.random() || 1);
                let delay      = retryAfterMs != null ? retryAfterMs : jittered;
                delay = Math.max(0, Math.min(delay, this._maxElapsedMs - elapsed));
                setTimeout(() => attempt(n + 1), delay);
            });
        };
        attempt(0);
    }

    shutdown() {
        return this._inner.shutdown ? this._inner.shutdown() : Promise.resolve();
    }
    forceFlush() {
        return this._inner.forceFlush ? this._inner.forceFlush() : Promise.resolve();
    }
    // Proxy selector methods so PeriodicExportingMetricReader reads the inner exporter's
    // temporality. Without them it defaults to CUMULATIVE, re-exporting histograms every tick.
    selectAggregationTemporality(instrumentType) {
        return this._inner.selectAggregationTemporality
            ? this._inner.selectAggregationTemporality(instrumentType)
            : undefined;
    }
    selectAggregation(instrumentType) {
        return this._inner.selectAggregation
            ? this._inner.selectAggregation(instrumentType)
            : undefined;
    }
}

// The OTel transport parses Retry-After into retryInMillis. _wrapExportTransport puts it on
// the error, because the OTel delegate passes the error on but drops retryInMillis.
function _retryAfterMs(err) {
    return err && typeof err.retryInMillis === 'number' ? Math.max(0, err.retryInMillis) : null;
}

function withRetry(exporter, signal) {
    if (!cfg.retry.enabled) return exporter;
    return new RetryingExporter(exporter, { ...cfg.retry, signal });
}

// The OTel exporter sends through RetryingTransport(FetchTransport). The OTel FetchTransport
// handles the browser keepalive limits (64 KiB and 9 requests in total) and reads each
// response body, which Chromium needs to give the keepalive allowance back. This wrapper
// replaces only the RetryingTransport layer, so RetryingExporter is the one retry layer.
// It adds what OTel does not do in the browser:
//   1. gzip with CompressionStream, as the OTel `compression` option is Node-only.
//   2. The result of each attempt for the export check (_noteExportOutcome).
//   3. retryInMillis on the error (see _retryAfterMs).
// The transport fields are internal to OTel. If they are not found, the default stays.
function _wrapExportTransport(exp) {
    const delegate = exp && exp._delegate;
    const core = delegate && delegate._transport && delegate._transport._transport;
    if (!core || typeof core.send !== 'function' || !core._parameters
        || typeof core._parameters.headers !== 'function') return;

    // FetchTransport calls headers() synchronously at the start of send(), so the encoding
    // set just before send() belongs to that request, also with exports in parallel.
    const baseHeaders = core._parameters.headers;
    let nextEncoding = null;
    core._parameters.headers = () => {
        const encoding = nextEncoding;
        return Promise.resolve(baseHeaders()).then((h) => (encoding ? { ...h, 'Content-Encoding': encoding } : h));
    };

    delegate._transport = {
        async send(data, timeoutMillis) {
            let body = data;
            let encoding = null;
            // During unload, the page can stop before the async compression ends, so the
            // body goes out as it is.
            if (cfg.compress && !_isUnloading && typeof CompressionStream !== 'undefined') {
                try {
                    const cs = new CompressionStream('gzip');
                    const w = cs.writable.getWriter();
                    w.write(data);
                    w.close();
                    body = new Uint8Array(await new Response(cs.readable).arrayBuffer());
                    encoding = 'gzip';
                } catch (_) {
                    body = data;
                }
            }
            const t0 = Date.now();
            const startedUnloading = _isUnloading;
            nextEncoding = encoding;
            let pending;
            try { pending = core.send(body, timeoutMillis); } finally { nextEncoding = null; }
            const result = await pending;
            // A network error comes back as a TypeError cause. A timeout is an AbortError.
            // The browser cancels requests when the page goes away, and Chrome rejects them with
            // a TypeError at once. That is not a block, so exports during unload do not count.
            const cause = result && result.error && result.error.cause;
            if (!startedUnloading && !_isUnloading) _noteExportOutcome(cause instanceof TypeError, Date.now() - t0);
            if (result && result.status === 'retryable' && typeof result.retryInMillis === 'number') {
                const error = result.error || new Error('Export failed with retryable status');
                error.retryInMillis = result.retryInMillis;
                return { ...result, error };
            }
            return result;
        },
        shutdown() { return core.shutdown(); },
    };
}

function _mkOtlpExporter(ExporterClass, url, signal, extraConfig = {}) {
    const exp = new ExporterClass({ url, headers: exportHeaders(signal), ...extraConfig });
    _wrapExportTransport(exp);
    return exp;
}

// Fans one export out to every exporter. Each inner exporter has its own retry layer, so
// a failed destination retries alone and the others do not get the batch twice. The
// callback fires once, after the last inner export returns. A failure wins over a success.
class _FanoutExporter {
    constructor(exporters) { this._exporters = exporters; }
    export(items, resultCallback) {
        let pending = this._exporters.length;
        let worst   = null;
        this._exporters.forEach((exp) => exp.export(items, (res) => {
            if (res.code !== ExportResultCode.SUCCESS) worst = res;
            pending -= 1;
            if (pending === 0) resultCallback(worst || { code: ExportResultCode.SUCCESS });
        }));
    }
    shutdown()   { return Promise.all(this._exporters.map(e => e.shutdown())); }
    forceFlush() { return Promise.all(this._exporters.map(e => e.forceFlush ? e.forceFlush() : Promise.resolve())); }
    // Proxy temporality and aggregation from the first inner exporter (see RetryingExporter).
    // All inner exporters of one signal have the same configuration, so the first is enough.
    selectAggregationTemporality(t) {
        const e = this._exporters[0];
        return e.selectAggregationTemporality ? e.selectAggregationTemporality(t) : undefined;
    }
    selectAggregation(t) {
        const e = this._exporters[0];
        return e.selectAggregation ? e.selectAggregation(t) : undefined;
    }
}

// Builds the exporter chain for one signal, with retry. With no destinations[signal]
// list, this is the default OTLP exporter. With a list, it is one exporter per entry,
// fanned out when the list has more than one entry. An entry URL is its endpoint (or
// the default endpoint) with the signal path appended.
function _mkSignalExporter(ExporterClass, signal, extraConfig = {}) {
    const dests = cfg.destinations[signal];
    if (!dests.length) {
        return withRetry(_mkOtlpExporter(ExporterClass, `${baseUrl}/v1/${signal}`, signal, extraConfig), signal);
    }
    const chain = dests.map((entry) => {
        const exp = new ExporterClass({
            url: `${entry.endpoint || baseUrl}/v1/${signal}`,
            headers: _destHeaders(entry, signal),
            ...extraConfig,
        });
        _wrapExportTransport(exp);
        return withRetry(exp, signal);
    });
    return chain.length > 1 ? new _FanoutExporter(chain) : chain[0];
}

// Trace export gate (export_check). 'open' or 'closed'. The first export outcome of a
// session, on any signal, sets the state. A later fast failure closes the gate. When closed,
// new spans do not record, queued spans are dropped, and no traceparent goes out. The result
// is kept as export_ok in the session entry, so later page loads in the same session start
// closed, and a new session starts open with no result. Its first export decides again.
// The first page load of a session sends traceparent before any result exists. If the
// endpoint is blocked, the traces of that page can be incomplete in the backend.
let _exportGate = 'open';

function _saveExportResult(ok) {
    _currentSessionId(); // makes sure that _sessionState is the current session
    _sessionState.export_ok = ok;
    _writeSessionState(_sessionState);
}

// Runs once tracing is set up. The session code must exist first.
function _initExportGate() {
    if (!cfg.traces || !cfg.export_check.enabled) return;
    _currentSessionId();
    if (_sessionState.export_ok === false) _exportGate = 'closed';
}

// Called by the export transport for each attempt. Only a network error that comes back
// faster than fast_fail_ms is a failure. An HTTP answer or a timeout is a success.
function _noteExportOutcome(networkError, elapsedMs) {
    if (!cfg.traces || !cfg.export_check.enabled) return;
    if (networkError && elapsedMs < cfg.export_check.fast_fail_ms) {
        _exportGate = 'closed';
        _saveExportResult(false);
    } else {
        _currentSessionId();
        // First result of this session. A success does not reopen a closed gate.
        if (typeof _sessionState.export_ok !== 'boolean') _saveExportResult(_exportGate === 'open');
    }
}

// A new session gets a new check. The current page view stays as it is if it does not
// record, but later page views and trace rollovers record again.
function _onSessionRotated() {
    if (!cfg.traces || !cfg.export_check.enabled) return;
    _exportGate = 'open';
}

const _gatedSampler = (inner) => ({
    shouldSample(...args) {
        if (_exportGate === 'closed') return { decision: SamplingDecision.NOT_RECORD };
        return inner.shouldSample(...args);
    },
    toString() { return `ExportGated{${inner.toString()}}`; },
});

// Baggage is held with traceparent: it travels with the same requests.
const _gatedPropagator = (inner) => ({
    inject(ctx, carrier, setter) { if (_exportGate === 'open') inner.inject(ctx, carrier, setter); },
    extract(ctx, carrier, getter) { return inner.extract(ctx, carrier, getter); },
    fields() { return inner.fields(); },
});

// Outermost exporter wrapper, so a closed gate also stops retries of queued spans.
const _gatedExporter = (inner) => ({
    export(items, resultCallback) {
        if (_exportGate === 'open') inner.export(items, resultCallback);
        else resultCallback({ code: ExportResultCode.SUCCESS });
    },
    shutdown()   { return inner.shutdown(); },
    forceFlush() { return inner.forceFlush ? inner.forceFlush() : Promise.resolve(); },
});

// session.id: sessionStorage, with a 30-minute inactivity rollover.
// page_view.id: a fresh UUID per SDK init.
// Both are per-signal, not resource. Metrics omit both, since they are high cardinality.
const SESSION_TIMEOUT_MS = 30 * 60 * 1000;
const SESSION_KEY = 'observe_brum_session';
// Throttle sessionStorage writes to at most once per minute. Also flush on pagehide.
const SESSION_PERSIST_INTERVAL_MS = 60 * 1000;

let _sessionState = null;     // { id: string, last: number } in-memory cache
let _sessionPersistTs = 0;

function _readSessionState() {
    try {
        const raw = sessionStorage.getItem(SESSION_KEY);
        if (!raw) return null;
        const obj = JSON.parse(raw);
        if (!obj || typeof obj !== 'object') return null;
        if (typeof obj.id !== 'string' || !obj.id) return null;
        if (typeof obj.last !== 'number' || !isFinite(obj.last)) return null;
        const state = { id: obj.id, last: obj.last };
        // Export check result of this session (see export_check). Absent until the first export.
        if (typeof obj.export_ok === 'boolean') state.export_ok = obj.export_ok;
        return state;
    } catch (_) { return null; }
}

function _writeSessionState(state) {
    try {
        sessionStorage.setItem(SESSION_KEY, JSON.stringify(state));
    } catch (_) { /* private mode or quota exceeded, ignored */ }
}

// Saves the activity timestamp. export_ok comes from storage, not memory: _saveExportResult
// writes it at once, so storage holds the current value, and a value removed from storage
// (for example in DevTools) stays removed.
function _writeSessionActivity() {
    const stored = _readSessionState();
    if (stored && stored.id === _sessionState.id && typeof stored.export_ok === 'boolean') {
        _sessionState.export_ok = stored.export_ok;
    } else {
        delete _sessionState.export_ok;
    }
    _writeSessionState(_sessionState);
}

function _currentSessionId() {
    const now = Date.now();
    if (!_sessionState) {
        _sessionState = _readSessionState();
    }
    if (!_sessionState || (now - _sessionState.last) > SESSION_TIMEOUT_MS) {
        const rotated = !!_sessionState;
        _sessionState = { id: uuidv4(), last: now };
        if (rotated) _onSessionRotated();
        _writeSessionState(_sessionState);
        _sessionPersistTs = now;
        return _sessionState.id;
    }
    _sessionState.last = now;
    if (now - _sessionPersistTs > SESSION_PERSIST_INTERVAL_MS) {
        _writeSessionActivity();
        _sessionPersistTs = now;
    }
    return _sessionState.id;
}

// Persist the activity timestamp on hide or unload, so a quick reopen continues the session.
if (typeof window !== 'undefined') {
    const _flushSession = () => {
        if (_sessionState) _writeSessionActivity();
    };
    window.addEventListener('pagehide', _flushSession, { capture: true });
    if (typeof document !== 'undefined') {
        document.addEventListener('visibilitychange', () => {
            if (document.visibilityState === 'hidden') _flushSession();
        });
    }
}

let _pageViewId = uuidv4();

// Agent attribute keys with no OTel semconv equivalent, defined once. The OTel-standard
// relation between two traces is a span link. These keys add a queryable trace ID.
const ATTR_BROWSER_SPAN_TYPE      = 'browser.span_type';
const ATTR_PAGE_VIEW_ID           = 'page_view.id';
const ATTR_PAGE_VIEW_TRACE_ID     = 'page_view.trace_id';
const ATTR_PAGE_VIEW_SPAN_ID      = 'page_view.span_id';
const ATTR_USER_INTERACTION_TRACE_ID = 'user_interaction.trace_id';
// Seconds, as OTel semconv uses for durations. The span duration is the total time.
const ATTR_PAGE_VIEW_VISIBLE_DURATION = 'page_view.visible_duration';
// Why the visit span ended: 'pagehide' (unload or bfcache), 'route_change' (SPA), or
// 'trace_rollover' (trace_max_age_ms reached, a new visit span continues the page view).
const ATTR_PAGE_VIEW_END_REASON       = 'page_view.end_reason';
// Position of a page_view_continuation span in its page view: 1 for the first rollover.
const ATTR_PAGE_VIEW_TRACE_SEGMENT    = 'page_view.trace_segment';

// Static entity attrs per OTel semconv. Per-signal attrs (session.id, url.*,
// client.address, network.connection.type) come from the identity processors.
const _resourceAttrs = {
    [ATTR_SERVICE_NAME]:                cfg.service_name,
    [ATTR_DEPLOYMENT_ENVIRONMENT_NAME]: cfg.environment,
    [ATTR_TELEMETRY_DISTRO_NAME]:       BRUM_SDK_NAME,
    [ATTR_TELEMETRY_DISTRO_VERSION]:    BRUM_VERSION,
};
if (cfg.service_version) _resourceAttrs[ATTR_SERVICE_VERSION] = cfg.service_version;
if (cfg.service_namespace !== null) _resourceAttrs[ATTR_SERVICE_NAMESPACE] = cfg.service_namespace;

// URL components are per-signal, not resource. Captured once, injected via _pageUrlAttrs.
const _pageUrlAttrs = {};
if (typeof window !== 'undefined' && window.location) {
    const _loc = window.location;
    if (_loc.href)     _pageUrlAttrs[ATTR_URL_FULL]   = scrubUrl(_loc.href);
    if (_loc.protocol) _pageUrlAttrs[ATTR_URL_SCHEME] = _loc.protocol.replace(':', '');
    if (_loc.hostname) _pageUrlAttrs[ATTR_URL_DOMAIN] = _loc.hostname;
    if (_loc.pathname) _pageUrlAttrs[ATTR_URL_PATH]   = _loc.pathname;
}

// browser.* and user_agent.original come from the native browserDetector below.

if (typeof screen !== 'undefined') {
    if (screen.width)  _resourceAttrs['screen.width']  = screen.width;
    if (screen.height) _resourceAttrs['screen.height'] = screen.height;
}

// process.runtime.*: OTel Process semconv. nodejs in Node, browser in the browser.
if (typeof process !== 'undefined' && process.versions && process.versions.node) {
    _resourceAttrs[ATTR_PROCESS_RUNTIME_NAME]    = 'nodejs';
    _resourceAttrs[ATTR_PROCESS_RUNTIME_VERSION] = process.versions.node;
} else if (typeof navigator !== 'undefined' && navigator.userAgent) {
    _resourceAttrs[ATTR_PROCESS_RUNTIME_NAME]    = 'browser';
    _resourceAttrs[ATTR_PROCESS_RUNTIME_VERSION] = navigator.userAgent;
}

// Connection state, not entity. Can change mid-session. Identity processors inject it.
let _clientAddress         = null;
let _networkConnectionType = null;

function _setClientAddress(ip) {
    _clientAddress = ip || null;
}

// Maps Network Information API conn.type to OTel semconv values.
const _connTypeMap = { wifi: 'wifi', ethernet: 'wired', cellular: 'cell', none: 'unavailable', unknown: 'unknown' };

function _readConnectionInfo(conn) {
    if (!conn) return;
    if (typeof conn.type === 'string' && conn.type) {
        _networkConnectionType = _connTypeMap[conn.type] || conn.type;
    }
}

if (typeof navigator !== 'undefined') {
    const _conn = navigator.connection || navigator.mozConnection || navigator.webkitConnection;
            if (_conn) {
                _readConnectionInfo(_conn);
                try {
                    _conn.addEventListener('change', () => _readConnectionInfo(_conn));
                } catch (_) { /* ignore */ }
    }
}

function _injectPerSignalAttrs(target) {
    try {
        // A span with its own url.full (CLIENT or page_view) skips page url.*. Stamping it
        // makes _fetchHook derive server.address and the span name from the page host, not
        // the call target. Logs and load INTERNAL spans have no url.full, so they get it.
        const own = target.attributes;
        const hasOwnUrl = own && own[ATTR_URL_FULL] !== undefined && own[ATTR_URL_FULL] !== null;
        if (!hasOwnUrl) {
            for (const k in _pageUrlAttrs) {
                const v = _pageUrlAttrs[k];
                if (v !== undefined && v !== null) target.setAttribute(k, v);
            }
        }
        target.setAttribute(ATTR_SESSION_ID,   _currentSessionId());
        target.setAttribute(ATTR_PAGE_VIEW_ID, _pageViewId);
        if (_clientAddress)         target.setAttribute(ATTR_CLIENT_ADDRESS,         _clientAddress);
        if (_networkConnectionType) target.setAttribute(ATTR_NETWORK_CONNECTION_TYPE, _networkConnectionType);
    } catch (_) {}
}
// Cache-first: seeds from localStorage, then probes Cloudflare async. Fails silently.
const _IP_CACHE_KEY = 'observe_brum_client_ip_v2';

function _readIpCache(ttlMs) {
    if (ttlMs <= 0) return null;
    try {
        const raw = localStorage.getItem(_IP_CACHE_KEY);
        if (!raw) return null;
        const obj = JSON.parse(raw);
        if (!obj || typeof obj !== 'object') return null;
        if (typeof obj.ts !== 'number' || (Date.now() - obj.ts) > ttlMs) return null;
        if (typeof obj.ip !== 'string' || !obj.ip) return null;
        return obj.ip;
    } catch (_) {
        return null;
    }
}

function _writeIpCache(ip) {
    try {
        localStorage.setItem(_IP_CACHE_KEY, JSON.stringify({
            ip: ip || null,
            ts: Date.now(),
        }));
    } catch (_) { /* quota, disabled storage, or private mode, ignored */ }
}

// Seed from cache so the first export carries the IP for a repeat visit.
if (cfg.client_ip.enabled) {
    const cached = _readIpCache(cfg.client_ip.cache_ttl_ms);
    if (cached) _setClientAddress(cached);
}


// Traces and logs resource: SDK defaults, browser.* detector, then static attrs (win conflicts).
const resource = defaultResource()
    .merge(detectResources({ detectors: [browserDetector] }))
    .merge(resourceFromAttributes(_resourceAttrs, { schemaUrl: OTEL_SCHEMA_URL }));

// Metrics resource strips high-cardinality attrs. Browser attrs stay on traces and logs.
const _METRICS_ATTR_DENYLIST = new Set([
    ATTR_PROCESS_RUNTIME_VERSION,
    'screen.width',        'screen.height',
]);
const _metricsResourceAttrs = Object.fromEntries(
    Object.entries(_resourceAttrs).filter(([k]) => !_METRICS_ATTR_DENYLIST.has(k))
);
const metricsResource = defaultResource()
    .merge(resourceFromAttributes(_metricsResourceAttrs, { schemaUrl: OTEL_SCHEMA_URL }));

// RED metrics only. Observe groups them by resource_metrics_key_attributes, and an absent
// key differs from a present-but-empty one, so these three always carry a value ('' when
// unset). Other signals send service.namespace as configured, or not at all.
const redMetricsResource = metricsResource.merge(resourceFromAttributes({
    [ATTR_SERVICE_NAME]:                cfg.service_name || '',
    [ATTR_DEPLOYMENT_ENVIRONMENT_NAME]: cfg.environment || '',
    [ATTR_SERVICE_NAMESPACE]:           cfg.service_namespace !== null ? cfg.service_namespace : '',
}, { schemaUrl: OTEL_SCHEMA_URL }));

function _parseCfTraceIp(text) {
    if (typeof text !== 'string') return null;
    const m = text.match(/^ip=(.+)$/m);
    return m ? m[1].trim() : null;
}

async function _refreshClientIPs() {
    const ipCfg = cfg.client_ip;
    if (!ipCfg.trace_url) return;
    if (typeof fetch !== 'function') return;
    let timer = null;
    let signal;
    try {
        if (typeof AbortController !== 'undefined') {
            const ctrl = new AbortController();
            timer = setTimeout(() => { try { ctrl.abort(); } catch (_) {} }, ipCfg.timeout_ms);
            signal = ctrl.signal;
        }
        const res = await fetch(ipCfg.trace_url, {
            method:         'GET',
            cache:          'no-store',
            credentials:    'omit',
            referrerPolicy: 'no-referrer',
            signal,
        });
        if (!res || !res.ok) return;
        const ip = _parseCfTraceIp(await res.text());
        if (!ip) return;
        // Later spans and logs carry the IP. Earlier ones miss it (the cache covers repeat visits).
        _setClientAddress(ip);
        _writeIpCache(ip);
    } catch (_) {
        /* fail open */
    } finally {
        if (timer) clearTimeout(timer);
    }
}

if (cfg.client_ip.enabled) {
    // Run inside page_view context so the probe parents under page_view. _pageViewCtx
    // is set before this setTimeout fires.
    setTimeout(() => context.with(_pageViewCtx || context.active(), _refreshClientIPs), 0);
}

// Reduces high-cardinality path segments in metric dimensions and span names.
// Heuristics run first, then the optional normalize_path function.
const _normRules = [
    [/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, ':id'],   // UUID
    [/\/\d{4,}(?=\/|$)/g,                                                 '/:id'],  // numeric ID
    [/\/[0-9a-f]{16,}(?=\/|$)/gi,                                       '/:hash'], // hex hash or ObjectID
];
function normalizePath(pathname) {
    if (!pathname) return '/';
    let p = cfg.auto_path_normalization
        ? _normRules.reduce((s, [rx, rep]) => s.replace(rx, rep), pathname)
        : pathname;
    if (cfg.normalize_path) { try { p = cfg.normalize_path(p); } catch (_) {} }
    return p;
}

function scrubUrl(url) {
    if (typeof url !== 'string' || !url) return url;
    if (!cfg.scrub_url_params.length) return url;
    try {
        const u = new URL(url, (typeof window !== 'undefined' && window.location) ? window.location.href : 'http://localhost/');
        let modified = false;
        for (const p of cfg.scrub_url_params) {
            if (u.searchParams.has(p)) {
                u.searchParams.set(p, '<redacted>');
                modified = true;
            }
        }
        return modified ? u.toString() : url;
    } catch (_) {
        return url;
    }
}

// Resolve a low-cardinality route template. Prefers cfg.resolve_route, falls back to
// normalisation. Spec: https://opentelemetry.io/docs/specs/semconv/http/http-spans/#name
function resolveRoute(url, path) {
    try {
        // Callers pass a parsed pathname to avoid a second parse. When absent, parse against the page URL.
        if (path == null) {
            path = new URL(
                url,
                (typeof window !== 'undefined' && window.location) ? window.location.href : 'http://localhost/'
            ).pathname;
        }
        if (cfg.resolve_route) {
            const t = cfg.resolve_route(url, path);
            if (t) return t;
        }
        return normalizePath(path);
    } catch (_) { return null; }
}

// CLIENT span name: "{method} {template}", or "{method}" with no template. Never the
// full URL. Takes the resolved template so resolveRoute runs once.
function clientSpanName(method, tmpl) {
    const m = (method || 'HTTP').toUpperCase();
    return tmpl ? `${m} ${tmpl}` : m;
}

// Publishes the page_view traceparent to <meta name="traceparent"> so document-load
// nests under it. Called at init and on every _reopenPageView.
function _publishTraceparentMeta() {
    if (cfg.trace_mode !== 'unified' || !_pageViewSpan || typeof document === 'undefined' || !document.head) return;
    const sc = _pageViewSpan.spanContext();
    if (!sc || !sc.traceId || sc.traceId === '00000000000000000000000000000000') return;
    const tp = `00-${sc.traceId}-${sc.spanId}-${(sc.traceFlags & 1) ? '01' : '00'}`;
    let meta = null;
    try { meta = document.querySelector('meta[name="traceparent"]'); } catch (_) {}
    if (!meta) {
        meta = document.createElement('meta');
        meta.setAttribute('name', 'traceparent');
        document.head.appendChild(meta);
    }
    meta.setAttribute('content', tp);
}

// User-interaction trace state. The stock plugin records the interactions. The agent only
// chooses the parent and trace of each interaction span (see _uiTracerProvider).
//   _uiSpans: every span the plugin starts.
//   _uiTraceToPageView: interaction trace ID to { pageView, root }. pageView is the span
//     context of the page_view span. root is the span context of the performance root of the
//     same trace segment: page_view, or a page_view_continuation span after a rollover.
//     Bounded, oldest entry first out.
//   _uiTraceId: pre-spun interaction trace ID of the current page view, or null.
const _UI_SPAN_TYPE       = 'user_interaction';
const _UI_IGNORE_ATTR     = 'data-brum-ignore';
const _UI_TRACE_MAP_MAX   = 256;
const _uiSpans            = new WeakSet();
const _uiTraceToPageView  = new Map();
let   _uiTraceId          = null;

// The SDK asks the IdGenerator for a trace ID only for a root span. _uiTracer sets
// _nextRootTraceId around one startSpan call, so that root gets the pre-spun ID.
const _randomIds = new RandomIdGenerator();
let _nextRootTraceId = null;
const _idGenerator = {
    generateTraceId() {
        const id = _nextRootTraceId;
        _nextRootTraceId = null;
        return id || _randomIds.generateTraceId();
    },
    generateSpanId() { return _randomIds.generateSpanId(); },
};

// True when the span in ctx belongs to an interaction: an interaction span itself, or any
// span in an interaction trace. Requests made there keep that context.
function _inInteraction(ctx) {
    const s = trace.getSpan(ctx || context.active());
    return !!s && (_uiSpans.has(s) || _uiTraceToPageView.has(s.spanContext().traceId));
}

// trace: 'separate'. Pre-spins one interaction trace ID per trace segment (page view
// start, SPA route change, bfcache restore, trace rollover) and puts it on the segment
// root (page_view or page_view_continuation) as user_interaction.trace_id. Every
// interaction in that segment uses this trace ID. The page_visit span is always in it.
// An unsampled root gets no ID, so interactions become non-recording children of it.
function _spinUiTrace(root) {
    _uiTraceId = null;
    if (!cfg.user_interactions.enabled || cfg.user_interactions.trace !== 'separate') return;
    if (!root || !_pageViewSpan) return;
    const rootSc = root.spanContext();
    if ((rootSc.traceFlags & TraceFlags.SAMPLED) !== TraceFlags.SAMPLED) return;
    _uiTraceId = _randomIds.generateTraceId();
    _uiTraceToPageView.set(_uiTraceId, { pageView: _pageViewSpan.spanContext(), root: rootSc });
    if (_uiTraceToPageView.size > _UI_TRACE_MAP_MAX) {
        _uiTraceToPageView.delete(_uiTraceToPageView.keys().next().value);
    }
    root.setAttribute(ATTR_USER_INTERACTION_TRACE_ID, _uiTraceId);
}

// Wraps the tracer of the user-interaction plugin. The plugin has no parent option, so
// this sets the parent and nothing else. Nested events of one interaction keep their parent.
//   separate:  a root span in the pre-spun trace, with a span link to the segment root.
//   page_view: parent is the segment root (page_view, or the continuation after a rollover).
//   No page_view (split, stock): each interaction is the root of its own trace.
function _uiTracer(inner) {
    return {
        startSpan(name, options = {}, ctx) {
            const active = ctx || context.active();
            const opts = { ...options, attributes: { ...options.attributes, [ATTR_BROWSER_SPAN_TYPE]: _UI_SPAN_TYPE } };
            let span;
            if (_inInteraction(active)) {
                span = inner.startSpan(name, opts, active);
            } else {
                // A new interaction starts in the current segment, so roll over first if due.
                _checkTraceAge();
                if (_uiTraceId) {
                    const seg = _uiTraceToPageView.get(_uiTraceId);
                    if (seg) opts.links = [...(options.links || []), { context: seg.root }];
                    _nextRootTraceId = _uiTraceId;
                    try { span = inner.startSpan(name, opts, ROOT_CONTEXT); }
                    finally { _nextRootTraceId = null; }
                } else {
                    span = inner.startSpan(name, opts, _pageViewCtx || ROOT_CONTEXT);
                }
            }
            _uiSpans.add(span);
            return span;
        },
        startActiveSpan(...args) { return inner.startActiveSpan(...args); },
    };
}

// Time on page. One INTERNAL span per trace segment, next to the interaction spans: a root
// span in the pre-spun interaction trace (trace: 'separate'), or a child of the segment root
// (trace: 'page_view'). It starts with page_view and ends when the page view ends, so its
// duration is the total time on the page. A trace rollover ends it early with end_reason
// 'trace_rollover' and starts a new one, so the sum over one page_view.id is the time on
// page. page_view.visible_duration leaves out the time the tab was hidden. The span name is
// "visit {route}", the {verb} {target} form of GET /path.
// A browser that discards a hidden tab without pagehide loses the span, as it loses any
// open span.
const _VISIT_SPAN_TYPE = 'page_visit';
let _visit = null; // { span, visibleMs, visibleSince }
let _pvRoute = '/'; // normalised route of the current page view, for visit and continuation names

const _isVisible = () => typeof document === 'undefined' || document.visibilityState !== 'hidden';

function _startVisit(path, startTime) {
    _visit = null;
    if (!cfg.user_interactions.enabled || !_tracer || !_pageViewCtx) return;
    const opts = {
        kind:       SpanKind.INTERNAL,
        startTime,
        attributes: { [ATTR_BROWSER_SPAN_TYPE]: _VISIT_SPAN_TYPE },
    };
    let span;
    if (_uiTraceId) {
        const seg = _uiTraceToPageView.get(_uiTraceId);
        if (seg) opts.links = [{ context: seg.root }];
        _nextRootTraceId = _uiTraceId;
        try { span = _tracer.startSpan(`visit ${path}`, opts, ROOT_CONTEXT); }
        finally { _nextRootTraceId = null; }
    } else {
        span = _tracer.startSpan(`visit ${path}`, opts, _pageViewCtx);
    }
    // Not force-closed with the load subtree. _endVisit closes it at the end of the page view.
    _openSpans.delete(span);
    _visit = { span, visibleMs: 0, visibleSince: _isVisible() ? startTime : null };
}

function _endVisit(reason) {
    if (!_visit) return;
    const v = _visit;
    _visit = null;
    const now = Date.now();
    if (v.visibleSince !== null) v.visibleMs += Math.max(0, now - v.visibleSince);
    try {
        v.span.setAttribute(ATTR_PAGE_VIEW_VISIBLE_DURATION, v.visibleMs / 1000);
        v.span.setAttribute(ATTR_PAGE_VIEW_END_REASON, reason);
        // Default end time: the same OTel clock as page_view, so the visit never ends before it.
        v.span.end();
    } catch (_) {}
}

if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', () => {
        if (!_visit) return;
        const now = Date.now();
        if (document.visibilityState === 'hidden') {
            if (_visit.visibleSince !== null) _visit.visibleMs += Math.max(0, now - _visit.visibleSince);
            _visit.visibleSince = null;
        } else if (_visit.visibleSince === null) {
            _visit.visibleSince = now;
        }
    }, { capture: true });
}

// Trace age cap (trace_max_age_ms, unified mode only). A trace segment is the time one
// performance trace and its paired interaction trace are current. The first segment's root
// is page_view. At the cap the agent rolls over:
//   1. Ends the visit span (end_reason 'trace_rollover') and the previous continuation span.
//   2. Starts a page_view_continuation span: an INTERNAL root span in a new trace, with a
//      span link to page_view and the same page_view.id. _pageViewCtx moves to it, so later
//      fetch, XHR, logs and interactions (trace: 'page_view') go into the new trace.
//   3. trace: 'separate': pre-spins a new interaction trace, paired with the continuation.
//   4. Starts a new visit span in the new segment.
// Split and stock modes have no long-lived trace (each request or interaction is its own
// root), so there is nothing to roll over. A timer triggers the rollover. Browsers throttle
// timers in hidden tabs, so each entry point also checks the age (see _checkTraceAge).
const _CONTINUATION_SPAN_TYPE = 'page_view_continuation';
let _segmentSpan    = null; // current page_view_continuation span, or null in the first segment
let _segmentIndex   = 0;
let _segmentStart   = 0;    // ms epoch the current segment started, 0 when no cap is armed
let _rolloverTimer  = null;

function _startTraceAgeCap(start) {
    _stopTraceAgeCap();
    if (!cfg.trace_max_age_ms || !_pageViewSpan) return;
    _segmentStart  = start;
    _rolloverTimer = setTimeout(_rolloverTrace, Math.max(0, start + cfg.trace_max_age_ms - Date.now()));
}

function _stopTraceAgeCap() {
    if (_rolloverTimer) { clearTimeout(_rolloverTimer); _rolloverTimer = null; }
    _segmentStart = 0;
}

// Cheap enough for every fetch, XHR, log and interaction: one Date.now() comparison.
function _checkTraceAge() {
    if (_segmentStart && Date.now() - _segmentStart >= cfg.trace_max_age_ms) _rolloverTrace();
}

function _endTraceSegment() {
    if (!_segmentSpan) return;
    const s = _segmentSpan;
    _segmentSpan = null;
    try { s.end(); } catch (_) {}
}

function _rolloverTrace() {
    if (!_segmentStart || !_tracer || !_pageViewSpan) return;
    const now = Date.now();
    _endVisit('trace_rollover');
    _endTraceSegment();
    const pvSc = _pageViewSpan.spanContext();
    _segmentIndex += 1;
    const span = _tracer.startSpan(`continue ${_pvRoute}`, {
        kind:       SpanKind.INTERNAL,
        startTime:  now,
        links:      [{ context: pvSc }],
        attributes: {
            [ATTR_BROWSER_SPAN_TYPE]:       _CONTINUATION_SPAN_TYPE,
            [ATTR_PAGE_VIEW_TRACE_ID]:      pvSc.traceId,
            [ATTR_PAGE_VIEW_SPAN_ID]:       pvSc.spanId,
            [ATTR_PAGE_VIEW_TRACE_SEGMENT]: _segmentIndex,
        },
    }, ROOT_CONTEXT);
    // Not force-closed with the load subtree. The next rollover or the end of the page view closes it.
    _openSpans.delete(span);
    _segmentSpan = span;
    _pageViewCtx = trace.setSpan(ROOT_CONTEXT, span);
    _spinUiTrace(span);
    _startVisit(_pvRoute, now);
    _startTraceAgeCap(now);
}

const _uiTracerProvider = {
    getTracer(name, version, options) {
        return _uiTracer(_tracerProvider.getTracer(name, version, options));
    },
};

// Injects per-signal attrs on every span or log. Not resource attrs: session.id
// rolls over and client.address describes the connection.
const _identitySpanProcessor = {
    onStart(span) {
        _injectPerSignalAttrs(span);
        // A span in a separate interaction trace names the page_view trace it came from.
        const seg = _uiTraceToPageView.get(span.spanContext().traceId);
        if (seg) {
            span.setAttribute(ATTR_PAGE_VIEW_TRACE_ID, seg.pageView.traceId);
            span.setAttribute(ATTR_PAGE_VIEW_SPAN_ID,  seg.pageView.spanId);
        }
    },
    onEnd() {},
    forceFlush() { return Promise.resolve(); },
    shutdown()   { return Promise.resolve(); },
};

const _identityLogRecordProcessor = {
    onEmit(logRecord) { _injectPerSignalAttrs(logRecord); },
    forceFlush() { return Promise.resolve(); },
    shutdown()   { return Promise.resolve(); },
};

// Tracks open spans. On pagehide the SDK force-closes any still open before flush.
const _openSpans = new Set();
// Callback fired once when documentLoad ends (it ends last in the instrumentation).
let _onDocLoadEnd = null;
const _openSpanTracker = {
    onStart(span) { _openSpans.add(span); },
    onEnd(span)   {
        _openSpans.delete(span);
        // documentLoad closes after all children, so the load subtree is now complete.
        if (_onDocLoadEnd && span && span.name === 'documentLoad') {
            const cb = _onDocLoadEnd;
            _onDocLoadEnd = null;
            setTimeout(cb, 0); // defer: avoid re-entrancy inside a processor onEnd
        }
    },
    forceFlush()  { return Promise.resolve(); },
    shutdown()    { return Promise.resolve(); },
};

// Marker on spans kept for context and timing but not exported. Drops document-load
// resourceFetch spans for fetch or XHR URLs (they duplicate the network instrumentation span).
const _DROP_ATTR = 'brum.internal.drop';

// Wraps an exporting processor so _DROP_ATTR spans are not exported. onStart still
// forwards, keeping parent linkage.
const _dropFilterProcessor = (inner) => ({
    onStart(span, parentContext) { inner.onStart(span, parentContext); },
    onEnd(span) {
        if (span.attributes && span.attributes[_DROP_ATTR]) return;
        inner.onEnd(span);
    },
    forceFlush() { return inner.forceFlush(); },
    shutdown()   { return inner.shutdown(); },
});

// Declared before Traces: the span-metrics processor needs these instruments when
// TracerProvider is constructed.

// Agent-side RED metrics need both signals: spans to read, and metrics to emit.
const _agentMetricsOn = cfg.agent_metrics.enabled && cfg.metrics && cfg.traces;

// Connector-compatible metric names. Observe's Service Explorer queries these.
const RED_CALLS_METRIC    = 'traces.span.metrics.calls';
const RED_DURATION_METRIC = 'traces.span.metrics.duration';

// Dimensions on the .summary streams: the connector's implicit set plus
// observe.status_code. Drops otel.status_description and server.address (high cardinality).
const _RED_SUMMARY_DIMS = ['span.name', 'span.kind', 'otel.status_code', 'observe.status_code'];

// Metric Views for the RED streams. Both full-stream views are explicit: the SDK uses
// the default aggregation only when no view matches, so registering only the .summary
// views suppresses the full streams. The views live on the RED provider alone.
function _redViews() {
    const lim  = cfg.agent_metrics.cardinality_limit;
    const sum  = { type: AggregationType.SUM };
    // histogram.exponential.max_size: 100, matching Observe's collector config.
    const hist = { type: AggregationType.EXPONENTIAL_HISTOGRAM, options: { maxSize: 100, recordMinMax: true } };

    const views = [
        { instrumentName: RED_CALLS_METRIC,    aggregation: sum,  aggregationCardinalityLimit: lim },
        { instrumentName: RED_DURATION_METRIC, aggregation: hist, aggregationCardinalityLimit: lim },
    ];
    if (cfg.agent_metrics.summary_stream) {
        // One instrument, two streams. Extra view = extra storage, no extra recording.
        views.push(
            {
                instrumentName: RED_CALLS_METRIC, name: `${RED_CALLS_METRIC}.summary`,
                aggregation: sum, aggregationCardinalityLimit: lim,
                attributesProcessors: [createAllowListAttributesProcessor(_RED_SUMMARY_DIMS)],
            },
            {
                instrumentName: RED_DURATION_METRIC, name: `${RED_DURATION_METRIC}.summary`,
                aggregation: hist, aggregationCardinalityLimit: lim,
                attributesProcessors: [createAllowListAttributesProcessor(_RED_SUMMARY_DIMS)],
            },
        );
    }
    return views;
}

const _mkMetricReader = () => new PeriodicExportingMetricReader({
    exporter: _mkSignalExporter(OTLPMetricExporter, 'metrics', { temporalityPreference: 0 /* DELTA */ }),
    exportIntervalMillis: 30000,
});

let _meterProvider = null;
if (cfg.metrics) {
    _meterProvider = new MeterProvider({ resource: metricsResource, readers: [_mkMetricReader()] });
    metrics.setGlobalMeterProvider(_meterProvider);
}

// A resource belongs to a whole MeterProvider, so RED metrics get their own provider
// to carry redMetricsResource without changing the resource of web.vitals.*.
let _redMeterProvider = null;
if (_agentMetricsOn) {
    _redMeterProvider = new MeterProvider({
        resource: redMetricsResource,
        views:    _redViews(),
        readers:  [_mkMetricReader()],
    });
}

// Metrics are DELTA and the reader interval is 30s, so every terminal path must flush.
function _flushMetrics() {
    try { if (_meterProvider) _meterProvider.forceFlush(); } catch (_) {}
    try { if (_redMeterProvider) _redMeterProvider.forceFlush(); } catch (_) {}
}

// Browser equivalent of Observe's `spanmetrics` connector: read each span as it ends
// and derive traces.span.metrics.{calls,duration}. Read-only: values are computed in
// memory onto the metric point. Never calls setAttribute, updateName, or setStatus.

// SpanKind enum maps to the OTLP enum name the connector emits as span.kind.
const _SPAN_KIND_NAMES = {
    [SpanKind.INTERNAL]: 'SPAN_KIND_INTERNAL',
    [SpanKind.SERVER]:   'SPAN_KIND_SERVER',
    [SpanKind.CLIENT]:   'SPAN_KIND_CLIENT',
    [SpanKind.PRODUCER]: 'SPAN_KIND_PRODUCER',
    [SpanKind.CONSUMER]: 'SPAN_KIND_CONSUMER',
};

// transform/add_span_status_code: collapse status spellings into observe.status_code,
// first match wins. Only http.* occurs in a browser, but the full chain is honoured for
// app-set attrs. grpc/rpc/http.status_code have no stable constant, so they stay literal.
const _STATUS_CODE_KEYS = [
    ATTR_RPC_GRPC_STATUS_CODE,
    'grpc.status_code',
    'rpc.status_code',
    'http.status_code',
    ATTR_HTTP_RESPONSE_STATUS_CODE,
];

const _RED_STATUS_DESC_MAX = 128;

let _recordSpanMetrics = null;

if (_redMeterProvider) {
    // From _redMeterProvider directly, not the global getMeter(): the RED Views and the
    // RED resource live on this provider, so the instruments must belong to it.
    const _meter = _redMeterProvider.getMeter(BRUM_SDK_NAME);
    const _calls = _meter.createCounter(RED_CALLS_METRIC, {
        description: 'Number of spans observed, by span name, kind and status.',
        valueType:   ValueType.INT,
    });
    const _durations = _meter.createHistogram(RED_DURATION_METRIC, {
        description: 'Duration of observed spans.',
        unit:        'ms',
    });

    const _kinds    = cfg.agent_metrics.span_kinds.map(k => `SPAN_KIND_${k}`);
    const _peerDims = cfg.agent_metrics.peer_dimensions;
    const _maxMs    = cfg.agent_metrics.max_span_duration_ms;

    // Sampled spans undercount, so weight each call by 1/rate. Histogram stays unweighted:
    // percentiles from a sample already hold.
    const _weight = (cfg.agent_metrics.scale_by_sample_rate && cfg.trace_sample_rate > 0)
        ? Math.max(1, Math.round(1 / cfg.trace_sample_rate))
        : 1;

    _recordSpanMetrics = (span) => {
        const attrs = span.attributes || {};

        // Skip drop-filtered spans (duplicate resourceFetch for fetch or XHR URLs).
        if (attrs[_DROP_ATTR]) return;

        // filter/drop_non_apm_spans, widened to CLIENT (see the config span_kinds note).
        const kind = _SPAN_KIND_NAMES[span.kind];
        if (!kind || _kinds.indexOf(kind) < 0) return;

        // filter/drop_long_spans: one stuck span distorts the duration percentiles.
        const d = span.duration || [0, 0];
        const durationMs = d[0] * 1e3 + d[1] / 1e6;
        if (durationMs > _maxMs) return;

        const point = { 'span.name': span.name, 'span.kind': kind };

        // Post-transform shape: otel.status_code of OK or ERROR, omitted when unset. Writing
        // it directly matches the collector's transform, which maps status.code then deletes it.
        const status = span.status || {};
        if (status.code === SpanStatusCode.OK) {
            point['otel.status_code'] = 'OK';
        } else if (status.code === SpanStatusCode.ERROR) {
            point['otel.status_code'] = 'ERROR';
            // Copies the status message (transform/shape_spans_for_red_metrics). Truncated, error-only.
            if (status.message) {
                point['otel.status_description'] = String(status.message).slice(0, _RED_STATUS_DESC_MAX);
            }
        }

        for (let i = 0; i < _STATUS_CODE_KEYS.length; i++) {
            const v = attrs[_STATUS_CODE_KEYS[i]];
            if (v !== undefined && v !== null) {
                point['observe.status_code'] = v;
                break;
            }
        }

        // Callee host on outbound calls (groupbyattrs/peers). Draws the service-map edge.
        if (_peerDims && span.kind === SpanKind.CLIENT && attrs[ATTR_SERVER_ADDRESS]) {
            point[ATTR_SERVER_ADDRESS] = attrs[ATTR_SERVER_ADDRESS];
        }

        _calls.add(_weight, point);
        _durations.record(durationMs, point);
    };

    // Terminal flush for split and stock modes (no page_view block, no _flushSignals).
    // Unified flushes via _flushSignals after the span ends, so no listener here.
    if (cfg.trace_mode !== 'unified' && typeof window !== 'undefined') {
        window.addEventListener('pagehide', _flushMetrics, { capture: true });
    }
}

const _spanMetricsProcessor = {
    onStart() {},
    onEnd(span) { if (_recordSpanMetrics) _recordSpanMetrics(span); },
    forceFlush() { return Promise.resolve(); },
    shutdown()   { return Promise.resolve(); },
};

let _tracerProvider = null;
let _tracer         = null;
let _pageViewSpan   = null;
let _pageViewCtx    = null;
let _pageViewEnded  = false;
let _unregisterSpaNav = null; // test suite only, see unregisterInstrumentations
let _isUnloading    = false; // set on pagehide: skips async gzip so fetch fires before the event loop stops

if (cfg.traces) {
    // Identity and open-span tracker first, then batch export. _spanMetricsProcessor is
    // its own entry so it sees every span, exported or not.
    _tracerProvider = new TracerProvider({
        resource,
        sampler: _gatedSampler(new ParentBasedSampler({ root: new TraceIdRatioBasedSampler(cfg.trace_sample_rate) })),
        idGenerator: _idGenerator,
        spanProcessors: [
            _identitySpanProcessor,
            _openSpanTracker,
            _spanMetricsProcessor,
            // sdk-trace 3.x takes a single options object, so the exporter is a named field.
            _dropFilterProcessor(new BatchSpanProcessor({
                exporter: _gatedExporter(_mkSignalExporter(OTLPTraceExporter, 'traces')),
                scheduledDelayMillis: 1000, maxExportBatchSize: 64, maxQueueSize: 2048, exportTimeoutMillis: 30000,
            })),
        ],
    });
    // sdk-trace 3.x has no register(), so set the globals that WebTracerProvider.register() set.
    const _contextManager = new ZoneContextManager();
    _contextManager.enable();
    context.setGlobalContextManager(_contextManager);
    propagation.setGlobalPropagator(_gatedPropagator(new CompositePropagator({
        propagators: [new W3CTraceContextPropagator(), new W3CBaggagePropagator()],
    })));
    trace.setGlobalTracerProvider(_tracerProvider);
    _tracer = trace.getTracer(cfg.service_name);
    _initExportGate();
}

let _loggerProvider = null;
if (cfg.logs) {
    // Identity processor first so session.id and page_view.id land before the batch enqueues.
    _loggerProvider = new LoggerProvider({
        resource,
        processors: [
            _identityLogRecordProcessor,
            // sdk-logs takes a single options object, so the exporter is a named field.
            new BatchLogRecordProcessor({
                exporter: _mkSignalExporter(OTLPLogExporter, 'logs'),
                // The default 5s delay holds a single console.log for 5s. Use 1s, with a batch size ceiling.
                scheduledDelayMillis: 1000,
                maxExportBatchSize:   64,
                maxQueueSize:         2048,
                exportTimeoutMillis:  30000,
            }),
        ],
    });
    logs.setGlobalLoggerProvider(_loggerProvider);
}

// SpanKind.SERVER root for every signal this page produces. Exposed via window.__ogm.
if (cfg.traces && cfg.trace_mode === 'unified') {
    // Span name "GET /path" ({method} {http.route}). Normalised path, raw in url.path and url.full.
    const _pvPath = normalizePath(
        (typeof window !== 'undefined' && window.location) ? window.location.pathname : '/'
    );
    // Document response status, when the browser exposes it. Navigation Timing
    // responseStatus covers the hard navigation (Chrome 109+, Firefox 129+, not Safari).
    // 0 means unsupported or restricted, treated as unknown.
    const _navEntry = (typeof performance !== 'undefined' && typeof performance.getEntriesByType === 'function')
        ? performance.getEntriesByType('navigation')[0]
        : undefined;
    const _pvStatus = (_navEntry && _navEntry.responseStatus > 0) ? _navEntry.responseStatus : undefined;
    // Anchor to navigation start so the root encloses backdated child spans.
    const _pvStart = (typeof performance !== 'undefined' && performance.timeOrigin)
        ? performance.timeOrigin
        : Date.now() - ((typeof performance !== 'undefined' && performance.now) ? performance.now() : 0);
    _pageViewSpan = _tracer.startSpan(`GET ${_pvPath}`, {
        kind: SpanKind.SERVER,
        startTime: _pvStart,
        attributes: {
            // Marker off the span name so page_view stays queryable ({method} {route}).
            [ATTR_BROWSER_SPAN_TYPE]: 'page_view',
            [ATTR_HTTP_REQUEST_METHOD]: 'GET',
            [ATTR_HTTP_ROUTE]:          _pvPath,
            // undefined when unknown. setAttributes skips null-ish, so no fabricated status.
            [ATTR_HTTP_RESPONSE_STATUS_CODE]: _pvStatus,
            [ATTR_URL_PATH]:            (typeof window !== 'undefined' && window.location) ? window.location.pathname : '',
            [ATTR_URL_FULL]:            (typeof window !== 'undefined' && window.location) ? scrubUrl(window.location.href) : '',
            // page_view declares its own url.scheme and url.domain. The injector skips page url.*
            // on a span with url.full (see _injectPerSignalAttrs).
            [ATTR_URL_SCHEME]:          (typeof window !== 'undefined' && window.location && window.location.protocol) ? window.location.protocol.replace(':', '') : '',
            [ATTR_URL_DOMAIN]:          (typeof window !== 'undefined' && window.location) ? window.location.hostname : '',
        },
    });
    // SERVER span semconv: only 5xx is an error. 4xx is the caller's, so UNSET.
    if (_pvStatus >= 500) {
        _pageViewSpan.setStatus({ code: SpanStatusCode.ERROR });
    }
    _pageViewCtx = trace.setSpan(context.active(), _pageViewSpan);
    _pvRoute = _pvPath;
    _spinUiTrace(_pageViewSpan);
    _startVisit(_pvPath, _pvStart);
    // Age counts from navigation start, the start of page_view.
    _startTraceAgeCap(_pvStart);
    if (typeof window !== 'undefined') {
        // Flushes traces, logs, and metrics. Callers (_endPageView, pagehide) end their
        // spans first, so the RED data points exist before this DELTA flush runs.
        const _flushSignals = () => {
            try { if (_tracerProvider) _tracerProvider.forceFlush(); } catch (_) {}
            try { if (_loggerProvider) _loggerProvider.forceFlush(); } catch (_) {}
            _flushMetrics();
        };

        // page_view stays open until documentLoad closes (it ends last), so the root encloses
        // the full load subtree. A failsafe timer closes it if documentLoad never ends.
        const _PAGE_VIEW_FAILSAFE_MS = 30000;
        let _failsafeTimer = null;

        const _endPageView = () => {
            if (_pageViewEnded) return;
            _pageViewEnded = true;
            // Do not set _isUnloading here. This runs while the page is live, not on unload.
            if (_failsafeTimer) { clearTimeout(_failsafeTimer); _failsafeTimer = null; }
            try { _pageViewSpan.end(); } catch (_) {}
            _openSpans.forEach(s => { try { s.end(); } catch (_) {} });
            _openSpans.clear();
            _flushSignals();
        };

        _failsafeTimer = setTimeout(_endPageView, _PAGE_VIEW_FAILSAFE_MS);

        if (cfg.dom_elements) {
            // Close page_view when documentLoad ends (via _openSpanTracker.onEnd).
            _onDocLoadEnd = _endPageView;
        } else {
            // No documentLoad span in this mode. Close one macrotask after `load`.
            const _scheduleEndOnLoad = () => setTimeout(_endPageView, 0);
            if (document.readyState === 'complete') {
                _scheduleEndOnLoad();
            } else {
                window.addEventListener('load', _scheduleEndOnLoad, { once: true, capture: true });
            }
        }

        // pagehide is the definitive unload. Always close open spans and flush, even when page_view ended.
        window.addEventListener('pagehide', () => {
            _isUnloading = true;
            if (_failsafeTimer) { clearTimeout(_failsafeTimer); _failsafeTimer = null; }
            if (!_pageViewEnded) {
                _pageViewEnded = true;
                try { _pageViewSpan.end(); } catch (_) {}
            }
            // After page_view, so the visit ends at or after it.
            _endVisit('pagehide');
            _endTraceSegment();
            // bfcache restore re-arms the cap in _reopenPageView.
            _stopTraceAgeCap();
            _openSpans.forEach(s => { try { s.end(); } catch (_) {} });
            _openSpans.clear();
            _flushSignals();
        }, { capture: true });

        // visibilitychange = tab switch or nav start. Flush, but do not end page_view. It fires
        // before pagehide, and ending here drops the final fetch span from that flush.
        document.addEventListener('visibilitychange', () => {
            if (document.visibilityState === 'hidden') _flushSignals();
        }, { capture: true });
        // bfcache restore: fresh page_view span so back/forward gets a new trace ID.
        window.addEventListener('pageshow', (event) => {
            if (event.persisted) _reopenPageView();
        }, { capture: true });

        // SPA route tracking: each soft navigation from the OTel NavigationInstrumentation
        // mints a fresh page_view span. It reports a change only when the URL changes. A
        // replace is not a new page. The page load event has no type, and page_view exists.
        // This logger provider only reads the events, so it needs no logs signal. Soft-navs
        // emit no new resource spans, but fetch and XHR still parent under page_view.
        if (cfg.spa_routes) {
            const _spaNavLoggerProvider = {
                getLogger() {
                    return {
                        emit(record) {
                            const type = record && record.attributes && record.attributes['browser.navigation.type'];
                            if (type && type !== 'replace') setTimeout(_reopenPageView, 0);
                        },
                    };
                },
            };
            try {
                const instr = new NavigationInstrumentation();
                instr.enable({ loggerProvider: _spaNavLoggerProvider });
                _unregisterSpaNav = () => instr.disable();
            } catch (_) {}
        }
    }
}

// Bridge for api.js: exposes page context, session and page_view IDs, and version.
if (typeof window !== 'undefined') {
    window.__ogm = {
        get withPageContext() {
            _checkTraceAge();
            return _pageViewCtx ? (fn) => context.with(_pageViewCtx, fn) : (fn) => fn();
        },
        endPageView: () => {
            try { if (_pageViewSpan) _pageViewSpan.end(); } catch (_) {}
        },
        get sessionId()  { return _currentSessionId(); },
        get pageViewId() { return _pageViewId; },
        // 'open' or 'closed'. See export_check.
        get traceExport() { return _exportGate; },
        get pageViewTraceId() {
            try { return _pageViewSpan ? _pageViewSpan.spanContext().traceId : undefined; }
            catch (_) { return undefined; }
        },
        version: BRUM_VERSION,
        // Internal handles for the test suite. Not part of the public API. The
        // integration tests load the compiled bundle and drive the real code
        // through these rather than re-implementing it. netIgnoreUrls is attached
        // later, once otlpIgnore is built.
        _internal: {
            dropFilterProcessor: _dropFilterProcessor,
            DROP_ATTR: _DROP_ATTR,
            traceMaxAgeMs: cfg.trace_max_age_ms,
            // Forces a trace rollover now, as if trace_max_age_ms elapsed.
            rolloverTrace: () => _rolloverTrace(),
        },
    };
}

// Mints a fresh page_view span (new trace ID) on bfcache restore or SPA route change.
function _reopenPageView() {
    if (!cfg.traces || !_tracer) return;
    // SPA route change. After a bfcache restore, pagehide already ended the visit.
    _endVisit('route_change');
    _endTraceSegment();
    _segmentIndex = 0;
    // End the previous span if still open (SPA nav). bfcache already closed it on pagehide.
    if (!_pageViewEnded && _pageViewSpan) {
        _pageViewEnded = true;
        try { _pageViewSpan.end(); } catch (_) {}
        _openSpans.forEach(s => { try { s.end(); } catch (_) {} });
        _openSpans.clear();
    }
    _isUnloading   = false; // reset: bfcache restore is a live page, not unloading
    // Restart LCP early-flush timer for this bfcache visit.
    if (_flushCwv && typeof window !== 'undefined') {
        clearTimeout(_cwvEarlyTimer);
        _cwvEarlyTimer = setTimeout(_flushCwv, 10000);
    }
    try { if (_tracerProvider) _tracerProvider.forceFlush(); } catch (_) {}
    try { if (_loggerProvider) _loggerProvider.forceFlush(); } catch (_) {}
    for (const k in _pageUrlAttrs) delete _pageUrlAttrs[k];
    if (typeof window !== 'undefined' && window.location) {
        const loc = window.location;
        if (loc.href)     _pageUrlAttrs[ATTR_URL_FULL]   = scrubUrl(loc.href);
        if (loc.protocol) _pageUrlAttrs[ATTR_URL_SCHEME] = loc.protocol.replace(':', '');
        if (loc.hostname) _pageUrlAttrs[ATTR_URL_DOMAIN] = loc.hostname;
        if (loc.pathname) _pageUrlAttrs[ATTR_URL_PATH]   = loc.pathname;
    }
    _pageViewId = uuidv4();
    const _pvPath = normalizePath(
        (typeof window !== 'undefined' && window.location) ? window.location.pathname : '/'
    );
    const _pvStart = Date.now();
    _pageViewSpan = _tracer.startSpan(`GET ${_pvPath}`, {
        kind: SpanKind.SERVER,
        startTime: _pvStart,
        attributes: {
            // Marker kept off the span name (see the unified init block).
            [ATTR_BROWSER_SPAN_TYPE]: 'page_view',
            [ATTR_HTTP_REQUEST_METHOD]: 'GET',
            [ATTR_HTTP_ROUTE]:          _pvPath,
            [ATTR_URL_PATH]:            (typeof window !== 'undefined' && window.location) ? window.location.pathname : '',
            [ATTR_URL_FULL]:            (typeof window !== 'undefined' && window.location) ? scrubUrl(window.location.href) : '',
            // Declares its own url.scheme and url.domain (see the unified init block).
            [ATTR_URL_SCHEME]:          (typeof window !== 'undefined' && window.location && window.location.protocol) ? window.location.protocol.replace(':', '') : '',
            [ATTR_URL_DOMAIN]:          (typeof window !== 'undefined' && window.location) ? window.location.hostname : '',
        },
    });
    _pageViewCtx  = trace.setSpan(context.active(), _pageViewSpan);
    _pageViewEnded = false;
    _pvRoute = _pvPath;
    // New page view, new interaction trace (SPA route change or bfcache restore).
    _spinUiTrace(_pageViewSpan);
    _startVisit(_pvPath, _pvStart);
    // New page view, new trace: the age cap restarts.
    _startTraceAgeCap(_pvStart);
    // Refresh traceparent meta for the new trace (document-load does not re-run here).
    _publishTraceparentMeta();
}

// Per trace_mode:
//   unified: stock document-load, registered inside _pageViewCtx, so its spans nest under
//            page_view. fetch and XHR also parent there, except inside an interaction.
//            user_interactions.trace picks the interaction parent (see _uiTracer).
//   split: enable everything stock. fetch and XHR are separate root traces.
//   stock: enable everything stock, with no page_view.
const otlpIgnore = [/\/v1\/(traces|metrics|logs)/];
// Exclude BRUM's own client-IP probe from instrumentation (internal traffic, not an app call).
if (cfg.client_ip && cfg.client_ip.enabled && cfg.client_ip.trace_url) {
    try {
        otlpIgnore.push(new RegExp(cfg.client_ip.trace_url.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
    } catch (_) { /* invalid URL: the probe stays instrumented */ }
}

// Expose the real ignore list to the test suite (see the _internal note above).
if (typeof window !== 'undefined' && window.__ogm && window.__ogm._internal) {
    window.__ogm._internal.netIgnoreUrls = otlpIgnore;
    window.__ogm._internal.unregisterInstrumentations = () => {
        _unregisterInstr.forEach(fn => fn());
        _eventInstr.forEach(i => { try { i.disable(); } catch (_) {} });
        if (_unregisterSpaNav) _unregisterSpaNav();
    };
}

// load_timing 'events' replaces the document-load spans with timing events (see below).
const _useStockDocLoad = cfg.dom_elements && cfg.load_timing === 'spans';

// The semconv URL redaction (credentials and signature parameters) that the deprecated
// contrib fetch and XHR instrumentations applied by default. The upstream modules apply
// none, so the agent keeps it for the same url.full.
// https://opentelemetry.io/docs/specs/semconv/registry/attributes/url/
const _SEMCONV_REDACT_PARAMS = ['sig', 'Signature', 'AWSAccessKeyId', 'X-Goog-Signature',
    'X-Amz-Signature', 'X-Amz-Credential', 'X-Amz-Security-Token'];
function _redactUrl(url) {
    let u;
    try { u = new URL(url); } catch (_) { return url; }
    let redacted = false;
    if (u.username || u.password) {
        u.username = 'REDACTED';
        u.password = 'REDACTED';
        redacted = true;
    }
    if (u.search.length > 1) {
        let changed = false;
        const pairs = u.search.slice(1).split('&').map((pair) => {
            const i = pair.indexOf('=');
            const key = i === -1 ? pair : pair.slice(0, i);
            let name = key;
            try { name = decodeURIComponent(key.replace(/\+/g, ' ')); } catch (_) {}
            if (_SEMCONV_REDACT_PARAMS.indexOf(name) < 0) return pair;
            changed = true;
            return `${key}=REDACTED`;
        });
        if (changed) {
            u.search = `?${pairs.join('&')}`;
            redacted = true;
        }
    }
    return redacted ? u.href : url;
}

// The instrumentations set url.full (through sanitizeUrl), server.address and server.port.
// This hook renames the span and adds url.template.
const _fetchHook = (span /*, request, response */) => {
    const attrs  = span.attributes || {};
    const url    = attrs[ATTR_URL_FULL];
    const method = attrs[ATTR_HTTP_REQUEST_METHOD];
    if (typeof url === 'string') {
        let parsedPath = null;
        try { parsedPath = new URL(url).pathname; } catch (_) {}

        // Rename off the OTel default (a full URL means high cardinality) to {method} {target}.
        // https://opentelemetry.io/docs/specs/semconv/http/http-spans/#name
        // resolveRoute re-parses with the page base only when that parse threw (a relative URL).
        const tmpl = resolveRoute(url, parsedPath);
        span.updateName(clientSpanName(method, tmpl));
        if (tmpl) span.setAttribute(ATTR_URL_TEMPLATE, tmpl);
    }
};

// Per-request timing events (DNS, TCP, TLS) bloat span payloads, and page_view plus CWV
// metrics already cover timing, so document-load suppresses them. The upstream fetch and
// XHR modules add no such events.
const _ignoreNetworkEvents = true;

const _netInstrOptions = {
    ignoreUrls: otlpIgnore,
    sanitizeUrl: (url) => scrubUrl(_redactUrl(url)),
    applyCustomAttributesOnSpan: _fetchHook,
};

// Unregister functions from registerInstrumentations, exposed to the test suite only.
const _unregisterInstr = [];

// Size and cache data from the Resource Timing entry of a resourceFetch span. The keys match
// the upstream ResourceTimingInstrumentation events. A cross-origin resource without a
// Timing-Allow-Origin header reports 0 for every size, so its cache state stays unknown.
function _setResourceTimingAttrs(span, r) {
    const num = (v) => (typeof v === 'number' && isFinite(v) ? v : undefined);
    const transfer = num(r.transferSize);
    const decoded  = num(r.decodedBodySize);
    span.setAttributes({
        'browser.resource_timing.initiator_type':    r.initiatorType || undefined,
        'browser.resource_timing.transfer_size':     transfer,
        'browser.resource_timing.encoded_body_size': num(r.encodedBodySize),
        'browser.resource_timing.decoded_body_size': decoded,
        // Chromium only: 'cache', 'navigational-prefetch', or '' for the network.
        'browser.resource_timing.delivery_type':     typeof r.deliveryType === 'string' ? r.deliveryType : undefined,
        // 0 means unknown (unsupported, or cross-origin without CORS).
        [ATTR_HTTP_RESPONSE_STATUS_CODE]:            num(r.responseStatus) > 0 ? r.responseStatus : undefined,
    });
    // A local cache hit transfers nothing but has a body. Bytes on the wire mean no cache hit.
    let cacheHit;
    if (r.deliveryType === 'cache') cacheHit = true;
    else if (transfer > 0) cacheHit = false;
    else if (transfer === 0 && decoded > 0) cacheHit = true;
    if (cacheHit !== undefined) span.setAttribute('browser.resource_timing.cache_hit', cacheHit);
}

// document-load starts every span as INTERNAL and has no option for the kind. documentFetch
// and resourceFetch each record one HTTP request, so they start as CLIENT here. The kind
// must be set at start, because the sampler and the span processors read it then.
// documentLoad covers the whole page load, not one request, so it stays INTERNAL.
const _DOC_LOAD_CLIENT_SPANS = new Set(['documentFetch', 'resourceFetch']);
const _docLoadTracerProvider = {
    getTracer(name, version, options) {
        const inner = _tracerProvider.getTracer(name, version, options);
        return {
            startSpan(spanName, opts = {}, ctx) {
                if (!_DOC_LOAD_CLIENT_SPANS.has(spanName)) return inner.startSpan(spanName, opts, ctx);
                const attributes = { ...opts.attributes };
                // resourceFetch gets server.address from its URL in applyCustomAttributesOnSpan.
                if (spanName === 'documentFetch' && typeof window !== 'undefined' && window.location) {
                    attributes[ATTR_SERVER_ADDRESS] = window.location.hostname;
                    if (window.location.port) attributes[ATTR_SERVER_PORT] = parseInt(window.location.port, 10);
                }
                return inner.startSpan(spanName, { ...opts, kind: SpanKind.CLIENT, attributes }, ctx);
            },
            startActiveSpan(...args) { return inner.startActiveSpan(...args); },
        };
    },
};

if (cfg.traces) {
    const _registerInstr = () => {
        if (_useStockDocLoad) {
            _unregisterInstr.push(registerInstrumentations({
                tracerProvider:  _docLoadTracerProvider,
                instrumentations: [new DocumentLoadInstrumentation({
                    ignoreNetworkEvents: _ignoreNetworkEvents,
                    // Separate flag from ignoreNetworkEvents: suppresses the paint events
                    // (firstPaint and firstContentfulPaint) added to the documentLoad span.
                    ignorePerformancePaintEvents: _ignoreNetworkEvents,
                    applyCustomAttributesOnSpan: {
                        resourceFetch: (span, resource) => {
                            // document-load emits a resourceFetch span per resource timing
                            // entry, including fetch and XHR calls that already have their own
                            // span. Flag those duplicates for drop. Keep true static resources.
                            const it = resource && resource.initiatorType;
                            if (it === 'fetch' || it === 'xmlhttprequest') {
                                span.setAttribute(_DROP_ATTR, true);
                                return;
                            }
                            try {
                                const u = new URL(resource.name);
                                span.setAttribute(ATTR_SERVER_ADDRESS, u.hostname);
                                if (u.port) span.setAttribute(ATTR_SERVER_PORT, parseInt(u.port, 10));
                            } catch (_) {}
                            _setResourceTimingAttrs(span, resource);
                        },
                    },
                })],
            }));
        }
        // Upstream modules: enable() with no deps uses the global tracer provider and propagator.
        if (cfg.network_requests) {
            for (const Instr of [FetchInstrumentation, XhrInstrumentation]) {
                try {
                    const instr = new Instr({ ..._netInstrOptions });
                    instr.enable();
                    _unregisterInstr.push(() => instr.disable());
                } catch (_) {}
            }
        }
    };

    // document-load parents its subtree only off <meta name="traceparent"> (it ignores the
    // active context). Publish page_view's context there so the load subtree nests under it.
    // Must run before the instrumentation's _collectPerformance reads the meta.
    _publishTraceparentMeta();

    if (cfg.trace_mode === 'unified' && _pageViewCtx) {
        context.with(_pageViewCtx, _registerInstr);
    } else {
        _registerInstr();
    }

    // Stock user-interaction plugin with stock options. Only its tracer is wrapped, to set
    // the parent per user_interactions.trace. shouldPreventSpanCreation is the stock hook.
    if (cfg.user_interactions.enabled) {
        _unregisterInstr.push(registerInstrumentations({
            tracerProvider: _uiTracerProvider,
            instrumentations: [
                new UserInteractionInstrumentation({
                    eventNames: cfg.user_interactions.event_names,
                    shouldPreventSpanCreation: (eventType, element, span) => {
                        // Opt-out marker. The plugin does not end a prevented span, so end it
                        // here and flag it so the export filter drops it.
                        if (element && typeof element.closest === 'function' && element.closest(`[${_UI_IGNORE_ATTR}]`)) {
                            span.setAttribute(_DROP_ATTR, true);
                            span.end();
                            return true;
                        }
                        // The plugin copies location.href raw. Scrub it like every other url.full.
                        if (typeof window !== 'undefined' && window.location) {
                            span.setAttribute(ATTR_URL_FULL, scrubUrl(window.location.href));
                        }
                        return false;
                    },
                }),
            ],
        }));
    }

    // App-handler fetch calls fire in the ROOT zone (no active span). Wrap window.fetch so
    // they fall back to _pageViewCtx and parent under page_view. A call inside an interaction
    // keeps its context, so the request nests under the interaction that caused it.
    // There is no _pageViewEnded check, because OTel accepts children of ended spans. There is
    // no getActiveSpan() check, because it gives false negatives during the load burst, when
    // resource instrumentation holds an active span.
    if (cfg.network_requests && typeof window !== 'undefined' && window.fetch) {
        const _instrFetch = window.fetch.bind(window);
        window.fetch = function(...args) {
            if (_pageViewCtx && !_inInteraction()) {
                _checkTraceAge();
                return context.with(_pageViewCtx, () => _instrFetch(...args));
            }
            return _instrFetch(...args);
        };
    }

    // Symmetric to the window.fetch wrap: app-triggered XHR send() runs in the ROOT zone,
    // so wrap it to run within _pageViewCtx and parent under page_view. The XHR module
    // starts its span in send().
    if (cfg.network_requests && typeof XMLHttpRequest !== 'undefined' && XMLHttpRequest.prototype && XMLHttpRequest.prototype.send) {
        const _instrSend = XMLHttpRequest.prototype.send;
        XMLHttpRequest.prototype.send = function (...args) {
            if (_pageViewCtx && !_inInteraction()) {
                _checkTraceAge();
                return context.with(_pageViewCtx, () => _instrSend.apply(this, args));
            }
            return _instrSend.apply(this, args);
        };
    }
}

// Logger provider for the opentelemetry-browser event instrumentations. They emit in the
// active context, which is the ROOT zone in most browser callbacks. The wrapper falls back
// to _logCtx(), so each event correlates with page_view like the agent's own logs. It also
// scrubs url.full like every other url.full. When drop(record) returns true, the record is dropped.
function _eventLoggerProvider(drop) {
    return {
        getLogger(name, version, options) {
            const inner = _loggerProvider.getLogger(name, version, options);
            return {
                emit(record) {
                    let r = record;
                    try {
                        if (drop && drop(r)) return;
                        r = { ...r };
                        const url = r.attributes && r.attributes[ATTR_URL_FULL];
                        if (typeof url === 'string') r.attributes = { ...r.attributes, [ATTR_URL_FULL]: scrubUrl(url) };
                        if (!r.context) r.context = _logCtx();
                    } catch (_) {}
                    inner.emit(r);
                },
            };
        },
    };
}

// Enabled event instrumentations, exposed to the test suite only.
const _eventInstr = [];
if (typeof window !== 'undefined' && window.__ogm && window.__ogm._internal) {
    window.__ogm._internal.eventInstrumentations = _eventInstr;
}

// The constructor only stores the config. The first enable() locks the wrapped logger
// provider, so it is passed there. With no logs signal, there is nothing to emit into.
function _enableEventInstr(Instr, config = {}, drop) {
    if (!_loggerProvider) return;
    try {
        const instr = new Instr(config);
        instr.enable({ loggerProvider: _eventLoggerProvider(drop) });
        _eventInstr.push(instr);
    } catch (_) {}
}

let _flushCwv       = null;  // lifted to module scope so _reopenPageView can restart the LCP timer
let _cwvEarlyTimer  = null;

// cwv_mode 'events': one browser.web_vital log event per report. reportAllChanges matches
// the metrics path, so idle pages and quick exits still report. A metric can report more
// than once: the latest event per browser.web_vital.id holds the value, and the
// browser.web_vital.delta values add up to it.
if (cfg.cwv_metrics && cfg.cwv_mode === 'events') {
    _enableEventInstr(WebVitalsInstrumentation, { reportAllChanges: true });
}

if (cfg.cwv_metrics && cfg.cwv_mode === 'metrics' && cfg.metrics) {
    const meter = metrics.getMeter(BRUM_SDK_NAME);

    const lcp  = meter.createHistogram('web.vitals.lcp',  { unit: 'ms' });
    const inp  = meter.createHistogram('web.vitals.inp',  { unit: 'ms' });
    const fcp  = meter.createHistogram('web.vitals.fcp',  { unit: 'ms' });
    const ttfb = meter.createHistogram('web.vitals.ttfb', { unit: 'ms' });
    const cls  = meter.createHistogram('web.vitals.cls',  { unit: '1' });

    // Buffer latest value per metric. _flushCwv records and clears each entry, so no
    // value is sent twice across flush paths.
    const _cwv = {};

    const _cwvPage = () => (typeof window !== 'undefined' && window.location)
        ? normalizePath(window.location.pathname) : '';

    _flushCwv = () => {
        const page = _cwvPage();
        for (const key in _cwv) {
            const e = _cwv[key];
            e.histogram.record(e.value, {
                page,
                rating:          e.rating,
                navigation_type: e.navigationType || 'navigate',
            });
            delete _cwv[key];
        }
        _flushMetrics();
    };

    // WebVitalsInstrumentation emits only log records. This logger provider turns each
    // browser.web_vital record into a buffered histogram value, so the instrumentation
    // works with no logs signal. The latest report per metric wins: for LCP that is the
    // largest candidate, for INP and CLS the running worst value.
    const _histogramFor = { lcp, inp, fcp, ttfb, cls };
    const _cwvLoggerProvider = {
        getLogger() {
            return {
                emit(record) {
                    const a = record && record.attributes;
                    const histogram = a && _histogramFor[a['browser.web_vital.name']];
                    if (!histogram) return;
                    _cwv[a['browser.web_vital.name']] = {
                        histogram,
                        value:          a['browser.web_vital.value'],
                        rating:         a['browser.web_vital.rating'],
                        navigationType: a['browser.web_vital.navigation_type'],
                    };
                },
            };
        },
    };

    // reportAllChanges: without it, LCP, INP and CLS report only on interaction or page
    // hide. Then the 10s early flush finds nothing on an idle page, and a page that closes
    // without a hide (Selenium, quick exit) records nothing. FCP and TTFB report once.
    try {
        const instr = new WebVitalsInstrumentation({ reportAllChanges: true });
        instr.enable({ loggerProvider: _cwvLoggerProvider });
    } catch (_) {}

    if (typeof window !== 'undefined') {
        // 10-second timer: catches FCP, TTFB, LCP, and any early INP and CLS updates.
        _cwvEarlyTimer = setTimeout(_flushCwv, 10000);
        window.addEventListener('pagehide', () => {
            clearTimeout(_cwvEarlyTimer);
            _flushCwv();
        }, { capture: true });
    }
}

// One browser.navigation event for the hard load and for each route change. Only events:
// spa_routes still decides whether a route change starts a new page_view.
if (cfg.navigation_events) {
    _enableEventInstr(NavigationInstrumentation, { sanitizeUrl: scrubUrl });
}

// load_timing 'events': one browser.navigation_timing event per document load, and one
// browser.resource_timing event per resource. With network_requests on, a fetch or XHR call
// already has its own CLIENT span, so its resource entry is dropped, as with resourceFetch.
if (cfg.load_timing === 'events') {
    _enableEventInstr(NavigationTimingInstrumentation);
    const _dupNetTypes = (cfg.traces && cfg.network_requests) ? ['fetch', 'xmlhttprequest'] : [];
    _enableEventInstr(
        ResourceTimingInstrumentation,
        { ignoreUrls: otlpIgnore },
        (r) => _dupNetTypes.indexOf(r.attributes && r.attributes['browser.resource_timing.initiator_type']) >= 0,
    );
}

// Resolve best context for log-trace correlation: active span (for example, a fetch
// or XHR child), then page_view span, then SDK default.
function _logCtx() {
    if (trace.getActiveSpan()) return context.active();
    _checkTraceAge();
    return _pageViewCtx || context.active();
}

if (cfg.errors && typeof window !== 'undefined') {
    const _sendLogs = cfg.error_mode !== 'span';
    const _sendSpan = cfg.error_mode !== 'logs';
    // error_source 'otel': the ErrorsInstrumentation writes the log record, so the agent
    // writes none. Its listeners below still add the span event and the ERROR status.
    const _otelErrors = cfg.error_source === 'otel';
    const _logger   = (cfg.logs && _sendLogs && !_otelErrors) ? logs.getLogger('observe-brum') : null;
    if (_sendLogs && _otelErrors) {
        _enableEventInstr(ErrorsInstrumentation, {
            applyCustomAttributes: () => ({ 'page.pathname': window.location.pathname }),
        });
    }

    const recordError = (err, source) => {
        const message = (err && err.message) || String(err) || 'unknown error';
        const stack   = (err && err.stack)   || '';
        const name    = (err && err.name)    || 'Error';

        if (_logger) {
            _logger.emit({
                context:        _logCtx(),
                severityNumber: SeverityNumber.ERROR,
                severityText:   'ERROR',
                body:           message,
                attributes: {
        [ATTR_EXCEPTION_TYPE]:       name,
        [ATTR_EXCEPTION_MESSAGE]:    message,
        [ATTR_EXCEPTION_STACKTRACE]: stack,
                    'error.source':         source,
                    'page.pathname':        window.location.pathname,
                },
            });
        }
        if (_sendSpan && _pageViewSpan && err instanceof Error) {
            try { _pageViewSpan.recordException(err); } catch (_) { /* ignore */ }
        }
        // Mark span ERROR regardless of error_mode (status is independent of the span event).
        if (_pageViewSpan && err instanceof Error) {
            try { _pageViewSpan.setStatus({ code: SpanStatusCode.ERROR, message }); } catch (_) { /* ignore */ }
        }
    };

    window.addEventListener('error', (event) => {
        recordError(event.error || new Error(event.message || 'window.error'), 'window.error');
    });
    window.addEventListener('unhandledrejection', (event) => {
        const reason = event.reason;
        const err = reason instanceof Error ? reason : new Error(typeof reason === 'string' ? reason : JSON.stringify(reason));
        recordError(err, 'unhandledrejection');
    });
}

if (cfg.console_banner && typeof console !== 'undefined' && console.log) {
    const _art = [
        '⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⢀⠠⠀⠐⢀⠈⢀⠈⠀⠄⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀',
        '⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⢀⠀⠂⢀⠀⠀⠁⠀⠀⠀⠀⠁⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀',
        '⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠠⠀⠄⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀',
        '⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⢀⠈⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀',
        '⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠂⠀⠀⠀⠀⠀⠀⢀⣠⣴⣶⣶⣷⣶⣦⣤⣀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀',
        '⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⣴⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⠷⣄⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀',
        '⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⢀⣾⣿⣿⣿⣿⣿⣿⣿⡏⠛⣿⣧⠀⠘⣆⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀',
        '⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⢸⣿⣿⣿⣿⣿⣿⣿⣿⣧⡀⠘⣿⣧⣤⣿⠄⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀',
        '⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⢺⣿⣿⣿⣿⣿⣿⣿⣿⣿⣷⣿⣿⣿⣿⣿⠅⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀',
        '⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠈⣿⢿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⡿⡟⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀',
        '⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⣀⣤⣴⣶⣶⡈⢿⣟⣿⣿⣿⣿⣿⣿⣿⣿⣿⣻⠟⠁⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀',
        '⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⣠⣴⣿⣿⣿⣿⣿⣿⣽⢦⡉⠻⠾⣿⣽⣿⣽⡯⠷⠛⠁⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀',
        '⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⣠⣾⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣯⡷⣶⢤⣤⣤⣤⡴⣶⣄⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀',
        '⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⣰⣿⡿⠿⢿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣷⣷⣷⣿⣿⣿⣦⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀',
        '⠀⠀⠀⠀⠀⠀⠀⠀⠀⣰⡿⢃⣴⣶⣆⢹⣿⣿⣿⣿⣿⣿⣿⣿⢿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣇⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀',
        '⠀⠀⠀⠀⠀⠀⠀⠀⠀⣿⡇⢼⣿⣿⡿⢐⣿⣿⣿⣿⣿⡿⠉⠠⢀⢀⠈⢉⠙⠛⠻⠻⠿⠿⢿⡀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀',
        '⠀⠀⠀⠀⠀⠀⠀⠀⢨⣿⣧⡘⠿⠟⢡⣾⣿⣿⡁⢀⣿⠁⠌⢌⠐⠄⠨⠀⠐⠀⠂⠀⠄⢀⠀⡇⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀',
        '⠀⠀⠀⠀⠀⠀⠀⠀⠐⣿⣽⣿⣶⣿⣿⣿⣿⠡⡍⢹⠃⠠⢱⡋⢳⠌⣹⠁⢚⡖⡈⢀⠐⠀⠀⡇⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀',
        '⠀⠀⠀⠀⠀⠀⠀⠀⠀⢻⣯⣿⣿⣿⣿⣿⣿⣶⣴⣿⠀⠁⠈⠓⠋⠢⢧⠠⣸⡂⢹⣴⠋⠀⡸⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀',
        '⠀⠀⠀⠀⠀⠀⠀⠀⠀⠈⢿⣽⣿⣿⣿⣿⣿⣿⣿⣿⣄⠀⢁⠐⠀⢁⠀⠠⠀⠁⠼⠁⡀⣠⠃⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀',
        '⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠈⢿⣾⣻⣿⣿⣿⣿⣿⣿⣿⣷⣤⣀⡈⠀⠀⠂⠈⠀⢂⣠⡴⠁⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀',
        '⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠙⠿⣞⣯⣿⢿⣿⣿⣿⣿⣿⣿⣿⣿⣿⢾⣾⣻⡯⠋⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀',
        '⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠉⠛⠾⢿⣳⣿⡽⣯⡿⣯⡿⣷⣻⠿⠓⠁⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀',
        '⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠈⠈⠉⠉⠉⠉⠉⠁⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀',
    ];
    const _overrides = [];
    if (cfg.environment !== 'production')     _overrides.push('env:          ' + cfg.environment);
    if (cfg.service_version)                  _overrides.push('svc_version:  ' + cfg.service_version);
    if (!cfg.traces)                          _overrides.push('traces:       off');
    if (!cfg.metrics)                         _overrides.push('metrics:      off');
    if (!cfg.logs)                            _overrides.push('logs:         off');
    if (!cfg.cwv_metrics)                     _overrides.push('cwv_metrics:  off');
    if (cfg.cwv_mode !== 'metrics')           _overrides.push('cwv_mode:     ' + cfg.cwv_mode);
    if (!cfg.errors)                          _overrides.push('errors:       off');
    if (cfg.error_mode !== 'logs')            _overrides.push('error_mode:   ' + cfg.error_mode);
    if (cfg.error_source !== 'agent')         _overrides.push('error_source: ' + cfg.error_source);
    if (cfg.navigation_events)                _overrides.push('nav_events:   on');
    if (cfg.load_timing !== 'spans')          _overrides.push('load_timing:  ' + cfg.load_timing);
    if (!cfg.console_capture)                 _overrides.push('con_capture:  off');
    if (!cfg.network_requests)                _overrides.push('net_requests: off');
    if (cfg.user_interactions.enabled)        _overrides.push(`user_interact: ${cfg.user_interactions.trace}`);
    if (!cfg.dom_elements)                    _overrides.push('dom_elements: off');
    if (!cfg.auto_path_normalization)         _overrides.push('auto_norm:    off');
    if (cfg.normalize_path)                   _overrides.push('normalize_path:fn');
    if (cfg.trace_sample_rate !== 1.0)        _overrides.push('sample_rate:  ' + cfg.trace_sample_rate);
    if (!cfg.compress)                        _overrides.push('compress:     off');
    if (!cfg.retry.enabled)                   _overrides.push('retry:        off');
    else if (cfg.retry.max_retries !== 5)     _overrides.push('retry.retries:' + cfg.retry.max_retries);
    if (cfg.client_ip.enabled)               _overrides.push('client_ip:    on');
    if (cfg.agent_metrics.enabled)            _overrides.push('agent_metrics:on');
    if (cfg.spa_routes)                       _overrides.push('spa_routes:    on');
    if (cfg.traces && !cfg.export_check.enabled) _overrides.push('export_check: off');
    if (cfg.trace_max_age_ms !== 30 * 60 * 1000)
                                              _overrides.push('trace_max_age: ' + (cfg.trace_max_age_ms ? (cfg.trace_max_age_ms / 1000) + 's' : 'off'));
    if (cfg.scrub_url_params.join(',') !== _DEFAULT_SCRUB_PARAMS.join(','))
                                              _overrides.push('scrub_params: custom');

    const _info = [
        (_isDev ? 'Codename Bruno  v' : 'Observe BRUM  v') + BRUM_VERSION,
        '',
        'service:      ' + cfg.service_name,
        'endpoint:     ' + (baseUrl || '<same-origin>'),
        'auth:         ' + (_decodedToken ? 'Bearer (configured)' : 'none'),
        'trace_mode:   ' + cfg.trace_mode,
        'L Package     ' + (cfg.observe_target.logs    || '<none>'),
        'T Package     ' + (cfg.observe_target.traces  || '<none>'),
        'M Package     ' + (cfg.observe_target.metrics || '<none>'),
        // Destinations per signal (destinations option). Only counts, not values: the
        // banner must not print a token or an internal URL.
        ...(['logs', 'traces', 'metrics']
            .filter(s => cfg.destinations[s].length)
            .map(s => `${s[0].toUpperCase()} Dest        ${cfg.destinations[s].length} (replaces default)`)),
        '',
        'session.id    ' + _currentSessionId(),
        'page_view.id  ' + _pageViewId,
        ...(_overrides.length ? ['', '── overrides', ..._overrides] : []),
    ];
    const _infoStart = 3;
    const _artCols   = _isDev ? 32 : 40;
    const banner = ['', ..._art.map((line, i) => {
        const idx = i - _infoStart;
        const trimmed = line.replace(/⠀+$/, ''); // strip trailing braille blanks
        const padded  = trimmed.padEnd(_artCols);
        return idx >= 0 && idx < _info.length ? padded + '  ' + _info[idx] : padded;
    }), ''].join('\n');
    try {
        console.log('%c' + banner, 'color:#5e72e4;font-family:monospace;font-size:11px;line-height:1.2');
    } catch (_) {
        try { console.log(banner); } catch (__) {}
    }
}

// Taps console.{debug,log,info,warn,error} and routes each call by error_mode, the
// same destination switch the error capture uses: 'logs' emits an OTel log record,
// 'span' adds a span event, 'dual' does both. A re-entry guard prevents loops.
// It is installed after the banner, so the banner is not captured.
const _consoleToLogs = cfg.error_mode !== 'span';
const _consoleToSpan = cfg.error_mode !== 'logs';
if (cfg.console_capture && typeof console !== 'undefined' &&
    ((_consoleToLogs && cfg.logs) || (_consoleToSpan && cfg.traces))) {
    const _consoleLogger = (_consoleToLogs && cfg.logs) ? logs.getLogger('observe-brum-console') : null;

    const _severityFor = {
        debug: SeverityNumber.DEBUG,
        log:   SeverityNumber.INFO,
        info:  SeverityNumber.INFO,
        warn:  SeverityNumber.WARN,
        error: SeverityNumber.ERROR,
    };

    const _formatArg = (a) => {
        if (a === null || a === undefined) return String(a);
        if (typeof a === 'string') return a;
        if (a instanceof Error) return a.stack || `${a.name}: ${a.message}`;
        try { return JSON.stringify(a); } catch (_) { return String(a); }
    };

    let _inEmit = false;
    Object.keys(_severityFor).forEach((method) => {
        const original = console[method];
        if (typeof original !== 'function') return;
        console[method] = function (...args) {
            try { original.apply(console, args); } catch (_) { /* ignore */ }
            if (_inEmit) return;
            _inEmit = true;
            try {
                const body = args.map(_formatArg).join(' ');
                const pathname = (typeof window !== 'undefined' && window.location) ? window.location.pathname : '';
                if (_consoleLogger) {
                    _consoleLogger.emit({
                        context:        _logCtx(),
                        severityNumber: _severityFor[method],
                        severityText:   method.toUpperCase(),
                        body,
                        attributes: {
                            'console.method': method,
                            'page.pathname':  pathname,
                            // session.id and page_view.id injected by _identityLogRecordProcessor.
                        },
                    });
                }
                if (_consoleToSpan) {
                    // Attach to the active span, else the page_view span, the same
                    // context _logCtx() picks for the log record above.
                    const target = trace.getActiveSpan() || _pageViewSpan;
                    if (target) {
                        target.addEvent('console', {
                            [ATTR_LOG_RECORD_ORIGINAL]: body,
                            'console.method':           method,
                            'page.pathname':            pathname,
                        });
                    }
                }
            } catch (_) { /* ignore */ } finally {
                _inEmit = false;
            }
        };
    });
}
