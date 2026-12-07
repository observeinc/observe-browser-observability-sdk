// Package browser connects chromedp to a remote headless Chrome in another container.
// Chrome reports a websocket URL with its own host name, usually "localhost".
// That host does not resolve from another container, so RemoteAllocator replaces it.
package browser

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"time"

	"github.com/chromedp/chromedp"
)

// RemoteAllocator returns a chromedp allocator for the Chrome DevTools instance at chromeURL.
//
// headless-shell rejects a Host header that is not "localhost" or an IP, to block DNS rebinding.
// So a Compose service name such as "chrome" is first resolved to its IP.
func RemoteAllocator(ctx context.Context, chromeURL string) (context.Context, context.CancelFunc, error) {
	chromeURL, err := resolveToIP(chromeURL)
	if err != nil {
		return nil, nil, err
	}
	wsURL, err := discoverWebSocketURL(chromeURL)
	if err != nil {
		return nil, nil, err
	}
	allocCtx, allocCancel := chromedp.NewRemoteAllocator(ctx, wsURL)
	return allocCtx, allocCancel, nil
}

// resolveToIP replaces the host in rawURL with its IP address.
// It retries because Compose DNS is not always ready at start-up.
func resolveToIP(rawURL string) (string, error) {
	u, err := url.Parse(rawURL)
	if err != nil {
		return "", err
	}
	host := u.Hostname()
	if host == "localhost" || net.ParseIP(host) != nil {
		return rawURL, nil
	}

	var lastErr error
	for i := 0; i < 40; i++ {
		ips, err := net.LookupHost(host)
		if err == nil && len(ips) > 0 {
			u.Host = net.JoinHostPort(ips[0], u.Port())
			return u.String(), nil
		}
		lastErr = err
		time.Sleep(500 * time.Millisecond)
	}
	return "", fmt.Errorf("resolve %q to IP: %w", host, lastErr)
}

// discoverWebSocketURL retries because the Chrome container can start after the test container.
func discoverWebSocketURL(chromeURL string) (string, error) {
	var lastErr error
	for i := 0; i < 40; i++ {
		resp, err := http.Get(chromeURL + "/json/version")
		if err != nil {
			lastErr = err
			time.Sleep(500 * time.Millisecond)
			continue
		}
		body, _ := io.ReadAll(resp.Body)
		resp.Body.Close()

		var v struct {
			WebSocketDebuggerURL string `json:"webSocketDebuggerUrl"`
		}
		if err := json.Unmarshal(body, &v); err != nil {
			lastErr = fmt.Errorf("decode /json/version response %q: %w", string(body), err)
			time.Sleep(500 * time.Millisecond)
			continue
		}
		if v.WebSocketDebuggerURL == "" {
			lastErr = fmt.Errorf("/json/version response missing webSocketDebuggerUrl: %s", string(body))
			time.Sleep(500 * time.Millisecond)
			continue
		}
		return rewriteHost(v.WebSocketDebuggerURL, chromeURL)
	}
	return "", fmt.Errorf("chrome devtools not reachable at %s after retries: %w", chromeURL, lastErr)
}

// rewriteHost puts the host:port of chromeURL into wsURL.
// headless-shell always reports "localhost" in the websocket URL.
func rewriteHost(wsURL, chromeURL string) (string, error) {
	ws, err := url.Parse(wsURL)
	if err != nil {
		return "", err
	}
	base, err := url.Parse(chromeURL)
	if err != nil {
		return "", err
	}
	ws.Host = base.Host
	return ws.String(), nil
}

// NavigateOptions configures how the fixture page is loaded and torn down.
type NavigateOptions struct {
	// Actions run after the page loads and before pagehide.
	Actions []chromedp.Action
	// SettleAfterActions is the wait before pagehide.
	// It gives async work, such as fetch spans and CWV callbacks, time to finish.
	SettleAfterActions time.Duration
	// SettleAfterPagehide is the wait after the page closes.
	// It gives the exporter `fetch(..., {keepalive})` calls time to reach the collector.
	SettleAfterPagehide time.Duration
}

// RunFixture loads fixtureURL, runs opts.Actions, then goes to about:blank.
// The real pagehide makes src/brum.js flush traces, logs and Core Web Vitals at once.
// This avoids a wait for the 30-second metrics export interval.
func RunFixture(ctx context.Context, fixtureURL string, opts NavigateOptions) error {
	settleActions := opts.SettleAfterActions
	if settleActions == 0 {
		settleActions = 500 * time.Millisecond
	}
	settlePagehide := opts.SettleAfterPagehide
	if settlePagehide == 0 {
		settlePagehide = 1500 * time.Millisecond
	}

	actions := []chromedp.Action{
		chromedp.Navigate(fixtureURL),
		chromedp.WaitReady("body"),
	}
	actions = append(actions, opts.Actions...)
	actions = append(actions,
		chromedp.Sleep(settleActions),
		chromedp.Navigate("about:blank"), // fires real pagehide and visibilitychange events
		chromedp.Sleep(settlePagehide),
	)

	return chromedp.Run(ctx, actions...)
}
