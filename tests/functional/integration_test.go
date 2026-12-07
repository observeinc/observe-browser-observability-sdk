// Package functional runs the observe-brum dist bundle in a headless browser
// and checks the OTLP JSON it sends to a mock collector.
// Run it with docker-compose.yml in this folder.
// You can also run `go test ./...` locally if Go and Chrome are installed.
package functional

import (
	"context"
	"fmt"
	"log"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/chromedp/chromedp"

	"observe-brum/functional/browser"
	"observe-brum/functional/collector"
)

const defaultListenPort = "8089"

func TestFunctionalTelemetry(t *testing.T) {
	repoRoot := repoRootDir(t)
	distDir := filepath.Join(repoRoot, "dist")
	fixtureDir := filepath.Join(repoRoot, "tests", "functional", "fixtures")

	collector.MustExist(filepath.Join(distDir, "observe-brum.js"), "run `npm run build` before functional tests")

	store := collector.NewStore()
	srv := collector.NewServer(store, fixtureDir, distDir)
	srv.Debug = os.Getenv("DEBUG_DUMP") != ""

	listenAddr := envOr("LISTEN_ADDR", ":"+defaultListenPort)
	ln, err := net.Listen("tcp", listenAddr)
	if err != nil {
		t.Fatalf("listen %s: %v", listenAddr, err)
	}
	defer ln.Close()
	go func() { _ = http.Serve(ln, srv.Handler()) }()

	collectorURL := envOr("COLLECTOR_URL", "http://localhost:"+defaultListenPort)
	fixtureURL := collectorURL + "/fixture.html"

	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	defer cancel()

	allocCtx, allocCancel, err := newAllocator(ctx)
	if err != nil {
		t.Fatalf("browser allocator: %v", err)
	}
	defer allocCancel()

	browserCtx, browserCancel := chromedp.NewContext(allocCtx, chromedp.WithErrorf(logFilteringUnmarshalNoise))
	defer browserCancel()

	err = browser.RunFixture(browserCtx, fixtureURL, browser.NavigateOptions{
		Actions: []chromedp.Action{
			chromedp.Click("#click-target", chromedp.ByID),
			chromedp.Evaluate(`window.__test.logSomething()`, nil),
			chromedp.Evaluate(`window.__test.fetchSomething()`, nil),
			chromedp.Evaluate(`window.__test.throwError()`, nil),
			chromedp.Sleep(300 * time.Millisecond),
		},
	})
	if err != nil {
		t.Fatalf("run fixture page: %v", err)
	}

	traceCount, metricCount, logCount := store.Counts()
	t.Logf("received export batches: traces:%d metrics:%d logs:%d", traceCount, metricCount, logCount)

	t.Run("traces", func(t *testing.T) { assertTraces(t, store) })
	t.Run("metrics", func(t *testing.T) { assertMetrics(t, store) })
	t.Run("logs", func(t *testing.T) { assertLogs(t, store) })
	t.Run("cross_signal_correlation", func(t *testing.T) { assertCorrelation(t, store) })
	t.Run("agent_metrics_leaves_spans_alone", func(t *testing.T) { assertSpansUnchangedByAgentMetrics(t, store) })
}

