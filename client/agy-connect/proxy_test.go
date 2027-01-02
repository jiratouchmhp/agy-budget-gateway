package main

import (
	"bufio"
	"context"
	"crypto/ecdsa"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func makeFakeBrokerJWT(exp time.Time, seq int) string {
	hdr := base64.RawURLEncoding.EncodeToString([]byte(`{"alg":"ES256","typ":"at+jwt","kid":"test-kid"}`))
	payBytes, _ := json.Marshal(map[string]any{
		"iss": "agy-control-plane",
		"aud": "agy-gateway",
		"sub": "usr-1",
		"exp": exp.Unix(),
		"jti": fmt.Sprintf("tok-%d", seq),
	})
	pay := base64.RawURLEncoding.EncodeToString(payBytes)
	return BrokerTokenPrefix + hdr + "." + pay + ".fakesig"
}

type testClock struct {
	mu  sync.Mutex
	now time.Time
}

func (c *testClock) Now() time.Time {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.now
}

func (c *testClock) Advance(d time.Duration) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.now = c.now.Add(d)
}

func setupTestProxyFixture(t *testing.T, upstreamHandler http.HandlerFunc) (
	proxySrv *httptest.Server,
	tokenCalls *atomic.Int32,
	clock *testClock,
	store *MemorySecretStore,
	deviceJKT string,
	localSecret string,
) {
	t.Helper()

	priv, err := GenerateP256KeyPair()
	if err != nil {
		t.Fatalf("GenerateP256KeyPair: %v", err)
	}
	pkcs8, _ := EncodePrivateKeyPKCS8Base64(priv)
	pubJWK, _ := PublicJWKFromKey(&priv.PublicKey)
	deviceJKT, _ = ComputeJWKThumbprint(pubJWK)
	localSecret = "per-install-local-secret-999"

	clock = &testClock{now: time.Unix(1760000000, 0).UTC()}
	tokenCalls = &atomic.Int32{}

	upstreamSrv := httptest.NewServer(upstreamHandler)
	t.Cleanup(upstreamSrv.Close)

	brokerSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/agy-broker/token" || r.Method != http.MethodPost {
			http.Error(w, "not found", http.StatusNotFound)
			return
		}
		dpopHdr := r.Header.Get("DPoP")
		expectedURL := "http://" + r.Host + "/agy-broker/token"
		verified, err := VerifyDPoPProof(dpopHdr, http.MethodPost, expectedURL, deviceJKT, "", clock.Now())
		if err != nil {
			http.Error(w, "invalid dpop: "+err.Error(), http.StatusUnauthorized)
			return
		}
		if verified.ATH != "" {
			http.Error(w, "ath must be omitted on /token", http.StatusBadRequest)
			return
		}

		var body map[string]string
		_ = json.NewDecoder(r.Body).Decode(&body)
		if body["deviceId"] != "dev-001" || body["refreshToken"] == "" {
			http.Error(w, "missing deviceId/refreshToken", http.StatusBadRequest)
			return
		}

		n := int(tokenCalls.Add(1))
		// Small sleep to guarantee concurrent callers exercise single-flight locking.
		time.Sleep(15 * time.Millisecond)

		now := clock.Now()
		tok := makeFakeBrokerJWT(now.Add(15*time.Minute), n)
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(TokenRefreshResponse{
			DeviceID:     "dev-001",
			AccessToken:  tok,
			RefreshToken: fmt.Sprintf("rt-rotated-%d", n),
			ExpiresIn:    900,
			GatewayURL:   upstreamSrv.URL,
		})
	}))
	t.Cleanup(brokerSrv.Close)

	creds := &StoredCredentials{
		DevicePrivateKeyPKCS8: pkcs8,
		DeviceID:              "dev-001",
		RefreshToken:          "rt-initial",
		BrokerURL:             brokerSrv.URL + "/agy-broker",
		GatewayURL:            upstreamSrv.URL,
		UserEmail:             "alice@example.com",
		LocalSecret:           localSecret,
		Port:                  8787,
	}
	store = NewMemorySecretStore(creds)

	tm, err := NewTokenManager(store, creds, brokerSrv.Client())
	if err != nil {
		t.Fatalf("NewTokenManager: %v", err)
	}
	tm.nowFn = clock.Now

	proxy := NewLoopbackProxy(tm, upstreamSrv.Client())
	proxySrv = httptest.NewServer(proxy)
	t.Cleanup(proxySrv.Close)

	return proxySrv, tokenCalls, clock, store, deviceJKT, localSecret
}

