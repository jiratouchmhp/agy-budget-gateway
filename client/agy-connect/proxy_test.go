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
	if resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("expected 401 when X-AGY-Local-Secret missing, got %d", resp.StatusCode)
	}

	req, _ = http.NewRequest(http.MethodPost, proxySrv.URL+"/v1beta/models/g:generateContent", strings.NewReader("{}"))
	req.Header.Set(LocalSecretHeaderName, "wrong-secret")
	resp, err = client.Do(req)
	if err != nil {
		t.Fatalf("wrong secret request error: %v", err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("expected 401 when X-AGY-Local-Secret wrong, got %d", resp.StatusCode)
	}

	// 6. Health endpoint works on loopback without secret and leaks ZERO secrets
	resp, err = client.Get(proxySrv.URL + "/_agy_connect/health")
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
	if health.Status != "ok" || health.DeviceID != "dev-001" || health.UserEmail != "alice@example.com" {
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

	proxySrv, tokenCalls, clock, _, _, localSecret := setupTestProxyFixture(t, func(w http.ResponseWriter, r *http.Request) {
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

	// 3. Advance clock by 35s (1m55s remaining < 2m threshold) -> 20 concurrent requests trigger EXACTLY ONE refresh!
	clock.Advance(35 * time.Second)
	runBurst(20)
	if got := tokenCalls.Load(); got != 2 {
		t.Fatalf("expected exactly 1 pre-expiry single-flight refresh (total 2), got %d", got)
	}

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
	res, err := runInteractiveDeviceEnrollment(context.Background(), srv.Client(), srv.URL+"/api/v1/broker", priv, pubJWK, "bob-laptop", true)
	if err != nil {
		t.Fatalf("runInteractiveDeviceEnrollment failed: %v", err)
	}
	if res.DeviceID != "dev-interactive-1" || res.UserEmail != "bob@example.com" {
		t.Fatalf("unexpected interactive enrollment response: %+v", res)
	}
}
