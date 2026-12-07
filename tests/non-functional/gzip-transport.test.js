/**
 * @jest-environment node
 */

/**
 * Tests for `_wrapExportTransport` in src/brum.js. The wrapper sits on the OTel browser
 * FetchTransport and adds gzip, the export check result and retryInMillis on the error.
 *
 * brum.js is one self-executing bundle, so this file takes the source text of the function
 * out of src/brum.js and runs it against the real browser build of OTLPTraceExporter.
 * The tests use the Node environment, because jsdom has no CompressionStream or Response.
 */

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const BRUM_SRC = fs.readFileSync(path.join(__dirname, '../../src/brum.js'), 'utf8');
// The package exports map selects the Node build, so the browser build loads by path.
const { OTLPTraceExporter } = require(path.join(
  __dirname, '../../node_modules/@opentelemetry/exporter-trace-otlp-http/dist/platform/browser/OTLPTraceExporter.cjs',
));

// This counts braces from the opening brace of the function to find its end.
// It works for this one known function. It is not a general JS parser.
function extractFunctionSource(src, name) {
  const marker = `function ${name}(`;
  const start = src.indexOf(marker);
  if (start === -1) throw new Error(`${name} not found in brum.js. Check for a rename or removal.`);
  const braceStart = src.indexOf('{', start);
  let depth = 0;
  let end = braceStart;
  for (; end < src.length; end++) {
    if (src[end] === '{') depth++;
    else if (src[end] === '}') {
      depth--;
      if (depth === 0) { end++; break; }
    }
  }
  return src.slice(start, end);
}

// The function uses three names from the outer scope. The factory supplies them.
function loadWrap({ compress = true, unloading = false, note = () => {} } = {}) {
  const source = extractFunctionSource(BRUM_SRC, '_wrapExportTransport');
  // eslint-disable-next-line no-new-func
  const factory = new Function('cfg', '_isUnloading', '_noteExportOutcome', `${source}\nreturn _wrapExportTransport;`);
  return factory({ compress }, unloading, note);
}

const response = (status, headers = {}) => ({
  status,
  headers: { get: (h) => headers[h] ?? null },
  body: null,
});

// Exports one empty batch through a wrapped exporter and returns the export result.
async function exportOnce(opts, exporterConfig = {}) {
  const exp = new OTLPTraceExporter({ url: 'http://localhost:4318/v1/traces', headers: { Authorization: 'Bearer t' }, ...exporterConfig });
  loadWrap(opts)(exp);
  return new Promise((resolve) => exp.export([], resolve));
}

let originalFetch;
beforeEach(() => { originalFetch = global.fetch; });
afterEach(() => { global.fetch = originalFetch; });

describe('_wrapExportTransport', () => {
  test('finds the OTel FetchTransport behind the retry layer', () => {
    const exp = new OTLPTraceExporter({ url: 'http://localhost:4318/v1/traces' });
    const core = exp._delegate._transport._transport;
    expect(typeof core.send).toBe('function');
    expect(typeof core._parameters.headers).toBe('function');
    loadWrap()(exp);
    // The retry layer is gone: RetryingExporter is the one retry layer.
    expect(exp._delegate._transport._transport).toBeUndefined();
  });

  test('gzips the body and adds Content-Encoding, keeping the other headers', async () => {
    global.fetch = jest.fn(() => Promise.resolve(response(200)));
    const result = await exportOnce();
    expect(result.code).toBe(0); // ExportResultCode.SUCCESS
    const [url, init] = global.fetch.mock.calls[0];
    expect(url).toBe('http://localhost:4318/v1/traces');
    expect(init.headers['Content-Encoding']).toBe('gzip');
    expect(init.headers['Content-Type']).toBe('application/json');
    expect(init.headers.Authorization).toBe('Bearer t');
    // Set by the OTel FetchTransport, which manages the keepalive allowance.
    expect(init.keepalive).toBe(true);
    const json = JSON.parse(zlib.gunzipSync(Buffer.from(init.body)).toString('utf8'));
    expect(json).toHaveProperty('resourceSpans');
  });

  test('with compress false, or during unload, sends the body as it is', async () => {
    for (const opts of [{ compress: false }, { unloading: true }]) {
      global.fetch = jest.fn(() => Promise.resolve(response(200)));
      await exportOnce(opts);
      const init = global.fetch.mock.calls[0][1];
      expect(init.headers['Content-Encoding']).toBeUndefined();
      expect(JSON.parse(new TextDecoder().decode(init.body))).toHaveProperty('resourceSpans');
    }
  });

  test('puts the Retry-After value on the error as retryInMillis', async () => {
    global.fetch = jest.fn(() => Promise.resolve(response(503, { 'Retry-After': '2' })));
    const result = await exportOnce();
    expect(result.code).toBe(1); // ExportResultCode.FAILED
    expect(result.error.retryInMillis).toBe(2000);
  });

  test('reports a network error as a network error, with the elapsed time', async () => {
    const note = jest.fn();
    global.fetch = jest.fn(() => Promise.reject(new TypeError('Failed to fetch')));
    await exportOnce({ note });
    expect(note).toHaveBeenCalledWith(true, expect.any(Number));
    expect(note.mock.calls[0][1]).toBeLessThan(100);
  });

  test('does not report a network error during unload, when the browser cancels requests', async () => {
    const note = jest.fn();
    global.fetch = jest.fn(() => Promise.reject(new TypeError('Failed to fetch')));
    await exportOnce({ note, unloading: true });
    expect(note).not.toHaveBeenCalled();
  });

  test('reports an HTTP error status as no network error', async () => {
    const note = jest.fn();
    global.fetch = jest.fn(() => Promise.resolve(response(400)));
    await exportOnce({ note });
    expect(note).toHaveBeenCalledWith(false, expect.any(Number));
  });

  test('reports a timeout as no network error', async () => {
    const note = jest.fn();
    global.fetch = jest.fn((url, init) => new Promise((_, reject) => {
      init.signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
    }));
    await exportOnce({ note }, { timeoutMillis: 20 });
    expect(note).toHaveBeenCalledWith(false, expect.any(Number));
  });
});