func TestProxySecurityGates_HostCSRFTraversalAndLocalSecret(t *testing.T) {
	var upstreamHits atomic.Int32
	proxySrv, _, _, _, _, localSecret := setupTestProxyFixture(t, func(w http.ResponseWriter, r *http.Request) {
		upstreamHits.Add(1)
		w.WriteHeader(http.StatusOK)
	})
	client := proxySrv.Client()

	// 1. DNS-rebinding Host rejection
	req, _ := http.NewRequest(http.MethodGet, proxySrv.URL+"/_agy_connect/health", nil)
	req.Host = "evil.attacker.com:8787"
	resp, err := client.Do(req)
	if err != nil {
		t.Fatalf("DNS rebinding request error: %v", err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 for non-loopback Host, got %d", resp.StatusCode)
	}

	// 2. CSRF cross-origin Origin rejection
	req, _ = http.NewRequest(http.MethodPost, proxySrv.URL+"/v1beta/models/g:generateContent", strings.NewReader("{}"))
	req.Header.Set("Origin", "https://evil.example")
	req.Header.Set(LocalSecretHeaderName, localSecret)
	resp, err = client.Do(req)
	if err != nil {
		t.Fatalf("CSRF Origin request error: %v", err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 for cross-origin Origin, got %d", resp.StatusCode)
	}

	// 3. CSRF Sec-Fetch-Site: cross-site rejection
	req, _ = http.NewRequest(http.MethodPost, proxySrv.URL+"/v1beta/models/g:generateContent", strings.NewReader("{}"))
	req.Header.Set("Sec-Fetch-Site", "cross-site")
	req.Header.Set(LocalSecretHeaderName, localSecret)
	resp, err = client.Do(req)
	if err != nil {
		t.Fatalf("CSRF Sec-Fetch-Site request error: %v", err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 for Sec-Fetch-Site: cross-site, got %d", resp.StatusCode)
	}

	// 4. Path-traversal rejection (including percent-encoded %2e%2e)
	for _, badPath := range []string{
		"/v1beta/%2e%2e/admin",
		"/v1beta/%252e%252e/admin",
		"/v1beta/models/foo%5cbar",
	} {
		req, _ = http.NewRequest(http.MethodGet, proxySrv.URL+badPath, nil)
		req.Header.Set(LocalSecretHeaderName, localSecret)
		resp, err = client.Do(req)
		if err != nil {
			t.Fatalf("path traversal request error for %s: %v", badPath, err)
		}
		resp.Body.Close()
		if resp.StatusCode != http.StatusBadRequest {
			t.Fatalf("expected 400 for %s, got %d", badPath, resp.StatusCode)
		}
	}

	// 5. Missing / wrong X-AGY-Local-Secret rejection
	req, _ = http.NewRequest(http.MethodPost, proxySrv.URL+"/v1beta/models/g:generateContent", strings.NewReader("{}"))
	resp, err = client.Do(req)
	if err != nil {
		t.Fatalf("missing secret request error: %v", err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 when X-AGY-Local-Secret missing, got %d", resp.StatusCode)
	}

	req, _ = http.NewRequest(http.MethodPost, proxySrv.URL+"/v1beta/models/g:generateContent", strings.NewReader("{}"))
	req.Header.Set(LocalSecretHeaderName, "wrong-secret")
	resp, err = client.Do(req)
	if err != nil {
		t.Fatalf("wrong secret request error: %v", err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 when X-AGY-Local-Secret wrong, got %d", resp.StatusCode)
	}

	// 6. Health endpoints return only {"ok": true} without X-AGY-Local-Secret (and full snapshot with it).
	for _, hPath := range []string{"/healthz", "/_agy_connect/health"} {
		resp, err = client.Get(proxySrv.URL + hPath)
		if err != nil {
			t.Fatalf("unauthenticated %s error: %v", hPath, err)
		}
		minBytes, _ := io.ReadAll(resp.Body)
		resp.Body.Close()
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("expected 200 on %s, got %d", hPath, resp.StatusCode)
		}
		var minMap map[string]any
		if err := json.Unmarshal(minBytes, &minMap); err != nil {
			t.Fatalf("parse unauthenticated %s JSON: %v", hPath, err)
		}
		if len(minMap) != 1 || minMap["ok"] != true {
			t.Fatalf("expected only {\"ok\":true} on unauthenticated %s, got %s", hPath, string(minBytes))
		}
	}

	req, _ = http.NewRequest(http.MethodGet, proxySrv.URL+"/_agy_connect/health", nil)
	req.Header.Set(LocalSecretHeaderName, localSecret)
	resp, err = client.Do(req)
	if err != nil {
		t.Fatalf("health request error: %v", err)
	}
	bodyBytes, _ := io.ReadAll(resp.Body)
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 on health, got %d", resp.StatusCode)
	}
	bodyStr := string(bodyBytes)
	if strings.Contains(bodyStr, localSecret) || strings.Contains(bodyStr, "rt-") || strings.Contains(bodyStr, "agy_bt_") {
		t.Fatalf("health endpoint leaked secret material: %s", bodyStr)
	}
	var health HealthResponse
	if err := json.Unmarshal(bodyBytes, &health); err != nil {
		t.Fatalf("parse health JSON: %v", err)
	}
	if !health.OK || health.Status != "ok" || health.DeviceID != "dev-001" || health.UserEmail != "alice@example.com" {
		t.Fatalf("unexpected health payload: %+v", health)
	}

	// 7. Telemetry /v1internal:* & /v1beta:* immediate 200 {} ack without hitting upstream
	for _, telPath := range []string{"/v1internal:loadCodeAssist", "/v1beta:countTokens"} {
		req, _ = http.NewRequest(http.MethodPost, proxySrv.URL+telPath, strings.NewReader(`{"ping":true}`))
		req.Header.Set(LocalSecretHeaderName, localSecret)
		resp, err = client.Do(req)
		if err != nil {
			t.Fatalf("telemetry request error: %v", err)
		}
		tb, _ := io.ReadAll(resp.Body)
		resp.Body.Close()
		if resp.StatusCode != http.StatusOK || strings.TrimSpace(string(tb)) != "{}" {
			t.Fatalf("expected 200 {} for %s, got %d %q", telPath, resp.StatusCode, string(tb))
		}
	}

	if upstreamHits.Load() != 0 {
		t.Fatalf("expected 0 upstream hits during security/health/telemetry tests, got %d", upstreamHits.Load())
	}
}

func TestProxyVertexAndOTLPWithDPoPProofAndRefreshRotation(t *testing.T) {
	var clockRef *testClock
	var deviceJKTRef string
	var seenPaths []string
	var mu sync.Mutex

	proxySrv, tokenCalls, clock, store, deviceJKT, localSecret := setupTestProxyFixture(t, func(w http.ResponseWriter, r *http.Request) {
		// Ensure X-AGY-Local-Secret NEVER leaves the laptop.
		if r.Header.Get(LocalSecretHeaderName) != "" {
			http.Error(w, "leaked local secret upstream!", http.StatusBadRequest)
			return
		}
		auth := r.Header.Get("Authorization")
		if !strings.HasPrefix(auth, "Bearer "+BrokerTokenPrefix) {
			http.Error(w, "missing agy_bt_ bearer token", http.StatusUnauthorized)
			return
		}
		bearerTok := strings.TrimPrefix(auth, "Bearer ")

		// Verify per-request RFC 9449 DPoP proof including `ath` bound to bearer token.
		expectedHTU := "http://" + r.Host + r.URL.Path
		if _, err := VerifyDPoPProof(r.Header.Get("DPoP"), r.Method, expectedHTU, deviceJKTRef, bearerTok, clockRef.Now()); err != nil {
			http.Error(w, "upstream DPoP verify failed: "+err.Error(), http.StatusUnauthorized)
			return
		}

		mu.Lock()
		seenPaths = append(seenPaths, r.URL.Path+"?"+r.URL.RawQuery)
		mu.Unlock()

		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(`{"ok":true}`))
	})
	clockRef = clock
	deviceJKTRef = deviceJKT

	client := proxySrv.Client()

	// 1. Vertex AI inference request
	req, _ := http.NewRequest(http.MethodPost, proxySrv.URL+"/v1beta/models/gemini-4-hydrogen:generateContent?alt=json", strings.NewReader(`{"contents":[]}`))
	req.Header.Set(LocalSecretHeaderName, localSecret)
	req.Header.Set("Authorization", "Bearer local-broker-managed")
	resp, err := client.Do(req)
	if err != nil {
		t.Fatalf("inference proxy request failed: %v", err)
	}
	body, _ := io.ReadAll(resp.Body)
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 on Vertex inference, got %d: %s", resp.StatusCode, string(body))
	}

	// 2. OTLP telemetry request routed through the same DPoP proxy
	req, _ = http.NewRequest(http.MethodPost, proxySrv.URL+"/agy-otel/v1/logs", strings.NewReader("protobuf-bytes"))
	req.Header.Set(LocalSecretHeaderName, localSecret)
	req.Header.Set("Content-Type", "application/x-protobuf")
	resp, err = client.Do(req)
	if err != nil {
		t.Fatalf("OTLP proxy request failed: %v", err)
	}
	body, _ = io.ReadAll(resp.Body)
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 on OTLP proxy, got %d: %s", resp.StatusCode, string(body))
	}

	if tokenCalls.Load() != 1 {
		t.Fatalf("expected exactly 1 /token call (cached in RAM), got %d", tokenCalls.Load())
	}

	// Verify rotated refreshToken was persisted to SecretStore.
	saved, err := store.Load()
	if err != nil {
		t.Fatalf("store.Load: %v", err)
	}
	if saved.RefreshToken != "rt-rotated-1" {
		t.Fatalf("expected rotated refreshToken persisted, got %q", saved.RefreshToken)
	}

	mu.Lock()
	defer mu.Unlock()
	if len(seenPaths) != 2 ||
		seenPaths[0] != "/v1beta/models/gemini-4-hydrogen:generateContent?alt=json" ||
		seenPaths[1] != "/agy-otel/v1/logs?" {
		t.Fatalf("unexpected upstream paths: %+v", seenPaths)
	}
}