func assertTraces(t *testing.T, store *collector.Store) {
	spans := store.Spans()
	if len(spans) == 0 {
		t.Fatal("expected at least one span, got none")
	}

	var root *collector.Span
	for i := range spans {
		if spans[i].Attrs["browser.span_type"] == "page_view" {
			root = &spans[i]
			break
		}
	}
	if root == nil {
		t.Fatal("expected a root span with browser.span_type \"page_view\", not found")
	}

	// W3C IDs: a trace ID has 32 hex characters and a span ID has 16.
	// OTel treats an all-zero ID as invalid.
	for _, sp := range spans {
		if len(sp.TraceID) != 32 {
			t.Errorf("span %q: traceId wrong length: %q (%d chars)", sp.Name, sp.TraceID, len(sp.TraceID))
		}
		if len(sp.SpanID) != 16 {
			t.Errorf("span %q: spanId wrong length: %q (%d chars)", sp.Name, sp.SpanID, len(sp.SpanID))
		}
		if isAllZero(sp.TraceID) {
			t.Errorf("span %q: traceId is all-zero", sp.Name)
		}
		if isAllZero(sp.SpanID) {
			t.Errorf("span %q: spanId is all-zero", sp.Name)
		}
		if sp.EndNanos < sp.StartNanos {
			t.Errorf("span %q: endTime (%d) before startTime (%d)", sp.Name, sp.EndNanos, sp.StartNanos)
		}
		// user_interactions defaults to trace: 'separate'. Spans in the interaction
		// trace point to the page_view trace with page_view.trace_id instead.
		if pv, ok := sp.Attrs["page_view.trace_id"]; ok {
			if pv != root.TraceID {
				t.Errorf("span %q: page_view.trace_id %v, want page_view trace %q", sp.Name, pv, root.TraceID)
			}
		} else if sp.TraceID != root.TraceID {
			t.Errorf("span %q: traceId %q does not match page_view trace %q: unified trace_mode must parent everything under one trace", sp.Name, sp.TraceID, root.TraceID)
		}
	}

	assertResourceAttrs(t, root.ResourceAttrs)

	// The fixture loads over real HTTP. page_view must get its status code from
	// Navigation Timing responseStatus, not from a fixed value.
	// Only a 5xx marks a SERVER span as an error, so a 200 load leaves the status UNSET (0).
	statusCode, ok := root.Attrs["http.response.status_code"].(int64)
	if !ok {
		t.Error("page_view: missing http.response.status_code attribute")
	} else if statusCode != 200 {
		t.Errorf("page_view: http.response.status_code = %d, want 200", statusCode)
	}
	if root.StatusCode != 0 {
		t.Errorf("page_view: span status code = %d, want 0 (UNSET) for a 200 response", root.StatusCode)
	}

	foundFetch := false
	for _, sp := range spans {
		if sp.Kind == 3 { // SpanKind.CLIENT
			foundFetch = true
		}
	}
	if !foundFetch {
		t.Error("expected at least one CLIENT-kind span from instrumented fetch(), found none")
	}

	assertUserInteraction(t, spans, root)
}

// assertUserInteraction checks the click on #click-target with the default trace: 'separate'.
// page_view holds a user_interaction.trace_id that the SDK creates in advance.
// Each click span is a root span in that trace, and the fetch in the handler is its child.
// The stock plugin makes one span per click listener, so there can be more than one click span.
func assertUserInteraction(t *testing.T, spans []collector.Span, root *collector.Span) {
	t.Helper()
	uiTrace, _ := root.Attrs["user_interaction.trace_id"].(string)
	if len(uiTrace) != 32 || uiTrace == root.TraceID {
		t.Fatalf("page_view: user_interaction.trace_id = %q, want a 32-hex trace ID that is not the page_view trace", uiTrace)
	}

	clicks := map[string]bool{}
	for _, sp := range spans {
		if sp.Attrs["browser.span_type"] != "user_interaction" || sp.Name != "click" {
			continue
		}
		clicks[sp.SpanID] = true
		if sp.TraceID != uiTrace {
			t.Errorf("click: traceId = %q, want page_view user_interaction.trace_id %q", sp.TraceID, uiTrace)
		}
		if sp.ParentSpanID != "" {
			t.Errorf("click: parentSpanId = %q, want none (root span of the interaction trace)", sp.ParentSpanID)
		}
		if sp.Attrs["page_view.span_id"] != root.SpanID {
			t.Errorf("click: page_view.span_id = %v, want %q", sp.Attrs["page_view.span_id"], root.SpanID)
		}
		if sp.Attrs["target_element"] != "BUTTON" {
			t.Errorf("click: target_element = %v, want BUTTON", sp.Attrs["target_element"])
		}
	}
	if len(clicks) == 0 {
		t.Fatal("expected a click span with browser.span_type \"user_interaction\", not found")
	}

	foundChild := false
	for _, sp := range spans {
		if u, _ := sp.Attrs["url.full"].(string); sp.Kind == 3 && strings.Contains(u, "from=click") {
			foundChild = true
			if !clicks[sp.ParentSpanID] {
				t.Errorf("click fetch: parentSpanId = %q, want a click span", sp.ParentSpanID)
			}
			if sp.TraceID != uiTrace {
				t.Errorf("click fetch: traceId = %q, want interaction trace %q", sp.TraceID, uiTrace)
			}
		}
	}
	if !foundChild {
		t.Error("expected a CLIENT span for the fetch in the click handler, found none")
	}

	// page_visit measures time on page. There is one per page view.
	visits := 0
	for _, sp := range spans {
		if sp.Attrs["browser.span_type"] != "page_visit" {
			continue
		}
		visits++
		if sp.TraceID != uiTrace || sp.ParentSpanID != "" {
			t.Errorf("page_visit: trace %q parent %q, want root span in interaction trace %q", sp.TraceID, sp.ParentSpanID, uiTrace)
		}
		if sp.Name != "visit "+fmt.Sprint(root.Attrs["http.route"]) {
			t.Errorf("page_visit: name = %q, want \"visit %v\"", sp.Name, root.Attrs["http.route"])
		}
		if d, ok := sp.Attrs["page_view.visible_duration"].(float64); !ok || d < 0 {
			t.Errorf("page_visit: page_view.visible_duration = %v, want a number of seconds >= 0", sp.Attrs["page_view.visible_duration"])
		}
		if sp.EndNanos < root.EndNanos {
			t.Errorf("page_visit: ends before page_view, want it to last until the page view ends")
		}
	}
	if visits != 1 {
		t.Errorf("page_visit spans = %d, want 1", visits)
	}
}

