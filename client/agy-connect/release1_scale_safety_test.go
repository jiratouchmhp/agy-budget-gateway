package main

import (
	"bytes"
	"context"
	"encoding/json"
	"encoding/xml"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func TestReleaseVersionIs130(t *testing.T) {
	if Version != "2.0.0" {
		t.Fatalf("Version = %q, want 2.0.0", Version)
	}
}

func TestRelease1UsageNoPostCallFetchAndDetailsThrottling(t *testing.T) {
	priv, err := GenerateP256KeyPair()
	if err != nil {
		t.Fatalf("GenerateP256KeyPair: %v", err)
	}
	pkcs8, _ := EncodePrivateKeyPKCS8Base64(priv)
	pubJWK, _ := PublicJWKFromKey(&priv.PublicKey)
	deviceJKT, _ := ComputeJWKThumbprint(pubJWK)
	clock := &testClock{now: time.Unix(1760000000, 0).UTC()}

	var mu sync.Mutex
	var seenQueries []string
	var totalUsageCalls atomic.Int32
	var detailUsageCalls atomic.Int32

	brokerSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/agy-broker/token":
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(TokenRefreshResponse{
				DeviceID:     "dev-r1-usage",
				AccessToken:  makeFakeBrokerJWT(clock.Now().Add(30*time.Minute), 1),
				RefreshToken: "rt-r1-1",
				ExpiresIn:    1800,
				GatewayURL:   "https://gateway.example.com",
			})
		case "/agy-broker/me/usage":
			tok := strings.TrimPrefix(r.Header.Get("Authorization"), "Bearer ")
			expectedHTU := "http://" + r.Host + "/agy-broker/me/usage"
			if _, vErr := VerifyDPoPProof(r.Header.Get("DPoP"), http.MethodGet, expectedHTU, deviceJKT, tok, clock.Now()); vErr != nil {
				http.Error(w, "invalid dpop: "+vErr.Error(), http.StatusUnauthorized)
				return
			}
			totalUsageCalls.Add(1)
			details := r.URL.Query().Get("details")
			mu.Lock()
			seenQueries = append(seenQueries, r.URL.RawQuery)
			mu.Unlock()

			resp := sampleBrokerPersonalUsage()
			resp.SyncedAt = clock.Now().Format(time.RFC3339)
			if details == "1" {
				detailUsageCalls.Add(1)
				loaded := true
				resp.DetailsLoaded = &loaded
			} else {
				loaded := false
				resp.DetailsLoaded = &loaded
				resp.DailyBurn14d = nil
				resp.TopModels = nil
				resp.TopTools = nil
				resp.RecentRequests = nil
			}
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(resp)
		default:
			http.NotFound(w, r)
		}
	}))
	defer brokerSrv.Close()

	const localSecret = "r1-usage-local-secret"
	creds := &StoredCredentials{
		DevicePrivateKeyPKCS8: pkcs8,
		DeviceID:              "dev-r1-usage",
		RefreshToken:          "rt-r1-0",
		BrokerURL:             brokerSrv.URL + "/agy-broker",
		GatewayURL:            "https://gateway.example.com",
		UserEmail:             "dev@example.com",
		LocalSecret:           localSecret,
		Port:                  8787,
	}
	store := NewMemorySecretStore(creds)
	tm, err := NewTokenManager(store, creds, brokerSrv.Client())
	if err != nil {
		t.Fatalf("NewTokenManager: %v", err)
	}
	tm.nowFn = clock.Now

	proxy := NewLoopbackProxy(tm, brokerSrv.Client())
	tracker := proxy.Usage()
	tracker.nowFn = clock.Now
	tracker.debounceDuration = 5 * time.Millisecond
	tracker.idlePollInterval = time.Hour

	if tracker.minPollInterval != 5*time.Minute {
		t.Fatalf("minPollInterval = %v, want 5m", tracker.minPollInterval)
	}
	if tracker.detailPollInterval != 60*time.Second {
		t.Fatalf("detailPollInterval = %v, want 60s", tracker.detailPollInterval)
	}

	pollCtx, cancelPoll := context.WithCancel(context.Background())
	tracker.Start(pollCtx)
	t.Cleanup(func() {
		cancelPoll()
		proxy.Close()
	})

	waitForCount := func(want int32) {
		t.Helper()
		deadline := time.Now().Add(2 * time.Second)
		for time.Now().Before(deadline) {
			tracker.mu.Lock()
			idle := tracker.inFlightSync == nil
			tracker.mu.Unlock()
			if totalUsageCalls.Load() >= want && idle {
				return
			}
			time.Sleep(5 * time.Millisecond)
		}
		t.Fatalf("timed out waiting for totalUsageCalls=%d (got %d)", want, totalUsageCalls.Load())
	}

	// 1. Startup sync fires once without ?details=1.
	waitForCount(1)
	if detailUsageCalls.Load() != 0 {
		t.Fatalf("startup sync must not send ?details=1, got detailUsageCalls=%d", detailUsageCalls.Load())
	}

	// 2. Completed model calls update X-AGY-User-* headers locally and trigger ZERO /me/usage fetches.
	for i := 0; i < 3; i++ {
		obs := tracker.BeginCall("v1beta/models/gemini-4-neon:generateContent", clock.Now(), http.StatusOK, http.Header{
			"X-Agy-User-Spend-Usd":       []string{fmt.Sprintf("%.2f", 10.0+float64(i))},
			"X-Agy-User-Limit-Usd":       []string{"100.00"},
			"X-Agy-User-Pct":             []string{fmt.Sprintf("%.1f", 10.0+float64(i))},
			"X-Agy-User-Daily-Spend-Usd": []string{fmt.Sprintf("%.2f", 2.0+float64(i))},
			"X-Agy-Budget-Action":        []string{"allowed"},
		})
		obs.Finish()
	}
	time.Sleep(40 * time.Millisecond)
	if got := totalUsageCalls.Load(); got != 1 {
		t.Fatalf("expected no post-call /me/usage fetch (got %d total calls)", got)
	}
	snap := tracker.Snapshot()
	if snap.LocalSession.LastHeaderSpendUsd == nil || *snap.LocalSession.LastHeaderSpendUsd != 12.0 {
		t.Fatalf("expected LastHeaderSpendUsd=12.0 from response headers, got %v", snap.LocalSession.LastHeaderSpendUsd)
	}
	if snap.LocalSession.LastHeaderDailySpendUsd == nil || *snap.LocalSession.LastHeaderDailySpendUsd != 4.0 {
		t.Fatalf("expected LastHeaderDailySpendUsd=4.0 from response headers, got %v", snap.LocalSession.LastHeaderDailySpendUsd)
	}

	// 3. Explicit post-mutation TriggerDebouncedRefresh (e.g. top-up) still works without ?details=1.
	tracker.TriggerDebouncedRefresh()
	waitForCount(2)
	if detailUsageCalls.Load() != 0 {
		t.Fatalf("post-mutation summary refresh must not send ?details=1")
	}

	// 4. Non-forced background summary refresh is throttled to once every 5 minutes.
	clock.Advance(4*time.Minute + 59*time.Second)
	if err := tracker.refresh(context.Background(), false, false); err != nil {
		t.Fatalf("throttled summary refresh error: %v", err)
	}
	if got := totalUsageCalls.Load(); got != 2 {
		t.Fatalf("expected summary refresh skipped before 5m (got %d)", got)
	}
	clock.Advance(1 * time.Second)
	if err := tracker.refresh(context.Background(), false, false); err != nil {
		t.Fatalf("summary refresh at 5m error: %v", err)
	}
	if got := totalUsageCalls.Load(); got != 3 || detailUsageCalls.Load() != 0 {
		t.Fatalf("expected summary refresh at 5m without details (total=%d details=%d)", got, detailUsageCalls.Load())
	}

	// 5. Explicit details fetch through /_agy_connect/usage?details=1 sends ?details=1 and is throttled to 60s.
	proxySrv := httptest.NewServer(proxy)
	defer proxySrv.Close()

	firstDetail, err := FetchUsageSnapshot(context.Background(), FetchUsageOptions{
		LocalBaseURL: proxySrv.URL,
		Details:      true,
		Store:        store,
		HTTPClient:   proxySrv.Client(),
	})
	if err != nil {
		t.Fatalf("first detailed FetchUsageSnapshot: %v", err)
	}
	if firstDetail.Cloud == nil || len(firstDetail.Cloud.TopModels) == 0 {
		t.Fatalf("expected populated TopModels on detailed fetch, got %+v", firstDetail.Cloud)
	}
	if detailUsageCalls.Load() != 1 || totalUsageCalls.Load() != 4 {
		t.Fatalf("expected 1 detail call (total 4), got detail=%d total=%d", detailUsageCalls.Load(), totalUsageCalls.Load())
	}

	clock.Advance(30 * time.Second)
	if _, err := FetchUsageSnapshot(context.Background(), FetchUsageOptions{
		LocalBaseURL: proxySrv.URL,
		Details:      true,
		Store:        store,
		HTTPClient:   proxySrv.Client(),
	}); err != nil {
		t.Fatalf("cached detailed FetchUsageSnapshot: %v", err)
	}
	if detailUsageCalls.Load() != 1 {
		t.Fatalf("expected detailed fetch throttled within 60s, got detail=%d", detailUsageCalls.Load())
	}

	clock.Advance(30 * time.Second)
	if _, err := FetchUsageSnapshot(context.Background(), FetchUsageOptions{
		LocalBaseURL: proxySrv.URL,
		Details:      true,
		Store:        store,
		HTTPClient:   proxySrv.Client(),
	}); err != nil {
		t.Fatalf("refreshed detailed FetchUsageSnapshot: %v", err)
	}
	if detailUsageCalls.Load() != 2 || totalUsageCalls.Load() != 5 {
		t.Fatalf("expected 2 detail calls after 60s (total 5), got detail=%d total=%d", detailUsageCalls.Load(), totalUsageCalls.Load())
	}

	// 6. A subsequent summary-only refresh (detailsLoaded: false) preserves previously cached detail arrays.
	clock.Advance(5 * time.Minute)
	if err := tracker.refresh(context.Background(), false, false); err != nil {
		t.Fatalf("summary refresh after details error: %v", err)
	}
	afterSummary := tracker.Snapshot()
	if afterSummary.Cloud == nil || len(afterSummary.Cloud.TopModels) == 0 {
		t.Fatalf("expected cached TopModels preserved when summary returns detailsLoaded=false")
	}

	mu.Lock()
	gotQueries := append([]string(nil), seenQueries...)
	mu.Unlock()
	wantQueries := []string{"", "", "", "details=1", "details=1", ""}
	if !reflect.DeepEqual(gotQueries, wantQueries) {
		t.Fatalf("unexpected /me/usage queries: got %v, want %v", gotQueries, wantQueries)
	}
}