func TestProxySingleFlightPreExpiryRefreshAnd401AutoInvalidation(t *testing.T) {
	var failNextWith401 atomic.Bool
	var lastSeenToken atomic.Value

	proxySrv, tokenCalls, clock, store, _, localSecret := setupTestProxyFixture(t, func(w http.ResponseWriter, r *http.Request) {
		tok := strings.TrimPrefix(r.Header.Get("Authorization"), "Bearer ")
		lastSeenToken.Store(tok)
		if failNextWith401.Swap(false) {
			w.WriteHeader(http.StatusUnauthorized)
			_, _ = w.Write([]byte(`{"error":"revoked or stale"}`))
			return
		}
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(`{"ok":true}`))
	})
	client := proxySrv.Client()

	runBurst := func(n int) {
		var wg sync.WaitGroup
		errs := make(chan error, n)
		for i := 0; i < n; i++ {
			wg.Add(1)
			go func() {
				defer wg.Done()
				req, _ := http.NewRequest(http.MethodPost, proxySrv.URL+"/v1beta/models/gemini-4-hydrogen:generateContent", strings.NewReader("{}"))
				req.Header.Set(LocalSecretHeaderName, localSecret)
				resp, err := client.Do(req)
				if err != nil {
					errs <- err
					return
				}
				_, _ = io.Copy(io.Discard, resp.Body)
				resp.Body.Close()
				if resp.StatusCode != http.StatusOK {
					errs <- fmt.Errorf("unexpected status %d", resp.StatusCode)
				}
			}()
		}
		wg.Wait()
		close(errs)
		for err := range errs {
			t.Fatalf("concurrent request failed: %v", err)
		}
	}

	// 1. 20 concurrent cold-start requests -> single-flight MUST call /token exactly once.
	runBurst(20)
	if got := tokenCalls.Load(); got != 1 {
		t.Fatalf("expected 1 single-flight /token call on cold start, got %d", got)
	}

	// 2. Advance clock to 12m30s (2m30s remaining > 2m threshold) -> still cached, zero refresh.
	clock.Advance(12*time.Minute + 30*time.Second)
	runBurst(5)
	if got := tokenCalls.Load(); got != 1 {
		t.Fatalf("expected token to remain cached with >2m remaining, got %d calls", got)
	}

	// 3. Advance clock by 35s (1m55s remaining < 2m threshold, > 5s grace) -> 20 concurrent requests
	// return immediately with the still-valid token and trigger EXACTLY ONE background refresh.
	clock.Advance(35 * time.Second)
	runBurst(20)
	waitDeadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(waitDeadline) {
		saved, _ := store.Load()
		if tokenCalls.Load() == 2 && saved != nil && saved.RefreshToken == "rt-rotated-2" {
			break
		}
		time.Sleep(5 * time.Millisecond)
	}
	if got := tokenCalls.Load(); got != 2 {
		t.Fatalf("expected exactly 1 pre-expiry single-flight refresh (total 2), got %d", got)
	}
	// Issue one request after the background refresh completes so lastSeenToken holds token #2.
	runBurst(1)

	// 4. Upstream HTTP 401 -> proxy auto-invalidates RAM token so the next request refreshes immediately!
	tokenBefore401, _ := lastSeenToken.Load().(string)
	failNextWith401.Store(true)
	req, _ := http.NewRequest(http.MethodPost, proxySrv.URL+"/v1beta/models/gemini-4-hydrogen:generateContent", strings.NewReader("{}"))
	req.Header.Set(LocalSecretHeaderName, localSecret)
	resp, err := client.Do(req)
	if err != nil {
		t.Fatalf("401 probe request failed: %v", err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("expected 401 propagated from upstream, got %d", resp.StatusCode)
	}

	// Next request MUST hit /token again because RAM token was invalidated.
	runBurst(1)
	if got := tokenCalls.Load(); got != 3 {
		t.Fatalf("expected immediate refresh after upstream 401 (total 3), got %d", got)
	}
	tokenAfter401, _ := lastSeenToken.Load().(string)
	if tokenAfter401 == tokenBefore401 {
		t.Fatal("expected fresh access token after 401 invalidation")
	}
}