func assertMetrics(t *testing.T, store *collector.Store) {
	points := store.MetricPoints()
	if len(points) == 0 {
		t.Fatal("expected at least one metric data point, got none")
	}

	knownWebVitals := map[string]string{
		"web.vitals.lcp":  "ms",
		"web.vitals.inp":  "ms",
		"web.vitals.cls":  "1",
		"web.vitals.fcp":  "ms",
		"web.vitals.ttfb": "ms",
	}

	seenAny := false
	for _, p := range points {
		unit, known := knownWebVitals[p.MetricName]
		if !known {
			continue
		}
		seenAny = true
		if p.Unit != unit {
			t.Errorf("metric %q: unit = %q, want %q", p.MetricName, p.Unit, unit)
		}
		if p.InstrumentType != "histogram" {
			t.Errorf("metric %q: instrument type = %q, want histogram", p.MetricName, p.InstrumentType)
		}
		if p.Count <= 0 {
			t.Errorf("metric %q: count = %d, want > 0", p.MetricName, p.Count)
		}
		// The fixture sets no service_namespace. Only RED metrics fall back to "".
		if _, ok := p.ResourceAttrs["service.namespace"]; ok {
			t.Errorf("metric %q: resource service.namespace is present, want absent when unconfigured", p.MetricName)
		}
		// src/brum.js sets these dimensions on each CWV data point.
		for _, dim := range []string{"page", "rating", "navigation_type"} {
			if _, ok := p.Attrs[dim]; !ok {
				t.Errorf("metric %q: missing dimension %q", p.MetricName, dim)
			}
		}
	}
	// TTFB and FCP fire early and reliably in headless Chrome.
	// LCP, CLS and INP finalise when the page hides, so their timing is not reliable.
	// The check requires only one valid web.vitals.* data point, not every name.
	if !seenAny {
		t.Error("expected at least one web.vitals.* metric, found none")
	}

	assertAgentRedMetrics(t, points)
}