func TestRelease1DevicePoll429RetryAfterAndCancellation(t *testing.T) {
	now := time.Unix(1760000000, 0).UTC()
	cases := []struct {
		raw  string
		want time.Duration
	}{
		{"", 5 * time.Second},
		{"   ", 5 * time.Second},
		{"not-a-number", 5 * time.Second},
		{"-3", 5 * time.Second},
		{"0", 2 * time.Second},
		{"1", 2 * time.Second},
		{"2", 2 * time.Second},
		{"12", 12 * time.Second},
		{"30", 30 * time.Second},
		{"120", 30 * time.Second},
		{now.Add(9 * time.Second).Format(http.TimeFormat), 9 * time.Second},
	}
	for _, tc := range cases {
		if got := parseDevicePollRetryAfter(tc.raw, now); got != tc.want {
			t.Errorf("parseDevicePollRetryAfter(%q) = %v, want %v", tc.raw, got, tc.want)
		}
	}

	t.Run("retries 429 with clamped Retry-After until approved", func(t *testing.T) {
		origSleep := devicePollSleepFn
		t.Cleanup(func() { devicePollSleepFn = origSleep })

		var sleeps []time.Duration
		devicePollSleepFn = func(_ context.Context, d time.Duration) error {
			sleeps = append(sleeps, d)
			return nil
		}

		priv, _ := GenerateP256KeyPair()
		pubJWK, _ := PublicJWKFromKey(&priv.PublicKey)

		var pollNum atomic.Int32
		var srv *httptest.Server
		srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch r.URL.Path {
			case "/api/v1/broker/device/start":
				w.Header().Set("Content-Type", "application/json")
				_ = json.NewEncoder(w).Encode(deviceStartResponse{
					EnrollmentID:    "enr-429",
					UserCode:        "TEST-1234",
					VerificationURL: srv.URL + "/device",
					ExpiresAt:       time.Now().Add(5 * time.Minute).UTC().Format(time.RFC3339),
				})
			case "/api/v1/broker/device/poll":
				switch pollNum.Add(1) {
				case 1:
					w.WriteHeader(http.StatusTooManyRequests)
					_, _ = w.Write([]byte(`{"error":"rate limited"}`))
				case 2:
					w.Header().Set("Retry-After", "1")
					w.WriteHeader(http.StatusTooManyRequests)
				case 3:
					w.Header().Set("Retry-After", "12")
					w.WriteHeader(http.StatusTooManyRequests)
				case 4:
					w.Header().Set("Retry-After", "99")
					w.WriteHeader(http.StatusTooManyRequests)
				default:
					w.Header().Set("Content-Type", "application/json")
					_ = json.NewEncoder(w).Encode(devicePollResponse{
						Status:       "approved",
						ExchangeCode: "exch-ok-after-429",
					})
				}
			case "/api/v1/broker/device/complete":
				w.Header().Set("Content-Type", "application/json")
				_ = json.NewEncoder(w).Encode(deviceCompleteResponse{
					DeviceID:     "dev-429-ok",
					AccessToken:  makeFakeBrokerJWT(time.Now().Add(15*time.Minute), 1),
					RefreshToken: "rt-429-ok",
					ExpiresIn:    900,
					GatewayURL:   "https://gateway.example.com",
					UserEmail:    "dev@example.com",
				})
			default:
				http.NotFound(w, r)
			}
		}))
		defer srv.Close()

		res, err := runInteractiveDeviceEnrollment(context.Background(), srv.Client(), srv.URL+"/api/v1/broker", priv, pubJWK, "workstation", true, nil, true)
		if err != nil {
			t.Fatalf("runInteractiveDeviceEnrollment failed after 429 retries: %v", err)
		}
		if res.DeviceID != "dev-429-ok" {
			t.Fatalf("unexpected deviceId %q", res.DeviceID)
		}
		wantSleeps := []time.Duration{5 * time.Second, 2 * time.Second, 12 * time.Second, 30 * time.Second}
		if !reflect.DeepEqual(sleeps, wantSleeps) {
			t.Fatalf("recorded sleeps = %v, want %v", sleeps, wantSleeps)
		}
	})

	t.Run("cancels promptly while waiting on 429 Retry-After", func(t *testing.T) {
		priv, _ := GenerateP256KeyPair()
		pubJWK, _ := PublicJWKFromKey(&priv.PublicKey)

		ctx, cancel := context.WithCancel(context.Background())
		defer cancel()

		var srv *httptest.Server
		srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch r.URL.Path {
			case "/api/v1/broker/device/start":
				w.Header().Set("Content-Type", "application/json")
				_ = json.NewEncoder(w).Encode(deviceStartResponse{
					EnrollmentID:    "enr-cancel",
					VerificationURL: srv.URL + "/device",
					ExpiresAt:       time.Now().Add(5 * time.Minute).UTC().Format(time.RFC3339),
				})
			case "/api/v1/broker/device/poll":
				w.Header().Set("Retry-After", "30")
				w.WriteHeader(http.StatusTooManyRequests)
				go func() {
					time.Sleep(25 * time.Millisecond)
					cancel()
				}()
			default:
				http.NotFound(w, r)
			}
		}))
		defer srv.Close()

		started := time.Now()
		_, err := runInteractiveDeviceEnrollment(ctx, srv.Client(), srv.URL+"/api/v1/broker", priv, pubJWK, "workstation", true, nil, true)
		if !errors.Is(err, context.Canceled) {
			t.Fatalf("expected context.Canceled, got %v", err)
		}
		if elapsed := time.Since(started); elapsed > time.Second {
			t.Fatalf("expected prompt cancellation during Retry-After sleep, took %v", elapsed)
		}
	})

	t.Run("fails immediately on non-429 poll error", func(t *testing.T) {
		priv, _ := GenerateP256KeyPair()
		pubJWK, _ := PublicJWKFromKey(&priv.PublicKey)
		var polls atomic.Int32
		var srv *httptest.Server
		srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch r.URL.Path {
			case "/api/v1/broker/device/start":
				w.Header().Set("Content-Type", "application/json")
				_ = json.NewEncoder(w).Encode(deviceStartResponse{
					EnrollmentID:    "enr-500",
					VerificationURL: srv.URL + "/device",
				})
			case "/api/v1/broker/device/poll":
				polls.Add(1)
				http.Error(w, "server error", http.StatusInternalServerError)
			default:
				http.NotFound(w, r)
			}
		}))
		defer srv.Close()

		if _, err := runInteractiveDeviceEnrollment(context.Background(), srv.Client(), srv.URL+"/api/v1/broker", priv, pubJWK, "workstation", true, nil, true); err == nil {
			t.Fatal("expected error on HTTP 500 poll response")
		}
		if polls.Load() != 1 {
			t.Fatalf("expected 1 poll attempt on HTTP 500, got %d", polls.Load())
		}
	})
}