func TestProxyUnbufferedSSEStreaming(t *testing.T) {
	chunk1Received := make(chan struct{})

	proxySrv, _, _, _, _, localSecret := setupTestProxyFixture(t, func(w http.ResponseWriter, r *http.Request) {
		flusher, ok := w.(http.Flusher)
		if !ok {
			http.Error(w, "no flusher", http.StatusInternalServerError)
			return
		}
		w.Header().Set("Content-Type", "text/event-stream")
		w.Header().Set("Cache-Control", "no-cache")
		w.WriteHeader(http.StatusOK)

		_, _ = fmt.Fprint(w, "data: {\"delta\":\"chunk1\"}\n\n")
		flusher.Flush()

		// Block until client confirms it received chunk1 BEFORE upstream sends chunk2.
		// If the proxy buffered responses, this would deadlock and time out!
		select {
		case <-chunk1Received:
		case <-time.After(3 * time.Second):
			return
		}

		_, _ = fmt.Fprint(w, "data: {\"delta\":\"chunk2\"}\n\n")
		flusher.Flush()
	})

	req, _ := http.NewRequest(http.MethodPost, proxySrv.URL+"/v1beta/models/gemini-4-hydrogen:streamGenerateContent?alt=sse", strings.NewReader("{}"))
	req.Header.Set(LocalSecretHeaderName, localSecret)
	resp, err := proxySrv.Client().Do(req)
	if err != nil {
		t.Fatalf("SSE request failed: %v", err)
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 SSE, got %d", resp.StatusCode)
	}
	reader := bufio.NewReader(resp.Body)
	line1, err := reader.ReadString('\n')
	if err != nil {
		t.Fatalf("read SSE chunk1 failed: %v", err)
	}
	if !strings.Contains(line1, "chunk1") {
		t.Fatalf("unexpected chunk1: %q", line1)
	}
	_, _ = reader.ReadString('\n') // blank SSE separator line

	// Unblock upstream to send chunk2 now that chunk1 was delivered live.
	close(chunk1Received)

	line2, err := reader.ReadString('\n')
	if err != nil {
		t.Fatalf("read SSE chunk2 failed: %v", err)
	}
	if !strings.Contains(line2, "chunk2") {
		t.Fatalf("unexpected chunk2: %q", line2)
	}
}

func TestBootstrapEnrollmentWireContract(t *testing.T) {
	priv, err := GenerateP256KeyPair()
	if err != nil {
		t.Fatalf("GenerateP256KeyPair: %v", err)
	}
	pubJWK, _ := PublicJWKFromKey(&priv.PublicKey)
	jkt, _ := ComputeJWKThumbprint(pubJWK)

	var srv *httptest.Server
	srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/agy-broker/device/complete-bootstrap" || r.Method != http.MethodPost {
			http.Error(w, "not found", http.StatusNotFound)
			return
		}
		if _, err := VerifyDPoPProof(r.Header.Get("DPoP"), http.MethodPost, srv.URL+"/agy-broker/device/complete-bootstrap", jkt, "", time.Now().UTC()); err != nil {
			http.Error(w, "bad dpop: "+err.Error(), http.StatusUnauthorized)
			return
		}
		var body deviceCompleteBootstrapRequest
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			http.Error(w, "bad json", http.StatusBadRequest)
			return
		}
		if body.BootstrapCode != "BOOT-12345678" || body.PublicJWK.Kty != "EC" || body.PublicJWK.Crv != "P-256" {
			http.Error(w, "unexpected body", http.StatusBadRequest)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(deviceCompleteResponse{
			DeviceID:     "dev-bootstrap-1",
			AccessToken:  makeFakeBrokerJWT(time.Now().Add(15*time.Minute), 1),
			RefreshToken: "rt-bootstrap-1",
			ExpiresIn:    900,
			GatewayURL:   "https://gateway.example.com",
			UserEmail:    "citizen@thaid.example",
			TeamName:     "Cohort-A",
		})
	}))
	defer srv.Close()

	res, err := completeBootstrapEnrollment(context.Background(), srv.Client(), srv.URL+"/agy-broker", priv, deviceCompleteBootstrapRequest{
		BootstrapCode: "BOOT-12345678",
		DeviceName:    "laptop-1",
		OS:            "darwin",
		Arch:          "arm64",
		ClientVersion: "1.0.0",
		PublicJWK:     pubJWK,
	})
	if err != nil {
		t.Fatalf("completeBootstrapEnrollment failed: %v", err)
	}
	if res.DeviceID != "dev-bootstrap-1" || res.UserEmail != "citizen@thaid.example" || res.TeamName != "Cohort-A" {
		t.Fatalf("unexpected bootstrap response: %+v", res)
	}
}

func TestInteractiveDeviceEnrollmentWireContract(t *testing.T) {
	priv, err := GenerateP256KeyPair()
	if err != nil {
		t.Fatalf("GenerateP256KeyPair: %v", err)
	}
	pubJWK, _ := PublicJWKFromKey(&priv.PublicKey)
	jkt, _ := ComputeJWKThumbprint(pubJWK)

	var savedChallenge string
	var pollCount atomic.Int32
	var srv *httptest.Server
	srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/v1/broker/device/start":
			var req deviceStartRequest
			_ = json.NewDecoder(r.Body).Decode(&req)
			savedChallenge = req.CodeChallenge
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(deviceStartResponse{
				EnrollmentID:    "enr-1",
				UserCode:        "ABCD-EFGH",
				VerificationURL: srv.URL + "/device?code=ABCD-EFGH",
				ExpiresAt:       time.Now().Add(5 * time.Minute).UTC().Format(time.RFC3339),
			})
		case "/api/v1/broker/device/poll":
			if r.URL.Query().Get("enrollmentId") != "enr-1" {
				http.Error(w, "bad enrollmentId", http.StatusBadRequest)
				return
			}
			w.Header().Set("Content-Type", "application/json")
			if pollCount.Add(1) == 1 {
				_ = json.NewEncoder(w).Encode(devicePollResponse{
					Status:       "approved",
					ExchangeCode: "exch-secret-code-123",
				})
				return
			}
		case "/api/v1/broker/device/complete":
			if _, err := VerifyDPoPProof(r.Header.Get("DPoP"), http.MethodPost, srv.URL+"/api/v1/broker/device/complete", jkt, "", time.Now().UTC()); err != nil {
				http.Error(w, "bad dpop: "+err.Error(), http.StatusUnauthorized)
				return
			}
			var req deviceCompleteRequest
			_ = json.NewDecoder(r.Body).Decode(&req)
			if req.EnrollmentID != "enr-1" || req.ExchangeCode != "exch-secret-code-123" {
				http.Error(w, "bad complete body", http.StatusBadRequest)
				return
			}
			// Verify PKCE S256
			if ComputeAccessTokenHash(req.CodeVerifier) != savedChallenge {
				http.Error(w, "PKCE mismatch", http.StatusUnauthorized)
				return
			}
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(deviceCompleteResponse{
				DeviceID:     "dev-interactive-1",
				AccessToken:  makeFakeBrokerJWT(time.Now().Add(15*time.Minute), 1),
				RefreshToken: "rt-interactive-1",
				ExpiresIn:    900,
				GatewayURL:   "https://gateway.example.com",
				UserEmail:    "bob@example.com",
			})
		default:
			http.Error(w, "not found", http.StatusNotFound)
		}
	}))
	defer srv.Close()

	// Ensure private key pointer matches type
	var _ *ecdsa.PrivateKey = priv
	res, err := runInteractiveDeviceEnrollment(context.Background(), srv.Client(), srv.URL+"/api/v1/broker", priv, pubJWK, "bob-laptop", true, nil, true)
	if err != nil {
		t.Fatalf("runInteractiveDeviceEnrollment failed: %v", err)
	}
	if res.DeviceID != "dev-interactive-1" || res.UserEmail != "bob@example.com" {
		t.Fatalf("unexpected interactive enrollment response: %+v", res)
	}
}