// assertAgentRedMetrics checks the agent-side RED metrics that agent_metrics enables.
// They copy the output of the Observe `spanmetrics` connector.
// Service Explorer reads them when APM.flagREDMetricsGeneratedByAgent is true.
func assertAgentRedMetrics(t *testing.T, points []collector.MetricPoint) {
	wantTypes := map[string]string{
		"traces.span.metrics.calls":            "sum",
		"traces.span.metrics.duration":         "exponentialHistogram",
		"traces.span.metrics.calls.summary":    "sum",
		"traces.span.metrics.duration.summary": "exponentialHistogram",
	}

	seen := map[string]bool{}
	kinds := map[string]bool{}

	for _, p := range points {
		wantType, known := wantTypes[p.MetricName]
		if !known {
			continue
		}
		seen[p.MetricName] = true

		if p.InstrumentType != wantType {
			t.Errorf("metric %q: instrument type = %q, want %q", p.MetricName, p.InstrumentType, wantType)
		}
		if strings.HasPrefix(p.MetricName, "traces.span.metrics.duration") && p.Unit != "ms" {
			t.Errorf("metric %q: unit = %q, want ms", p.MetricName, p.Unit)
		}

		// The connector adds span.name and span.kind. resource_metrics_key_attributes
		// puts service.name on the resource, so it must not be on the data point.
		for _, dim := range []string{"span.name", "span.kind"} {
			if _, ok := p.Attrs[dim]; !ok {
				t.Errorf("metric %q: missing dimension %q", p.MetricName, dim)
			}
		}
		if _, ok := p.Attrs["service.name"]; ok {
			t.Errorf("metric %q: service.name must stay on the resource, not the data point", p.MetricName)
		}
		if p.ResourceAttrs["service.name"] != "functional-test-app" {
			t.Errorf("metric %q: resource service.name = %v, want functional-test-app", p.MetricName, p.ResourceAttrs["service.name"])
		}
		// The fixture sets no service_namespace. RED metrics must still have the key, with an empty string.
		if v, ok := p.ResourceAttrs["service.namespace"]; !ok || v != "" {
			t.Errorf("metric %q: resource service.namespace = %v (present=%v), want \"\" (present=true)", p.MetricName, v, ok)
		}

		// status.code is the name before the transform. Observe expects otel.status_code.
		if _, ok := p.Attrs["status.code"]; ok {
			t.Errorf("metric %q: unexpected status.code dimension, want otel.status_code", p.MetricName)
		}

		// The summary streams drop two high-cardinality dimensions.
		if strings.HasSuffix(p.MetricName, ".summary") {
			for _, dim := range []string{"otel.status_description", "server.address"} {
				if _, ok := p.Attrs[dim]; ok {
					t.Errorf("summary metric %q: unexpected dimension %q", p.MetricName, dim)
				}
			}
		}

		if kind, ok := p.Attrs["span.kind"].(string); ok {
			kinds[kind] = true
			// INTERNAL spans (documentLoad, resourceFetch, user_interaction) are not
			// requests. If they are counted, the request rate is wrong.
			if kind == "SPAN_KIND_INTERNAL" {
				t.Errorf("metric %q: INTERNAL spans must not be metered", p.MetricName)
			}
		}
	}

	for name := range wantTypes {
		if !seen[name] {
			t.Errorf("expected agent RED metric %q, found none", name)
		}
	}

	// page_view is the SERVER root span. The fixture fetch() makes the CLIENT span.
	if !kinds["SPAN_KIND_SERVER"] {
		t.Error("expected a SPAN_KIND_SERVER RED metric data point (page_view), found none")
	}
	if !kinds["SPAN_KIND_CLIENT"] {
		t.Error("expected a SPAN_KIND_CLIENT RED metric data point (fetch), found none")
	}

	// The full stream must have server.address. The service map uses it to draw the edge.
	foundPeer := false
	for _, p := range points {
		if p.MetricName != "traces.span.metrics.calls" {
			continue
		}
		if kind, _ := p.Attrs["span.kind"].(string); kind != "SPAN_KIND_CLIENT" {
			continue
		}
		if _, ok := p.Attrs["server.address"]; ok {
			foundPeer = true
		}
	}
	if !foundPeer {
		t.Error("expected server.address on a CLIENT RED metric data point, found none")
	}
}

// assertSpansUnchangedByAgentMetrics checks that the span-metrics processor does not
// write its derived dimensions back onto spans.
func assertSpansUnchangedByAgentMetrics(t *testing.T, store *collector.Store) {
	derived := []string{"span.name", "span.kind", "otel.status_code", "otel.status_description", "observe.status_code"}
	spans := store.Spans()
	if len(spans) == 0 {
		t.Fatal("expected at least one span, got none")
	}
	for _, s := range spans {
		for _, key := range derived {
			if _, ok := s.Attrs[key]; ok {
				t.Errorf("span %q: agent_metrics must not mutate spans, found derived attribute %q", s.Name, key)
			}
		}
	}
}