func TestRelease1TokenManagerNonBlockingBackgroundRenewal(t *testing.T) {
	priv, err := GenerateP256KeyPair()
	if err != nil {
		t.Fatalf("GenerateP256KeyPair: %v", err)
	}
	pkcs8, _ := EncodePrivateKeyPKCS8Base64(priv)
	clock := &testClock{now: time.Unix(1760000000, 0).UTC()}

	var mu sync.Mutex
	var blockCh chan struct{}
	var startedCh chan struct{}
	var failStatus int
	var tokenCalls atomic.Int32

	brokerSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		n := int(tokenCalls.Add(1))
		mu.Lock()
		bCh := blockCh
		sCh := startedCh
		status := failStatus
		startedCh = nil
		mu.Unlock()

		if sCh != nil {
			close(sCh)
		}
		if bCh != nil {
			<-bCh
		}
		if status != 0 {
			w.WriteHeader(status)
			_, _ = w.Write([]byte(`{"error":"temporary outage"}`))
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(TokenRefreshResponse{
			DeviceID:     "dev-r1-tok",
			AccessToken:  makeFakeBrokerJWT(clock.Now().Add(15*time.Minute), n),
			RefreshToken: fmt.Sprintf("rt-r1-%d", n),
			ExpiresIn:    900,
			GatewayURL:   "https://gateway.example.com",
		})
	}))
	t.Cleanup(func() {
		mu.Lock()
		if blockCh != nil {
			close(blockCh)
			blockCh = nil
		}
		mu.Unlock()
		brokerSrv.Close()
	})

	creds := &StoredCredentials{
		DevicePrivateKeyPKCS8: pkcs8,
		DeviceID:              "dev-r1-tok",
		RefreshToken:          "rt-r1-0",
		BrokerURL:             brokerSrv.URL + "/agy-broker",
		GatewayURL:            "https://gateway.example.com",
		LocalSecret:           "sec-r1-tok",
	}
	tm, err := NewTokenManager(NewMemorySecretStore(creds), creds, brokerSrv.Client())
	if err != nil {
		t.Fatalf("NewTokenManager: %v", err)
	}
	tm.nowFn = clock.Now

	waitNoInFlight := func() {
		t.Helper()
		deadline := time.Now().Add(2 * time.Second)
		for time.Now().Before(deadline) {
			tm.mu.Lock()
			busy := tm.inFlight != nil
			tm.mu.Unlock()
			if !busy {
				return
			}
			time.Sleep(5 * time.Millisecond)
		}
		t.Fatal("timed out waiting for in-flight token refresh to finish")
	}

	// 1. Cold start blocks and fetches tok-1.
	tok1, err := tm.GetToken(context.Background())
	if err != nil || tok1 == "" {
		t.Fatalf("cold start GetToken: tok=%q err=%v", tok1, err)
	}

	// 2. Inside 2m window with >5s left (1m55s remaining): 10 concurrent callers return tok-1
	// immediately without waiting for a stalled renewal, starting one background goroutine.
	release := make(chan struct{})
	started := make(chan struct{})
	mu.Lock()
	blockCh = release
	startedCh = started
	mu.Unlock()

	clock.Advance(13*time.Minute + 5*time.Second)

	callStart := time.Now()
	var wg sync.WaitGroup
	errs := make(chan error, 10)
	for i := 0; i < 10; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			got, gErr := tm.GetToken(context.Background())
			if gErr != nil {
				errs <- gErr
				return
			}
			if got != tok1 {
				errs <- fmt.Errorf("expected still-valid tok1 immediately, got %q", got)
			}
		}()
	}
	wg.Wait()
	close(errs)
	for gErr := range errs {
		t.Fatalf("non-blocking GetToken failed: %v", gErr)
	}
	if elapsed := time.Since(callStart); elapsed > 500*time.Millisecond {
		t.Fatalf("expected immediate return while token is valid, took %v", elapsed)
	}

	select {
	case <-started:
	case <-time.After(2 * time.Second):
		t.Fatal("expected background renewal goroutine to start")
	}
	if got := tokenCalls.Load(); got != 2 {
		t.Fatalf("expected single deduplicated background /token call (total 2), got %d", got)
	}

	// 3. Advance to exactly 5s left (<= 5s): caller must block and join the in-flight renewal.
	clock.Advance(1*time.Minute + 50*time.Second)
	type tokenResult struct {
		tok string
		err error
	}
	resCh := make(chan tokenResult, 1)
	go func() {
		tok, gErr := tm.GetToken(context.Background())
		resCh <- tokenResult{tok: tok, err: gErr}
	}()

	select {
	case r := <-resCh:
		t.Fatalf("expected GetToken to block when <=5s left, returned early: tok=%q err=%v", r.tok, r.err)
	case <-time.After(30 * time.Millisecond):
	}

	mu.Lock()
	close(blockCh)
	blockCh = nil
	mu.Unlock()

	var tok2 string
	select {
	case r := <-resCh:
		if r.err != nil || r.tok == "" || r.tok == tok1 {
			t.Fatalf("expected refreshed tok2 after unblock, got tok=%q err=%v", r.tok, r.err)
		}
		tok2 = r.tok
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for blocked GetToken after releasing broker")
	}
	if got := tokenCalls.Load(); got != 2 {
		t.Fatalf("expected blocked caller to reuse in-flight call (total 2), got %d", got)
	}
	waitNoInFlight()

	// 4. Transient 503 while tok2 still has >5s left: returns tok2 immediately without failing.
	mu.Lock()
	failStatus = http.StatusServiceUnavailable
	mu.Unlock()

	clock.Advance(13*time.Minute + 5*time.Second)
	gotStillValid, err := tm.GetToken(context.Background())
	if err != nil || gotStillValid != tok2 {
		t.Fatalf("expected tok2 returned despite 503 background refresh, got tok=%q err=%v", gotStillValid, err)
	}
	waitNoInFlight()
	if got := tokenCalls.Load(); got != 3 {
		t.Fatalf("expected 3 total /token calls after 503 attempt, got %d", got)
	}

	// 5. Expired (3s left <= 5s) with 503: blocks and surfaces the error.
	clock.Advance(1*time.Minute + 52*time.Second)
	if _, err := tm.GetToken(context.Background()); err == nil {
		t.Fatal("expected error when token has <=5s left and renewal returns 503")
	}
	waitNoInFlight()
}