func TestProxyPermanentRefreshErrorMappingAnd60sBackoff(t *testing.T) {
	cases := []struct {
		code           string
		brokerStatus   int
		wantHTTPStatus int
		wantGRPCStatus string
	}{
		{code: "DEVICE_REVOKED", brokerStatus: http.StatusUnauthorized, wantHTTPStatus: http.StatusUnauthorized, wantGRPCStatus: "UNAUTHENTICATED"},
		{code: "TOKEN_REUSE_DETECTED", brokerStatus: http.StatusUnauthorized, wantHTTPStatus: http.StatusUnauthorized, wantGRPCStatus: "UNAUTHENTICATED"},
		{code: "COHORT_EXPIRED", brokerStatus: http.StatusForbidden, wantHTTPStatus: http.StatusForbidden, wantGRPCStatus: "PERMISSION_DENIED"},
		{code: "USER_INACTIVE", brokerStatus: http.StatusForbidden, wantHTTPStatus: http.StatusForbidden, wantGRPCStatus: "PERMISSION_DENIED"},
		{code: "BROKER_DISABLED", brokerStatus: http.StatusForbidden, wantHTTPStatus: http.StatusForbidden, wantGRPCStatus: "PERMISSION_DENIED"},
	}

	for _, tc := range cases {
		t.Run(tc.code, func(t *testing.T) {
			priv, _ := GenerateP256KeyPair()
			pkcs8, _ := EncodePrivateKeyPKCS8Base64(priv)
			clock := &testClock{now: time.Unix(1760000000, 0).UTC()}
			var brokerHits atomic.Int32
			var recoverNow atomic.Bool

			upstreamSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				w.WriteHeader(http.StatusOK)
				_, _ = w.Write([]byte(`{"recovered":true}`))
			}))
			defer upstreamSrv.Close()

			brokerSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				brokerHits.Add(1)
				w.Header().Set("Content-Type", "application/json")
				if recoverNow.Load() {
					tok := makeFakeBrokerJWT(clock.Now().Add(15*time.Minute), 99)
					_ = json.NewEncoder(w).Encode(TokenRefreshResponse{
						DeviceID:     "dev-backoff-1",
						AccessToken:  tok,
						RefreshToken: "rt-recovered",
						ExpiresIn:    900,
						GatewayURL:   upstreamSrv.URL,
					})
					return
				}
				w.WriteHeader(tc.brokerStatus)
				_ = json.NewEncoder(w).Encode(map[string]string{
					"error": "broker rejected",
					"code":  tc.code,
				})
			}))
			defer brokerSrv.Close()

			const portalURL = "https://portal.agency.go.th"
			const localSecret = "backoff-local-secret"
			creds := &StoredCredentials{
				DevicePrivateKeyPKCS8: pkcs8,
				DeviceID:              "dev-backoff-1",
				RefreshToken:          "rt-initial",
				ControlPlaneURL:       portalURL,
				BrokerURL:             brokerSrv.URL + "/agy-broker",
				GatewayURL:            upstreamSrv.URL,
				UserEmail:             "alice@agency.go.th",
				LocalSecret:           localSecret,
				Port:                  8787,
			}
			tm, err := NewTokenManager(NewMemorySecretStore(creds), creds, brokerSrv.Client())
			if err != nil {
				t.Fatalf("NewTokenManager: %v", err)
			}
			tm.nowFn = clock.Now

			proxySrv := httptest.NewServer(NewLoopbackProxy(tm, upstreamSrv.Client()))
			defer proxySrv.Close()

			doInference := func() (*http.Response, []byte) {
				req, _ := http.NewRequest(http.MethodPost, proxySrv.URL+"/v1beta/models/gemini-4-hydrogen:generateContent", strings.NewReader("{}"))
				req.Header.Set(LocalSecretHeaderName, localSecret)
				resp, err := proxySrv.Client().Do(req)
				if err != nil {
					t.Fatalf("proxy request failed: %v", err)
				}
				body, _ := io.ReadAll(resp.Body)
				resp.Body.Close()
				return resp, body
			}

			// 1. First call hits broker -> returns 401/403 (NOT 502) with Google-style JSON + portal URL
			resp, body := doInference()
			if resp.StatusCode != tc.wantHTTPStatus {
				t.Fatalf("expected HTTP %d for %s, got %d: %s", tc.wantHTTPStatus, tc.code, resp.StatusCode, string(body))
			}
			var gErr struct {
				Error struct {
					Code    int    `json:"code"`
					Message string `json:"message"`
					Status  string `json:"status"`
					Details []struct {
						Reason   string            `json:"reason"`
						Metadata map[string]string `json:"metadata"`
					} `json:"details"`
				} `json:"error"`
			}
			if err := json.Unmarshal(body, &gErr); err != nil {
				t.Fatalf("parse Google-style error JSON: %v\nbody=%s", err, string(body))
			}
			if gErr.Error.Code != tc.wantHTTPStatus || gErr.Error.Status != tc.wantGRPCStatus {
				t.Fatalf("unexpected Google error code/status: %+v", gErr.Error)
			}
			if !strings.Contains(gErr.Error.Message, portalURL) {
				t.Errorf("error message must include Control Plane portal URL %q, got: %q", portalURL, gErr.Error.Message)
			}
			if len(gErr.Error.Details) == 0 || gErr.Error.Details[0].Reason != tc.code || gErr.Error.Details[0].Metadata["controlPlaneUrl"] != portalURL {
				t.Errorf("unexpected error details: %+v", gErr.Error.Details)
			}

			// 2. Authenticated /_agy_connect/health exposes lastErrorCode & lastErrorMessage with zero secret leakage
			hReq, _ := http.NewRequest(http.MethodGet, proxySrv.URL+"/_agy_connect/health", nil)
			hReq.Header.Set(LocalSecretHeaderName, localSecret)
			hResp, err := proxySrv.Client().Do(hReq)
			if err != nil {
				t.Fatalf("health GET: %v", err)
			}
			hBody, _ := io.ReadAll(hResp.Body)
			hResp.Body.Close()
			if strings.Contains(string(hBody), localSecret) || strings.Contains(string(hBody), "rt-") {
				t.Fatalf("health leaked secret material: %s", string(hBody))
			}
			var health HealthResponse
			if err := json.Unmarshal(hBody, &health); err != nil {
				t.Fatalf("parse health: %v", err)
			}
			if health.LastErrorCode != tc.code || !strings.Contains(health.LastErrorMessage, portalURL) {
				t.Fatalf("expected lastErrorCode=%s & message on health, got %+v", tc.code, health)
			}

			// 3. Repeated calls within 60s MUST be served from permanent-error backoff cache (zero extra broker hits)
			clock.Advance(30 * time.Second)
			for i := 0; i < 4; i++ {
				r2, _ := doInference()
				if r2.StatusCode != tc.wantHTTPStatus {
					t.Fatalf("expected cached HTTP %d during backoff, got %d", tc.wantHTTPStatus, r2.StatusCode)
				}
			}
			if got := brokerHits.Load(); got != 1 {
				t.Fatalf("expected exactly 1 broker hit during 60s backoff, got %d", got)
			}

			// 4. Advance clock past 60s -> broker is retried, recovers, and health clears lastError*
			recoverNow.Store(true)
			clock.Advance(31 * time.Second)
			r3, _ := doInference()
			if r3.StatusCode != http.StatusOK {
				t.Fatalf("expected HTTP 200 after backoff expiry and recovery, got %d", r3.StatusCode)
			}
			if got := brokerHits.Load(); got != 2 {
				t.Fatalf("expected 2nd broker hit after 60s backoff expired, got %d", got)
			}

			hReq2, _ := http.NewRequest(http.MethodGet, proxySrv.URL+"/_agy_connect/health", nil)
			hReq2.Header.Set(LocalSecretHeaderName, localSecret)
			hResp2, _ := proxySrv.Client().Do(hReq2)
			var health2 HealthResponse
			_ = json.NewDecoder(hResp2.Body).Decode(&health2)
			hResp2.Body.Close()
			if health2.LastErrorCode != "" || health2.LastErrorMessage != "" {
				t.Fatalf("expected lastError cleared on recovery, got %+v", health2)
			}
		})
	}
}