func assertLogs(t *testing.T, store *collector.Store) {
	records := store.LogRecords()
	if len(records) == 0 {
		t.Fatal("expected at least one log record, got none")
	}

	foundConsole, foundError := false, false
	for _, r := range records {
		if strings.Contains(r.Body, "functional-test console log") {
			foundConsole = true
			if r.SeverityText != "LOG" && r.SeverityText != "INFO" {
				t.Errorf("console log record: severityText = %q, want LOG/INFO", r.SeverityText)
			}
		}
		if strings.Contains(r.Body, "functional-test thrown error") {
			foundError = true
		}
		if len(r.TraceID) != 32 || isAllZero(r.TraceID) {
			t.Errorf("log record %q: invalid traceId %q: must correlate to active page_view span", r.Body, r.TraceID)
		}
	}
	if !foundConsole {
		t.Error("expected console.log capture to produce a log record, found none")
	}
	if !foundError {
		t.Error("expected thrown error to produce a log record (error_mode=logs default), found none")
	}

	assertResourceAttrs(t, records[0].ResourceAttrs)
}

// assertCorrelation checks that at least one log has the trace ID of a span in the traces export.
func assertCorrelation(t *testing.T, store *collector.Store) {
	spanTraceIDs := map[string]bool{}
	for _, sp := range store.Spans() {
		spanTraceIDs[sp.TraceID] = true
	}
	if len(spanTraceIDs) == 0 {
		t.Skip("no spans captured, skipping correlation check")
	}

	correlated := 0
	for _, r := range store.LogRecords() {
		if spanTraceIDs[r.TraceID] {
			correlated++
		}
	}
	if correlated == 0 {
		t.Error("expected at least one log record whose traceId matches a captured span's traceId")
	}
}

func assertResourceAttrs(t *testing.T, attrs map[string]interface{}) {
	t.Helper()
	want := map[string]interface{}{
		"service.name":                  "functional-test-app",
		"deployment.environment.name":   "test",
		"service.version":               "0.0.0-functional",
	}
	for k, v := range want {
		if got := attrs[k]; got != v {
			t.Errorf("resource attr %q = %v, want %v", k, got, v)
		}
	}
	for _, k := range []string{"telemetry.distro.name", "telemetry.distro.version", "telemetry.sdk.name"} {
		if _, ok := attrs[k]; !ok {
			t.Errorf("resource attr %q missing", k)
		}
	}
	// The fixture sets no service_namespace, so the key must be absent.
	if _, ok := attrs["service.namespace"]; ok {
		t.Errorf("resource attr \"service.namespace\" is present, want absent when unconfigured")
	}
}

func isAllZero(hex string) bool {
	for _, c := range hex {
		if c != '0' {
			return false
		}
	}
	return len(hex) > 0
}

func newAllocator(ctx context.Context) (context.Context, context.CancelFunc, error) {
	if chromeURL := os.Getenv("CHROME_URL"); chromeURL != "" {
		return browser.RemoteAllocator(ctx, chromeURL)
	}
	// Without CHROME_URL, use a local Chrome or Chromium on PATH. This lets you run `go test` on a dev machine.
	allocCtx, cancel := chromedp.NewExecAllocator(ctx, chromedp.DefaultExecAllocatorOptions[:]...)
	return allocCtx, cancel, nil
}

// logFilteringUnmarshalNoise drops the cdproto "could not unmarshal event" warnings.
// cdproto does not fully model some CDP Network.* events, for example the cookiePartitionKey shape.
// The warnings are harmless and do not affect the OTLP checks. Other errors are logged.
func logFilteringUnmarshalNoise(format string, args ...interface{}) {
	if strings.Contains(format, "could not unmarshal event") {
		return
	}
	log.Printf(format, args...)
}

func envOr(key, def string) string {
	if v := os.Getenv(key); v != "" {
		return v
	}
	return def
}

// repoRootDir walks up from tests/functional to the first folder that has a package.json.
func repoRootDir(t *testing.T) string {
	t.Helper()
	dir, err := os.Getwd()
	if err != nil {
		t.Fatalf("getwd: %v", err)
	}
	for i := 0; i < 6; i++ {
		if _, err := os.Stat(filepath.Join(dir, "package.json")); err == nil {
			return dir
		}
		dir = filepath.Dir(dir)
	}
	t.Fatal("could not locate observe-brum package root (package.json not found)")
	return ""
}