type roundTripFunc func(*http.Request) (*http.Response, error)

func (f roundTripFunc) RoundTrip(r *http.Request) (*http.Response, error) {
	return f(r)
}

func TestRelease1ServiceProxyEnvAndLoginConnectivityCheck(t *testing.T) {
	t.Run("linux writes 0600 service.env and keeps unit free of proxy credentials", func(t *testing.T) {
		saveAndRestoreServiceSeams(t)
		home := t.TempDir()
		systemLinuxSystemdUnitPath = filepath.Join(t.TempDir(), "no-mdm.service")
		serviceLookPath = func(file string) (string, error) { return "/usr/bin/" + file, nil }
		serviceRunCmd = func(name string, args ...string) ([]byte, error) { return nil, nil }

		const proxyPass = "sample-proxy-pass-987"
		envMap := map[string]string{
			"HTTPS_PROXY":        "http://proxyuser:" + proxyPass + "@proxy.example.internal:8443",
			"HTTP_PROXY":         "http://proxyuser:q\"u\\ote@proxy.example.internal:8080\nINJECTED=1",
			"NO_PROXY":           "localhost,127.0.0.1,.example.internal",
			"https_proxy":        "http://proxyuser:" + proxyPass + "@proxy.example.internal:8443",
			"http_proxy":         "http://proxy.example.internal:8080",
			"no_proxy":           "localhost,127.0.0.1",
			"AGY_CORP_CA_BUNDLE": "/etc/ssl/certs/corp-ca.pem",
		}
		serviceGetenv = func(k string) string { return envMap[k] }

		if _, err := installLinuxSystemdService("/usr/local/bin/agy-connect", 8787, home); err != nil {
			t.Fatalf("installLinuxSystemdService: %v", err)
		}

		envPath := linuxServiceEnvPath(home)
		envInfo, err := os.Stat(envPath)
		if err != nil {
			t.Fatalf("expected service.env at %s: %v", envPath, err)
		}
		if envInfo.Mode().Perm() != 0o600 {
			t.Fatalf("service.env mode = %04o, want 0600", envInfo.Mode().Perm())
		}
		envRaw, err := os.ReadFile(envPath)
		if err != nil {
			t.Fatalf("read service.env: %v", err)
		}
		envStr := string(envRaw)
		for _, want := range []string{
			`HTTPS_PROXY="http://proxyuser:sample-proxy-pass-987@proxy.example.internal:8443"`,
			`HTTP_PROXY="http://proxyuser:q\"u\\ote@proxy.example.internal:8080INJECTED=1"`,
			`NO_PROXY="localhost,127.0.0.1,.example.internal"`,
			`https_proxy="http://proxyuser:sample-proxy-pass-987@proxy.example.internal:8443"`,
			`http_proxy="http://proxy.example.internal:8080"`,
			`no_proxy="localhost,127.0.0.1"`,
			`AGY_CORP_CA_BUNDLE="/etc/ssl/certs/corp-ca.pem"`,
		} {
			if !strings.Contains(envStr, want) {
				t.Fatalf("service.env missing %q:\n%s", want, envStr)
			}
		}
		for _, line := range strings.Split(envStr, "\n") {
			if strings.HasPrefix(line, "INJECTED=") {
				t.Fatalf("newline injection created extra env directive in service.env:\n%s", envStr)
			}
		}

		unitRaw, err := os.ReadFile(linuxSystemdUnitPath(home))
		if err != nil {
			t.Fatalf("read systemd unit: %v", err)
		}
		unitStr := string(unitRaw)
		if !strings.Contains(unitStr, "EnvironmentFile=-"+envPath+"\n") {
			t.Fatalf("systemd unit missing EnvironmentFile=-%s:\n%s", envPath, unitStr)
		}
		for _, forbidden := range []string{proxyPass, "proxy.example.internal", "/etc/ssl/certs/corp-ca.pem"} {
			if strings.Contains(unitStr, forbidden) {
				t.Fatalf("0644 systemd unit must not contain %q:\n%s", forbidden, unitStr)
			}
		}

		// Re-install with no proxy vars removes stale service.env while keeping optional EnvironmentFile=-.
		serviceGetenv = func(string) string { return "" }
		if _, err := installLinuxSystemdService("/usr/local/bin/agy-connect", 8787, home); err != nil {
			t.Fatalf("re-install installLinuxSystemdService: %v", err)
		}
		if _, err := os.Stat(envPath); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("expected stale service.env removed, err=%v", err)
		}
		unitRaw2, _ := os.ReadFile(linuxSystemdUnitPath(home))
		if !strings.Contains(string(unitRaw2), "EnvironmentFile=-"+envPath+"\n") {
			t.Fatalf("expected optional EnvironmentFile=- retained when no proxy vars are set:\n%s", string(unitRaw2))
		}
	})

	t.Run("macOS launchd plist includes XML-escaped proxy and CA vars at mode 0600", func(t *testing.T) {
		saveAndRestoreServiceSeams(t)
		home := t.TempDir()
		systemMacOSLaunchAgentPath = filepath.Join(t.TempDir(), "no-mdm.plist")
		serviceGetUID = func() int { return 501 }
		serviceRunCmd = func(name string, args ...string) ([]byte, error) { return nil, nil }

		const rawProxy = `http://proxyuser:a&b<c>"d@proxy.example.internal:8443`
		const rawCA = `/Library/Application Support/Corp & CA/root.pem`
		envMap := map[string]string{
			"HTTPS_PROXY":        rawProxy,
			"NO_PROXY":           "localhost,127.0.0.1",
			"AGY_CORP_CA_BUNDLE": rawCA,
		}
		serviceGetenv = func(k string) string { return envMap[k] }

		if _, err := installDarwinLaunchAgent("/usr/local/bin/agy-connect", 8787, home); err != nil {
			t.Fatalf("installDarwinLaunchAgent: %v", err)
		}
		plistPath := macOSLaunchAgentPath(home)
		info, err := os.Stat(plistPath)
		if err != nil {
			t.Fatalf("stat plist: %v", err)
		}
		if info.Mode().Perm() != 0o600 {
			t.Fatalf("plist mode = %04o, want 0600", info.Mode().Perm())
		}
		raw, err := os.ReadFile(plistPath)
		if err != nil {
			t.Fatalf("read plist: %v", err)
		}
		plistStr := string(raw)
		if !strings.Contains(plistStr, `a&amp;b&lt;c&gt;&#34;d@proxy.example.internal:8443`) &&
			!strings.Contains(plistStr, `a&amp;b&lt;c&gt;&quot;d@proxy.example.internal:8443`) {
			t.Fatalf("plist missing XML-escaped HTTPS_PROXY:\n%s", plistStr)
		}

		// Parse XML and verify EnvironmentVariables round-trip to exact values.
		dec := xml.NewDecoder(bytes.NewReader(raw))
		envVars := map[string]string{}
		inEnvDict := false
		expectEnvDict := false
		var curKey string
		for {
			tok, decErr := dec.Token()
			if errors.Is(decErr, io.EOF) {
				break
			}
			if decErr != nil {
				t.Fatalf("invalid XML in plist: %v\n%s", decErr, plistStr)
			}
			switch el := tok.(type) {
			case xml.StartElement:
				switch el.Name.Local {
				case "key":
					var k string
					_ = dec.DecodeElement(&k, &el)
					if k == "EnvironmentVariables" {
						expectEnvDict = true
					} else if inEnvDict {
						curKey = k
					}
				case "dict":
					if expectEnvDict {
						inEnvDict = true
						expectEnvDict = false
					}
				case "string":
					var v string
					_ = dec.DecodeElement(&v, &el)
					if inEnvDict && curKey != "" {
						envVars[curKey] = v
						curKey = ""
					}
				}
			case xml.EndElement:
				if el.Name.Local == "dict" && inEnvDict {
					inEnvDict = false
				}
			}
		}
		if envVars["HTTPS_PROXY"] != rawProxy || envVars["NO_PROXY"] != "localhost,127.0.0.1" || envVars["AGY_CORP_CA_BUNDLE"] != rawCA {
			t.Fatalf("decoded plist EnvironmentVariables mismatch: %+v", envVars)
		}
	})

	t.Run("login verifies connectivity through local service before reporting complete", func(t *testing.T) {
		var otelHits atomic.Int32
		gatewaySrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "application/json")
			switch r.URL.Path {
			case "/agy-broker/device/complete-bootstrap":
				_ = json.NewEncoder(w).Encode(deviceCompleteResponse{
					DeviceID:     "dev-login-check",
					AccessToken:  makeFakeBrokerJWT(time.Now().Add(15*time.Minute), 1),
					RefreshToken: "rt-login-0",
					ExpiresIn:    900,
					GatewayURL:   "http://" + r.Host,
					BrokerURL:    "http://" + r.Host + "/agy-broker",
					UserEmail:    "dev@example.com",
				})
			case "/agy-broker/token":
				_ = json.NewEncoder(w).Encode(TokenRefreshResponse{
					DeviceID:     "dev-login-check",
					AccessToken:  makeFakeBrokerJWT(time.Now().Add(15*time.Minute), 2),
					RefreshToken: "rt-login-1",
					ExpiresIn:    900,
					GatewayURL:   "http://" + r.Host,
				})
			case "/agy-otel/v1/logs":
				otelHits.Add(1)
				w.WriteHeader(http.StatusOK)
				_, _ = w.Write([]byte(`{"partialSuccess":{}}`))
			default:
				http.NotFound(w, r)
			}
		}))
		defer gatewaySrv.Close()

		startLocalProxyForStore := func(t *testing.T, store SecretStore, port int, upstreamClient *http.Client) {
			t.Helper()
			saved, err := store.Load()
			if err != nil {
				t.Fatalf("store.Load inside InstallSvc: %v", err)
			}
			tm, err := NewTokenManager(store, saved, upstreamClient)
			if err != nil {
				t.Fatalf("NewTokenManager: %v", err)
			}
			ln, err := net.Listen("tcp", fmt.Sprintf("127.0.0.1:%d", port))
			if err != nil {
				t.Fatalf("listen 127.0.0.1:%d: %v", port, err)
			}
			srv := &http.Server{Handler: NewLoopbackProxy(tm, upstreamClient)}
			go func() { _ = srv.Serve(ln) }()
			t.Cleanup(func() {
				_ = srv.Close()
			})
		}

		// Case A: local service can reach Gateway (even with --no-otel) -> succeeds.
		portOK, err := findAvailableLoopbackPort(21000)
		if err != nil {
			t.Fatalf("findAvailableLoopbackPort: %v", err)
		}
		storeOK := NewMemorySecretStore(nil)
		var stdoutOK, stderrOK bytes.Buffer
		err = runBootstrapEnrollment(enrollmentOptions{
			ControlPlaneURL:        gatewaySrv.URL,
			BrokerURL:              gatewaySrv.URL + "/agy-broker",
			BootstrapCode:          "BootstrapCode_LoginOK",
			Port:                   portOK,
			NoOtel:                 true,
			AllowInsecureLocalhost: true,
			HomeDir:                t.TempDir(),
			Store:                  storeOK,
			HTTPClient:             gatewaySrv.Client(),
			HealthWaitTimeout:      2 * time.Second,
			InstallSvc: func(_ string, port int, _ string) (*ServiceInstallResult, error) {
				startLocalProxyForStore(t, storeOK, port, gatewaySrv.Client())
				return &ServiceInstallResult{Manager: "test-svc", Target: "unit", Started: true}, nil
			},
			Stdout: &stdoutOK,
			Stderr: &stderrOK,
		})
		if err != nil {
			t.Fatalf("expected enrollment to succeed when local service reaches Gateway, got: %v\nstderr:\n%s", err, stderrOK.String())
		}
		if otelHits.Load() != 1 {
			t.Fatalf("expected 1 probe through local service to /agy-otel/v1/logs, got %d", otelHits.Load())
		}
		if !strings.Contains(stdoutOK.String(), "enrollment complete") {
			t.Fatalf("expected enrollment complete message, got:\n%s", stdoutOK.String())
		}

		// Case B: terminal reaches Gateway for bootstrap, but local service cannot reach Gateway -> fails.
		portFail, err := findAvailableLoopbackPort(portOK + 1)
		if err != nil {
			t.Fatalf("findAvailableLoopbackPort: %v", err)
		}
		storeFail := NewMemorySecretStore(nil)
		brokenClient := &http.Client{
			Transport: roundTripFunc(func(*http.Request) (*http.Response, error) {
				return nil, errors.New("dial tcp: proxy unreachable")
			}),
		}
		var stdoutFail, stderrFail bytes.Buffer
		err = runBootstrapEnrollment(enrollmentOptions{
			ControlPlaneURL:        gatewaySrv.URL,
			BrokerURL:              gatewaySrv.URL + "/agy-broker",
			BootstrapCode:          "BootstrapCode_LoginFail",
			Port:                   portFail,
			NoOtel:                 false,
			AllowInsecureLocalhost: true,
			HomeDir:                t.TempDir(),
			Store:                  storeFail,
			HTTPClient:             gatewaySrv.Client(),
			HealthWaitTimeout:      2 * time.Second,
			InstallSvc: func(_ string, port int, _ string) (*ServiceInstallResult, error) {
				startLocalProxyForStore(t, storeFail, port, brokenClient)
				return &ServiceInstallResult{Manager: "test-svc", Target: "unit", Started: true}, nil
			},
			Stdout: &stdoutFail,
			Stderr: &stderrFail,
		})
		if err == nil {
			t.Fatal("expected enrollment to fail when local service cannot reach Gateway")
		}
		if !strings.Contains(err.Error(), "agy-connect doctor") || !strings.Contains(strings.ToLower(err.Error()), "proxy") {
			t.Fatalf("expected error directing user to agy-connect doctor and proxy settings, got: %v", err)
		}
		if !strings.Contains(stderrFail.String(), "agy-connect doctor") {
			t.Fatalf("expected stderr to mention agy-connect doctor, got:\n%s", stderrFail.String())
		}
		if strings.Contains(stdoutFail.String(), "enrollment complete") {
			t.Fatalf("must not print enrollment complete when local service check fails:\n%s", stdoutFail.String())
		}
		if otelHits.Load() != 1 {
			t.Fatalf("probe must not fall back to a direct terminal call (otelHits=%d)", otelHits.Load())
		}
	})
}