func TestLiveAllowedModelsSyncOnRefreshAndEnrollmentPreservesBackup(t *testing.T) {
	home := t.TempDir()
	cfgMgr := &ConfigManager{
		HomeDir:       home,
		ShellProfiles: []string{filepath.Join(home, ".bashrc")},
		GOOS:          "linux",
	}

	origUserCfg := "{\n  \"theme\": \"solarized-light\",\n  \"mcpServers\": {\"git\": {\"command\": \"uvx\"}}\n}\n"
	if err := writeFileAtomic(cfgMgr.GeminiConfigPath(), []byte(origUserCfg), 0o600, 0o700); err != nil {
		t.Fatalf("seed original config.json: %v", err)
	}

	// 1. Apply initial config with initial allowedModels (e.g. from deviceCompleteResponse)
	if err := cfgMgr.ApplyConfig(ApplyConfigOptions{
		Port:        18787,
		LocalSecret: "sync-secret-1",
		NoOtel:      true,
		AllowedModels: []AllowedModelEntry{
			{ModelID: "gemini-4-hydrogen", DisplayName: "Hydrogen Pilot", Provider: "google", SupportsThinking: true},
		},
	}); err != nil {
		t.Fatalf("ApplyConfig: %v", err)
	}

	// Verify initial models.list has 1 model
	readModelIDs := func() []string {
		raw, err := os.ReadFile(cfgMgr.GeminiConfigPath())
		if err != nil {
			t.Fatalf("read config.json: %v", err)
		}
		var obj map[string]any
		if err := json.Unmarshal(raw, &obj); err != nil {
			t.Fatalf("parse config.json: %v", err)
		}
		if obj["theme"] != "solarized-light" {
			t.Fatalf("unrelated user theme lost: %v", obj["theme"])
		}
		modelsObj, _ := obj["models"].(map[string]any)
		list, _ := modelsObj["list"].([]any)
		var ids []string
		for _, item := range list {
			m, _ := item.(map[string]any)
			if id, ok := m["modelId"].(string); ok {
				ids = append(ids, id)
			}
		}
		return ids
	}

	wantInitial := []string{
		"gemini-4-hydrogen-low",
		"gemini-4-hydrogen-medium",
		"gemini-4-hydrogen-high",
		"gemini-4-hydrogen-xhigh",
	}
	if got := readModelIDs(); strings.Join(got, ",") != strings.Join(wantInitial, ",") {
		t.Fatalf("expected initial expanded allowed model variants %v, got %v", wantInitial, got)
	}

	// 2. Simulate live /token refresh returning updated allowedModels
	priv, _ := GenerateP256KeyPair()
	pkcs8, _ := EncodePrivateKeyPKCS8Base64(priv)
	clock := &testClock{now: time.Unix(1760000000, 0).UTC()}

	brokerSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(TokenRefreshResponse{
			DeviceID:     "dev-sync-1",
			AccessToken:  makeFakeBrokerJWT(clock.Now().Add(15*time.Minute), 1),
			RefreshToken: "rt-sync-2",
			ExpiresIn:    900,
			GatewayURL:   "https://gw.example.com",
			AllowedModels: []AllowedModelEntry{
				{ModelID: "gemini-4-hydrogen", DisplayName: "Gemini 4 Hydrogen", Provider: "google", SupportsThinking: true},
				{ModelID: "gemini-4-neon", DisplayName: "Gemini 4 Neon", Provider: "google", SupportsThinking: true},
			},
		})
	}))
	defer brokerSrv.Close()

	creds := &StoredCredentials{
		DevicePrivateKeyPKCS8: pkcs8,
		DeviceID:              "dev-sync-1",
		RefreshToken:          "rt-sync-1",
		BrokerURL:             brokerSrv.URL + "/agy-broker",
		GatewayURL:            "https://gw.example.com",
		UserEmail:             "sync@example.com",
		LocalSecret:           "sync-secret-1",
		Port:                  18787,
	}
	tm, err := NewTokenManager(NewMemorySecretStore(creds), creds, brokerSrv.Client())
	if err != nil {
		t.Fatalf("NewTokenManager: %v", err)
	}
	tm.nowFn = clock.Now
	tm.SetConfigManager(cfgMgr)

	if _, err := tm.GetToken(context.Background()); err != nil {
		t.Fatalf("GetToken: %v", err)
	}

	wantSynced := []string{
		"gemini-4-hydrogen-low",
		"gemini-4-hydrogen-medium",
		"gemini-4-hydrogen-high",
		"gemini-4-hydrogen-xhigh",
		"gemini-4-neon-low",
		"gemini-4-neon-medium",
		"gemini-4-neon-high",
		"gemini-4-neon-xhigh",
	}
	gotIDs := readModelIDs()
	if strings.Join(gotIDs, ",") != strings.Join(wantSynced, ",") {
		t.Fatalf("expected live synced expanded models %v, got %v", wantSynced, gotIDs)
	}

	// 3. Verify pre-install backup manifest is STILL exact original pre-install config, and Revert restores it cleanly!
	backupRaw, err := os.ReadFile(cfgMgr.BackupConfigPath())
	if err != nil {
		t.Fatalf("read backup: %v", err)
	}
	if string(backupRaw) != origUserCfg {
		t.Fatalf("model sync altered pre-install backup!\ngot:\n%s\nwant:\n%s", string(backupRaw), origUserCfg)
	}

	if _, err := cfgMgr.Revert(); err != nil {
		t.Fatalf("Revert after model sync: %v", err)
	}
	revertedRaw, err := os.ReadFile(cfgMgr.GeminiConfigPath())
	if err != nil {
		t.Fatalf("read reverted config: %v", err)
	}
	if string(revertedRaw) != origUserCfg {
		t.Fatalf("expected exact original config restored after sync+revert:\ngot:\n%s\nwant:\n%s", string(revertedRaw), origUserCfg)
	}
}

func TestProxyClientVersionBareOTLPRewriteUAAndAttribution(t *testing.T) {
	clearAttributionCIEnv(t)
	clearAttributionCache()
	t.Cleanup(clearAttributionCache)

	// Prepare a fake git repo + .agy-project directory for attribution discovery.
	repoDir := t.TempDir()
	if err := os.MkdirAll(filepath.Join(repoDir, ".git"), 0o755); err != nil {
		t.Fatalf("mkdir .git: %v", err)
	}
	if err := os.WriteFile(filepath.Join(repoDir, ".git", "config"), []byte("[remote \"origin\"]\n\turl = git@github.com:acme-org/telemetry-app.git\n"), 0o644); err != nil {
		t.Fatalf("write .git/config: %v", err)
	}
	if err := os.WriteFile(filepath.Join(repoDir, ".agy-project"), []byte("team:obs-v1\n"), 0o644); err != nil {
		t.Fatalf("write .agy-project: %v", err)
	}

	priv, err := GenerateP256KeyPair()
	if err != nil {
		t.Fatalf("GenerateP256KeyPair: %v", err)
	}
	pkcs8, _ := EncodePrivateKeyPKCS8Base64(priv)
	pubJWK, _ := PublicJWKFromKey(&priv.PublicKey)
	deviceJKT, _ := ComputeJWKThumbprint(pubJWK)
	localSecret := "otlp-attr-local-secret"
	clock := &testClock{now: time.Date(2026, 12, 25, 1, 0, 0, 0, time.UTC)}

	type capturedReq struct {
		Path          string
		ClientVersion string
		UserAgent     string
		Repo          string
		Project       string
		Workflow      string
		Surface       string
	}
	var mu sync.Mutex
	var captured []capturedReq

	upstreamSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		auth := r.Header.Get("Authorization")
		tok := strings.TrimPrefix(auth, "Bearer ")
		expectedHTU := "http://" + r.Host + r.URL.Path
		if _, vErr := VerifyDPoPProof(r.Header.Get("DPoP"), r.Method, expectedHTU, deviceJKT, tok, clock.Now()); vErr != nil {
			http.Error(w, "dpop verify failed for "+expectedHTU+": "+vErr.Error(), http.StatusUnauthorized)
			return
		}
		mu.Lock()
		captured = append(captured, capturedReq{
			Path:          r.URL.Path,
			ClientVersion: r.Header.Get("X-AGY-Client-Version"),
			UserAgent:     r.Header.Get("User-Agent"),
			Repo:          r.Header.Get(AttributionRepoHeader),
			Project:       r.Header.Get(AttributionProjectHeader),
			Workflow:      r.Header.Get(AttributionWorkflowHeader),
			Surface:       r.Header.Get(AttributionClientSurfaceHeader),
		})
		mu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(`{"ok":true}`))
	}))
	t.Cleanup(upstreamSrv.Close)

	brokerSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(TokenRefreshResponse{
			DeviceID:     "dev-otlp-attr",
			AccessToken:  makeFakeBrokerJWT(clock.Now().Add(15*time.Minute), 1),
			RefreshToken: "rt-rot-1",
			ExpiresIn:    900,
			GatewayURL:   upstreamSrv.URL,
		})
	}))
	t.Cleanup(brokerSrv.Close)

	creds := &StoredCredentials{
		DevicePrivateKeyPKCS8: pkcs8,
		DeviceID:              "dev-otlp-attr",
		RefreshToken:          "rt-init",
		BrokerURL:             brokerSrv.URL + "/agy-broker",
		GatewayURL:            upstreamSrv.URL,
		UserEmail:             "telemetry@example.com",
		LocalSecret:           localSecret,
		Port:                  8787,
	}
	tm, err := NewTokenManager(NewMemorySecretStore(creds), creds, brokerSrv.Client())
	if err != nil {
		t.Fatalf("NewTokenManager: %v", err)
	}
	tm.nowFn = clock.Now

	proxy := NewLoopbackProxy(tm, upstreamSrv.Client())
	proxy.SetWorkDir(repoDir)
	proxySrv := httptest.NewServer(proxy)
	t.Cleanup(proxySrv.Close)
	client := proxySrv.Client()

	// Verify bare OTLP paths are excluded directly in isTrackableInferenceCall.
	for _, p := range []string{"v1/logs", "v1/traces", "v1/metrics", "agy-otel/v1/logs", "agy-otel/v1/traces"} {
		if isTrackableInferenceCall(http.MethodPost, p, nil) {
			t.Fatalf("expected isTrackableInferenceCall(POST, %q) == false", p)
		}
	}

	// 1. Bare /v1/logs, /v1/traces, /v1/metrics are rewritten to /agy-otel/v1/* BEFORE DPoP htu!
	//    Generic User-Agent gets agy-connect/<Version> (antigravity-otlp) appended.
	for _, barePath := range []string{"/v1/logs", "/v1/traces", "/v1/metrics"} {
		req, _ := http.NewRequest(http.MethodPost, proxySrv.URL+barePath, strings.NewReader(`{"resourceLogs":[]}`))
		req.Header.Set(LocalSecretHeaderName, localSecret)
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("User-Agent", "otel-sdk/1.0")
		resp, err := client.Do(req)
		if err != nil {
			t.Fatalf("request %s failed: %v", barePath, err)
		}
		body, _ := io.ReadAll(resp.Body)
		resp.Body.Close()
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("expected HTTP 200 on bare %s, got %d: %s", barePath, resp.StatusCode, string(body))
		}
	}

	// 2. /agy-otel/v1/logs with an existing Antigravity UA indicator keeps UA untouched,
	//    and caller-supplied X-AGY-Repo / X-AGY-Workflow are NOT overwritten.
	req, _ := http.NewRequest(http.MethodPost, proxySrv.URL+"/agy-otel/v1/logs", strings.NewReader(`{"resourceLogs":[]}`))
	req.Header.Set(LocalSecretHeaderName, localSecret)
	req.Header.Set("User-Agent", "antigravity-ide/2.1.0")
	req.Header.Set(AttributionRepoHeader, "custom-org/caller-repo")
	req.Header.Set(AttributionWorkflowHeader, "ci_agent")
	resp, err := client.Do(req)
	if err != nil {
		t.Fatalf("explicit /agy-otel/v1/logs failed: %v", err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("expected HTTP 200, got %d", resp.StatusCode)
	}

	// 3. Regular inference call with NoAttribution=true omits attribution headers while keeping X-AGY-Client-Version.
	proxy.SetNoAttribution(true)
	req, _ = http.NewRequest(http.MethodPost, proxySrv.URL+"/v1beta/models/gemini-4-hydrogen:generateContent", strings.NewReader(`{}`))
	req.Header.Set(LocalSecretHeaderName, localSecret)
	resp, err = client.Do(req)
	if err != nil {
		t.Fatalf("inference call with NoAttribution=true failed: %v", err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("expected HTTP 200, got %d", resp.StatusCode)
	}

	mu.Lock()
	defer mu.Unlock()
	if len(captured) != 5 {
		t.Fatalf("expected 5 upstream requests, got %d", len(captured))
	}
	wantPaths := []string{"/agy-otel/v1/logs", "/agy-otel/v1/traces", "/agy-otel/v1/metrics", "/agy-otel/v1/logs", "/v1beta/models/gemini-4-hydrogen:generateContent"}
	for i, wantPath := range wantPaths {
		if captured[i].Path != wantPath {
			t.Errorf("req[%d].Path = %q, want %q", i, captured[i].Path, wantPath)
		}
		if captured[i].ClientVersion != Version {
			t.Errorf("req[%d].ClientVersion = %q, want %q", i, captured[i].ClientVersion, Version)
		}
	}
	wantSuffix := fmt.Sprintf("agy-connect/%s (antigravity-otlp)", Version)
	if captured[0].UserAgent != "otel-sdk/1.0 "+wantSuffix {
		t.Errorf("expected OTLP User-Agent suffix appended, got %q", captured[0].UserAgent)
	}
	if captured[0].Repo != "acme-org/telemetry-app" || captured[0].Project != "team:obs-v1" || captured[0].Workflow != "interactive_ide" || captured[0].Surface != "agy-cli" {
		t.Errorf("unexpected default attribution headers on req[0]: %+v", captured[0])
	}
	if captured[3].UserAgent != "antigravity-ide/2.1.0" {
		t.Errorf("existing Antigravity UA should be preserved untouched, got %q", captured[3].UserAgent)
	}
	if captured[3].Repo != "custom-org/caller-repo" || captured[3].Workflow != "ci_agent" {
		t.Errorf("caller-supplied attribution headers must not be overwritten: %+v", captured[3])
	}
	if captured[4].Repo != "" || captured[4].Project != "" || captured[4].Workflow != "" || captured[4].Surface != "" {
		t.Errorf("expected no attribution headers when NoAttribution=true, got %+v", captured[4])
	}

	// 4. Verify local status (/health and /usage) tracks otlpForwardedCount=4, lastOtlpSuccessAt set,
	//    and OTLP requests did NOT inflate inference RequestCount (only 1 inference call).
	hReq, _ := http.NewRequest(http.MethodGet, proxySrv.URL+"/_agy_connect/health", nil)
	hReq.Header.Set(LocalSecretHeaderName, localSecret)
	hResp, err := client.Do(hReq)
	if err != nil {
		t.Fatalf("GET health: %v", err)
	}
	var health HealthResponse
	_ = json.NewDecoder(hResp.Body).Decode(&health)
	hResp.Body.Close()
	if health.OtlpForwardedCount != 4 || health.LastOtlpSuccessAt == "" {
		t.Fatalf("expected health otlpForwardedCount=4 and lastOtlpSuccessAt set, got %+v", health)
	}

	uReq, _ := http.NewRequest(http.MethodGet, proxySrv.URL+"/_agy_connect/usage", nil)
	uReq.Header.Set(LocalSecretHeaderName, localSecret)
	uResp, err := client.Do(uReq)
	if err != nil {
		t.Fatalf("GET usage: %v", err)
	}
	var usageSnap LocalUsageResponse
	_ = json.NewDecoder(uResp.Body).Decode(&usageSnap)
	uResp.Body.Close()
	if usageSnap.LocalSession.RequestCount != 1 {
		t.Fatalf("expected inference RequestCount=1 (OTLP excluded), got %d", usageSnap.LocalSession.RequestCount)
	}
	if usageSnap.LocalSession.OtlpForwardedCount != 4 || usageSnap.LocalSession.LastOtlpSuccessAt == nil || *usageSnap.LocalSession.LastOtlpSuccessAt == "" {
		t.Fatalf("expected usage otlpForwardedCount=4 and lastOtlpSuccessAt set, got %+v", usageSnap.LocalSession)
	}
}

func TestRewriteBareOTLPPath_TrailingSlashAndCaseParity(t *testing.T) {
	cases := map[string]string{
		"v1/logs":             "agy-otel/v1/logs",
		"v1/logs/":            "agy-otel/v1/logs",
		"V1/TRACES/":          "agy-otel/v1/traces",
		"v1/metrics/":         "agy-otel/v1/metrics",
		"agy-otel/v1/metrics": "agy-otel/v1/metrics",
		"v1/chat/completions": "v1/chat/completions",
	}
	for in, want := range cases {
		if got := rewriteBareOTLPPath(in); got != want {
			t.Errorf("rewriteBareOTLPPath(%q) = %q, want %q", in, got, want)
		}
	}
	for _, p := range []string{"v1/logs/", "V1/METRICS/", "/agy-otel/v1/traces/"} {
		if !isOTLPTelemetryPath(p) {
			t.Errorf("expected isOTLPTelemetryPath(%q) = true", p)
		}
	}
}
