package main

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func sampleBrokerPersonalUsage() *BrokerPersonalUsageResponse {
	return &BrokerPersonalUsageResponse{
		User: BrokerUsageUser{
			UserID:      "usr-alice-1",
			Email:       "alice@example.com",
			DisplayName: "Alice Engineer",
			TeamName:    "Platform Core",
			BUName:      "Engineering",
			OrgName:     "Acme Corp",
			Role:        "developer",
		},
		Currency: BrokerUsageCurrency{
			Code:              "USD",
			ExchangeRateToUsd: 1,
		},
		Limits: BrokerUsageLimits{
			Daily: &BrokerUsageLimitScope{
				Scope:          "user_daily",
				Label:          "Daily Personal",
				SpendUsd:       0.42,
				LimitUsd:       floatPtr(25),
				Uncapped:       false,
				UtilizationPct: 1.7,
				RemainingPct:   98.3,
				Status:         "healthy",
				ResetAtIso:     "2026-12-19T00:00:00.000Z",
				DowngradePct:   90,
				HardStopPct:    100,
			},
			Monthly: &BrokerUsageLimitScope{
				Scope:          "user_monthly",
				Label:          "Monthly Personal",
				SpendUsd:       2.27,
				LimitUsd:       floatPtr(200),
				Uncapped:       false,
				UtilizationPct: 1.1,
				RemainingPct:   98.9,
				Status:         "healthy",
				ResetAtIso:     "2027-01-01T00:00:00.000Z",
				DowngradePct:   90,
				HardStopPct:    100,
			},
			TeamMonthly: &BrokerUsageLimitScope{
				Scope:          "team_monthly",
				Label:          "Team Pool",
				SpendUsd:       380,
				LimitUsd:       floatPtr(1000),
				Uncapped:       false,
				UtilizationPct: 38.0,
				RemainingPct:   62.0,
				Status:         "healthy",
				ResetAtIso:     "2027-01-01T00:00:00.000Z",
				DowngradePct:   90,
				HardStopPct:    100,
			},
			BUMonthly: &BrokerUsageLimitScope{
				Scope:          "bu_monthly",
				Label:          "BU Pool",
				SpendUsd:       4120,
				LimitUsd:       floatPtr(5000),
				Uncapped:       false,
				UtilizationPct: 82.4,
				RemainingPct:   17.6,
				Status:         "warning",
				ResetAtIso:     "2027-01-01T00:00:00.000Z",
				DowngradePct:   90,
				HardStopPct:    100,
			},
		},
		Windows: BrokerUsageWindows{
			Today: BrokerUsageWindow{
				TotalTokens:       120000,
				InputTokens:       50000,
				CachedInputTokens: 45000,
				OutputTokens:      20000,
				ThinkingTokens:    5000,
				SpendUsd:          0.42,
				CacheSavedUsd:     0.12,
				CacheHitRatePct:   47.4,
				RequestCount:      12,
				AvgTokensPerSec:   68.5,
			},
			Month: BrokerUsageWindow{
				TotalTokens:       1284160,
				InputTokens:       340000,
				CachedInputTokens: 780000,
				OutputTokens:      124160,
				ThinkingTokens:    40000,
				SpendUsd:          2.27,
				CacheSavedUsd:     1.15,
				CacheHitRatePct:   69.6,
				RequestCount:      178,
				AvgTokensPerSec:   71.2,
			},
			Rolling14d: BrokerUsageWindow{
				TotalTokens:       980000,
				InputTokens:       260000,
				CachedInputTokens: 590000,
				OutputTokens:      100000,
				ThinkingTokens:    30000,
				SpendUsd:          1.84,
				CacheSavedUsd:     0.91,
				CacheHitRatePct:   69.4,
				RequestCount:      134,
				AvgTokensPerSec:   70.1,
			},
		},
		DailyBurn14d: []BrokerDailyBurnPoint{
			{Date: "2026-12-05", SpendUsd: 0.12, TotalTokens: 42000, Requests: 5},
			{Date: "2026-12-06", SpendUsd: 0.08, TotalTokens: 31000, Requests: 4},
			{Date: "2026-12-07", SpendUsd: 0.25, TotalTokens: 89000, Requests: 11},
			{Date: "2026-12-08", SpendUsd: 0.41, TotalTokens: 145000, Requests: 16},
			{Date: "2026-12-09", SpendUsd: 0.19, TotalTokens: 67000, Requests: 8},
			{Date: "2026-12-10", SpendUsd: 0.05, TotalTokens: 18000, Requests: 2},
			{Date: "2026-12-11", SpendUsd: 0.33, TotalTokens: 115000, Requests: 14},
			{Date: "2026-12-12", SpendUsd: 0.52, TotalTokens: 182000, Requests: 22},
			{Date: "2026-12-13", SpendUsd: 0.29, TotalTokens: 98000, Requests: 10},
			{Date: "2026-12-14", SpendUsd: 0.14, TotalTokens: 51000, Requests: 6},
			{Date: "2026-12-15", SpendUsd: 0.37, TotalTokens: 132000, Requests: 15},
			{Date: "2026-12-16", SpendUsd: 0.44, TotalTokens: 154000, Requests: 18},
			{Date: "2026-12-17", SpendUsd: 0.31, TotalTokens: 108000, Requests: 12},
			{Date: "2026-12-18", SpendUsd: 0.42, TotalTokens: 120000, Requests: 12},
		},
		TopModels: []BrokerTopModel{
			{ModelID: "gemini-4-hydrogen", DisplayName: "Gemini 4 Hydrogen", Provider: "google", SpendUsd: 0.98, TotalTokens: 760000, Requests: 96, SpendSharePct: 43.2},
			{ModelID: "gemini-4-neon", DisplayName: "Gemini 4 Neon", Provider: "google", SpendUsd: 0.86, TotalTokens: 390000, Requests: 54, SpendSharePct: 37.9},
			{ModelID: "gemini-4-carbon", DisplayName: "Gemini 4 Carbon", Provider: "google", SpendUsd: 0.43, TotalTokens: 134160, Requests: 28, SpendSharePct: 18.9},
		},
		TopTools: []BrokerTopTool{
			{ToolName: "read_file", Category: "file", Invocations: 42, ErrorCount: 0},
			{ToolName: "run_command", Category: "shell", Invocations: 19, ErrorCount: 1},
			{ToolName: "edit_file", Category: "file", Invocations: 15, ErrorCount: 0},
		},
		RecentRequests: []BrokerRecentRequest{
			{
				RequestID:         "req-cloud-1",
				Timestamp:         "2026-12-18T04:12:00.000Z",
				RequestedModel:    "gemini-4-neon",
				ServedModel:       "gemini-4-hydrogen",
				BudgetAction:      "downgraded",
				InputTokens:       4000,
				CachedInputTokens: 8000,
				OutputTokens:      1400,
				ThinkingTokens:    300,
				CostUsd:           0.0124,
				LatencyMs:         1420,
				TokensPerSec:      48.2,
				ClientSurface:     "antigravity-ide",
				TraceID:           "tr-abc-1",
			},
		},
		Devices: []BrokerEnrolledDevice{
			{DeviceID: "dev-001", DeviceName: "workstation-1", OS: "linux", Arch: "amd64", LastSeenAt: "2026-12-18T04:55:00.000Z", IsCurrentDevice: true},
		},
		Links: BrokerUsageLinks{
			PortalURL: "https://portal.example.com",
			TopUpURL:  "https://portal.example.com/?mode=portal&action=topup",
		},
		SyncedAt: "2026-12-18T05:00:00.000Z",
	}
}

func TestUsageEndpointAuthAndPassiveSSETap(t *testing.T) {
	const secretReplyMarker = "TOP_SECRET_MODEL_OUTPUT_BODY_NEVER_STORE"
	var callNum atomic.Int32
	var clockRef *testClock

	proxySrv, _, clock, _, _, localSecret := setupTestProxyFixture(t, func(w http.ResponseWriter, r *http.Request) {
		n := callNum.Add(1)
		switch {
		case strings.Contains(r.URL.Path, "streamGenerateContent"):
			w.Header().Set("Content-Type", "text/event-stream")
			w.Header().Set("X-AGY-Requested-Model", "gemini-4-neon")
			w.Header().Set("X-AGY-Served-Model", "gemini-4-hydrogen")
			w.Header().Set("X-AGY-Budget-Action", "downgraded")
			w.Header().Set("X-AGY-Triggered-Scope", "user_monthly")
			w.Header().Set("X-AGY-Request-Id", "req-genai-1")
			w.Header().Set("X-AGY-Trace-Id", "tr-genai-1")
			w.Header().Set("X-AGY-User-Spend-Usd", "2.2800")
			w.Header().Set("X-AGY-User-Limit-Usd", "200.00")
			w.Header().Set("X-AGY-User-Pct", "1.14")
			w.Header().Set("X-AGY-User-Daily-Spend-Usd", "0.4200")
			w.Header().Set("X-AGY-User-Daily-Pct", "1.7")
			w.WriteHeader(http.StatusOK)
			fl, _ := w.(http.Flusher)
			_, _ = fmt.Fprintf(w, "data: {\"candidates\":[{\"content\":{\"parts\":[{\"text\":\"%s\"}]}}]}\n\n", secretReplyMarker)
			if fl != nil {
				fl.Flush()
			}
			clockRef.Advance(2 * time.Second)
			_, _ = fmt.Fprint(w, "data: {\"usageMetadata\":{\"promptTokenCount\":12000,\"cachedContentTokenCount\":8000,\"candidatesTokenCount\":1400,\"thoughtsTokenCount\":300,\"totalTokenCount\":13700}}\n\n")
			if fl != nil {
				fl.Flush()
			}
		case strings.Contains(r.URL.Path, "chat/completions"):
			w.Header().Set("Content-Type", "application/json")
			w.Header().Set("X-AGY-Served-Model", "gemini-4-neon")
			w.Header().Set("X-AGY-Budget-Action", "allowed")
			w.Header().Set("X-AGY-User-Spend-Usd", "2.4000")
			w.Header().Set("X-AGY-User-Limit-Usd", "uncapped")
			w.WriteHeader(http.StatusOK)
			clockRef.Advance(1 * time.Second)
			_, _ = fmt.Fprintf(w, `{"id":"chatcmpl-%d","model":"gemini-4-neon","choices":[{"message":{"content":"%s"}}],"usage":{"prompt_tokens":5000,"completion_tokens":800,"total_tokens":5800,"prompt_tokens_details":{"cached_tokens":3000},"completion_tokens_details":{"reasoning_tokens":200}}}`, n, secretReplyMarker)
		case strings.HasPrefix(r.URL.Path, "/agy-otel/"):
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte(`{}`))
		default:
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte(`{"ok":true}`))
		}
	})
	clockRef = clock
	client := proxySrv.Client()

	// 1. /_agy_connect/usage MUST reject missing or wrong X-AGY-Local-Secret (401) and non-loopback Host (403).
	req, _ := http.NewRequest(http.MethodGet, proxySrv.URL+"/_agy_connect/usage", nil)
	resp, err := client.Do(req)
	if err != nil {
		t.Fatalf("usage missing secret req: %v", err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("expected 401 without X-AGY-Local-Secret, got %d", resp.StatusCode)
	}

	req, _ = http.NewRequest(http.MethodGet, proxySrv.URL+"/_agy_connect/usage", nil)
	req.Header.Set(LocalSecretHeaderName, "wrong-secret")
	resp, err = client.Do(req)
	if err != nil {
		t.Fatalf("usage wrong secret req: %v", err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("expected 401 with wrong X-AGY-Local-Secret, got %d", resp.StatusCode)
	}

	req, _ = http.NewRequest(http.MethodGet, proxySrv.URL+"/_agy_connect/usage", nil)
	req.Host = "evil.example.com:8787"
	req.Header.Set(LocalSecretHeaderName, localSecret)
	resp, err = client.Do(req)
	if err != nil {
		t.Fatalf("usage evil host req: %v", err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 for non-loopback Host on /usage, got %d", resp.StatusCode)
	}

	// 2. Execute GenAI SSE inference call.
	req, _ = http.NewRequest(http.MethodPost, proxySrv.URL+"/v1beta/models/gemini-4-neon:streamGenerateContent?alt=sse", strings.NewReader(`{"contents":[]}`))
	req.Header.Set(LocalSecretHeaderName, localSecret)
	resp, err = client.Do(req)
	if err != nil {
		t.Fatalf("GenAI SSE call: %v", err)
	}
	_, _ = io.Copy(io.Discard, resp.Body)
	resp.Body.Close()

	// 3. Execute OTLP telemetry call — must NOT be counted as an LLM inference request!
	req, _ = http.NewRequest(http.MethodPost, proxySrv.URL+"/agy-otel/v1/logs", strings.NewReader("otel-bytes"))
	req.Header.Set(LocalSecretHeaderName, localSecret)
	resp, err = client.Do(req)
	if err != nil {
		t.Fatalf("OTLP call: %v", err)
	}
	resp.Body.Close()

	// 4. Inspect /_agy_connect/usage with valid X-AGY-Local-Secret.
	req, _ = http.NewRequest(http.MethodGet, proxySrv.URL+"/_agy_connect/usage", nil)
	req.Header.Set(LocalSecretHeaderName, localSecret)
	resp, err = client.Do(req)
	if err != nil {
		t.Fatalf("usage valid req: %v", err)
	}
	rawBody, _ := io.ReadAll(resp.Body)
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 on /_agy_connect/usage, got %d: %s", resp.StatusCode, string(rawBody))
	}

	// Security check: ZERO response body text or secrets may ever appear in /_agy_connect/usage!
	bodyStr := string(rawBody)
	for _, forbidden := range []string{secretReplyMarker, localSecret, "rt-initial", "rt-rotated", "agy_bt_"} {
		if strings.Contains(bodyStr, forbidden) {
			t.Fatalf("/_agy_connect/usage leaked forbidden content %q: %s", forbidden, bodyStr)
		}
	}

	var snap LocalUsageResponse
	if err := json.Unmarshal(rawBody, &snap); err != nil {
		t.Fatalf("unmarshal LocalUsageResponse: %v", err)
	}
	if !snap.OK || snap.Source != "local_only" {
		t.Fatalf("unexpected top-level usage state: ok=%v source=%q", snap.OK, snap.Source)
	}
	ls := snap.LocalSession
	if ls.RequestCount != 1 {
		t.Fatalf("expected requestCount=1 (OTLP excluded), got %d", ls.RequestCount)
	}
	if ls.InputTokens != 4000 || ls.CachedInputTokens != 8000 || ls.OutputTokens != 1400 || ls.ThinkingTokens != 300 || ls.TotalTokens != 13700 {
		t.Fatalf("unexpected GenAI token breakdown: %+v", ls)
	}
	if ls.LastModel != "gemini-4-hydrogen" || ls.LastBudgetAction != "downgraded" {
		t.Fatalf("unexpected model/action: model=%q action=%q", ls.LastModel, ls.LastBudgetAction)
	}
	// 1700 generated tokens (1400 out + 300 thinking) / 2s = 850.0 tok/s
	if ls.LiveTokensPerSec != 850.0 {
		t.Fatalf("expected liveTokensPerSec=850.0, got %.1f", ls.LiveTokensPerSec)
	}
	if ls.LastHeaderSpendUsd == nil || *ls.LastHeaderSpendUsd != 2.28 ||
		ls.LastHeaderLimitUsd == nil || *ls.LastHeaderLimitUsd != 200.0 ||
		ls.LastHeaderPct == nil || *ls.LastHeaderPct != 1.14 ||
		ls.LastHeaderDailySpendUsd == nil || *ls.LastHeaderDailySpendUsd != 0.42 ||
		ls.LastHeaderDailyPct == nil || *ls.LastHeaderDailyPct != 1.7 {
		t.Fatalf("unexpected X-AGY-User-* parsed headers: %+v", ls)
	}

	// 5. Execute OpenAI call with uncapped header and verify cumulative totals + uncapped limit clearing.
	req, _ = http.NewRequest(http.MethodPost, proxySrv.URL+"/v1/chat/completions", strings.NewReader(`{"model":"gemini-4-neon"}`))
	req.Header.Set(LocalSecretHeaderName, localSecret)
	resp, err = client.Do(req)
	if err != nil {
		t.Fatalf("OpenAI call: %v", err)
	}
	_, _ = io.Copy(io.Discard, resp.Body)
	resp.Body.Close()

	req, _ = http.NewRequest(http.MethodGet, proxySrv.URL+"/_agy_connect/usage", nil)
	req.Header.Set(LocalSecretHeaderName, localSecret)
	resp, _ = client.Do(req)
	rawBody2, _ := io.ReadAll(resp.Body)
	resp.Body.Close()

	var snap2 LocalUsageResponse
	if err := json.Unmarshal(rawBody2, &snap2); err != nil {
		t.Fatalf("unmarshal snap2: %v", err)
	}
	if snap2.LocalSession.RequestCount != 2 {
		t.Fatalf("expected requestCount=2, got %d", snap2.LocalSession.RequestCount)
	}
	// OpenAI call: prompt=5000 (cached=3000 -> uncached=2000), completion=800 (reasoning=200 -> out=600)
	if snap2.LocalSession.InputTokens != 6000 || snap2.LocalSession.CachedInputTokens != 11000 ||
		snap2.LocalSession.OutputTokens != 2000 || snap2.LocalSession.ThinkingTokens != 500 ||
		snap2.LocalSession.TotalTokens != 19500 {
		t.Fatalf("unexpected cumulative tokens after OpenAI call: %+v", snap2.LocalSession)
	}
	if snap2.LocalSession.LastHeaderLimitUsd != nil {
		t.Fatalf("expected LastHeaderLimitUsd=nil for uncapped header, got %v", *snap2.LocalSession.LastHeaderLimitUsd)
	}
	if len(snap2.LocalSession.RecentCalls) != 2 || snap2.LocalSession.RecentCalls[0].ServedModel != "gemini-4-neon" {
		t.Fatalf("expected newest call first in ring buffer, got %+v", snap2.LocalSession.RecentCalls)
	}
}

func TestAnthropicLongStreamBoundedTailAndRingCap(t *testing.T) {
	clock := &testClock{now: time.Unix(1760000000, 0).UTC()}
	tracker := NewUsageTracker(nil, nil)
	tracker.nowFn = clock.Now

	// Stream > 80 KB between message_start and message_delta to verify bounded 64 KB tail buffer
	// still preserves input/cache tokens from message_start AND output tokens from message_delta.
	obs := tracker.BeginCall("v1/messages", clock.Now(), http.StatusOK, http.Header{
		"X-Agy-Served-Model":  []string{"claude-sonnet-4-6"},
		"X-Agy-Budget-Action": []string{"allowed"},
	})
	obs.ObserveChunk([]byte("event: message_start\ndata: {\"type\":\"message_start\",\"message\":{\"model\":\"claude-sonnet-4-6\",\"usage\":{\"input_tokens\":1500,\"cache_read_input_tokens\":9000,\"cache_creation_input_tokens\":500,\"output_tokens\":1}}}\n\n"))
	padding := bytes.Repeat([]byte("a"), 2000)
	for i := 0; i < 45; i++ {
		obs.ObserveChunk([]byte("data: {\"type\":\"content_block_delta\",\"delta\":{\"text\":\"" + string(padding) + "\"}}\n\n"))
	}
	if len(obs.tailBuf) > maxStreamTailBufferBytes {
		t.Fatalf("tail buffer exceeded 64 KB cap: %d", len(obs.tailBuf))
	}
	clock.Advance(4 * time.Second)
	obs.ObserveChunk([]byte("event: message_delta\ndata: {\"type\":\"message_delta\",\"usage\":{\"output_tokens\":400}}\n\n"))
	obs.Finish()

	snap := tracker.Snapshot()
	if snap.LocalSession.InputTokens != 2000 || snap.LocalSession.CachedInputTokens != 9000 || snap.LocalSession.OutputTokens != 400 || snap.LocalSession.TotalTokens != 11400 {
		t.Fatalf("unexpected Anthropic long stream tokens: %+v", snap.LocalSession)
	}
	if snap.LocalSession.LiveTokensPerSec != 100.0 {
		t.Fatalf("expected 100.0 tok/s, got %.1f", snap.LocalSession.LiveTokensPerSec)
	}

	// Push 60 more calls to confirm ring buffer never exceeds 50 entries.
	for i := 0; i < 60; i++ {
		c := tracker.BeginCall("v1beta/models/gemini-4-hydrogen:generateContent", clock.Now(), http.StatusOK, nil)
		c.ObserveChunk([]byte(`{"usageMetadata":{"promptTokenCount":100,"candidatesTokenCount":50,"totalTokenCount":150}}`))
		c.Finish()
	}
	snap2 := tracker.Snapshot()
	if snap2.LocalSession.RequestCount != 61 {
		t.Fatalf("expected 61 total calls counted, got %d", snap2.LocalSession.RequestCount)
	}
	if len(snap2.LocalSession.RecentCalls) != maxLocalCallRingSize {
		t.Fatalf("expected ring buffer capped at %d, got %d", maxLocalCallRingSize, len(snap2.LocalSession.RecentCalls))
	}
}

func TestCloudUsageRefreshWithDPoPAndFallback(t *testing.T) {
	priv, err := GenerateP256KeyPair()
	if err != nil {
		t.Fatalf("GenerateP256KeyPair: %v", err)
	}
	pkcs8, _ := EncodePrivateKeyPKCS8Base64(priv)
	pubJWK, _ := PublicJWKFromKey(&priv.PublicKey)
	deviceJKT, _ := ComputeJWKThumbprint(pubJWK)
	clock := &testClock{now: time.Unix(1760000000, 0).UTC()}

	var tokenCalls atomic.Int32
	var usageCalls atomic.Int32
	var failFirstUsage401 atomic.Bool
	failFirstUsage401.Store(true)

	sample := sampleBrokerPersonalUsage()
	brokerSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.URL.Path == "/agy-broker/token" && r.Method == http.MethodPost:
			n := int(tokenCalls.Add(1))
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(TokenRefreshResponse{
				DeviceID:     "dev-001",
				AccessToken:  makeFakeBrokerJWT(clock.Now().Add(15*time.Minute), n),
				RefreshToken: fmt.Sprintf("rt-%d", n),
				ExpiresIn:    900,
				GatewayURL:   "https://gateway.example.com",
			})
		case r.URL.Path == "/agy-broker/me/usage" && r.Method == http.MethodGet:
			usageCalls.Add(1)
			auth := r.Header.Get("Authorization")
			if !strings.HasPrefix(auth, "Bearer "+BrokerTokenPrefix) {
				http.Error(w, "missing bearer", http.StatusUnauthorized)
				return
			}
			tok := strings.TrimPrefix(auth, "Bearer ")
			expectedHTU := "http://" + r.Host + "/agy-broker/me/usage"
			if _, vErr := VerifyDPoPProof(r.Header.Get("DPoP"), http.MethodGet, expectedHTU, deviceJKT, tok, clock.Now()); vErr != nil {
				http.Error(w, "invalid dpop: "+vErr.Error(), http.StatusUnauthorized)
				return
			}
			if failFirstUsage401.Swap(false) {
				http.Error(w, `{"error":"stale token"}`, http.StatusUnauthorized)
				return
			}
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(sample)
		default:
			http.Error(w, "not found", http.StatusNotFound)
		}
	}))
	defer brokerSrv.Close()

	const localSecret = "usage-cloud-test-secret"
	creds := &StoredCredentials{
		DevicePrivateKeyPKCS8: pkcs8,
		DeviceID:              "dev-001",
		RefreshToken:          "rt-0",
		BrokerURL:             brokerSrv.URL + "/agy-broker",
		GatewayURL:            "https://gateway.example.com",
		UserEmail:             "alice@example.com",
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
	proxySrv := httptest.NewServer(proxy)
	defer proxySrv.Close()

	// 1. Calling /_agy_connect/usage?refresh=1 hits /agy-broker/me/usage with DPoP (ath),
	// handles 401 retry seamlessly, and returns cloud+local snapshot!
	snap, err := FetchUsageSnapshot(context.Background(), FetchUsageOptions{
		LocalBaseURL: proxySrv.URL,
		Refresh:      true,
		Store:        store,
		HTTPClient:   proxySrv.Client(),
	})
	if err != nil {
		t.Fatalf("FetchUsageSnapshot via local proxy: %v", err)
	}
	if snap.Source != "cloud+local" || snap.Cloud == nil || snap.Cloud.User.Email != "alice@example.com" {
		t.Fatalf("expected cloud+local snapshot for alice@example.com, got %+v", snap)
	}
	if usageCalls.Load() != 2 || tokenCalls.Load() != 2 {
		t.Fatalf("expected 1 retry after 401 (usageCalls=2, tokenCalls=2), got usage=%d token=%d", usageCalls.Load(), tokenCalls.Load())
	}

	// 2. Test fallback when local proxy is unreachable -> direct DPoP fetch against brokerSrv.
	// Reset clock to wall-clock compatible for direct TokenManager (which defaults to real time.Now).
	liveClockBroker := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/agy-broker/token":
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(TokenRefreshResponse{
				DeviceID:     "dev-001",
				AccessToken:  makeFakeBrokerJWT(time.Now().UTC().Add(15*time.Minute), 9),
				RefreshToken: "rt-direct",
				ExpiresIn:    900,
				GatewayURL:   "https://gateway.example.com",
			})
		case "/agy-broker/me/usage":
			tok := strings.TrimPrefix(r.Header.Get("Authorization"), "Bearer ")
			expectedHTU := "http://" + r.Host + "/agy-broker/me/usage"
			if _, vErr := VerifyDPoPProof(r.Header.Get("DPoP"), http.MethodGet, expectedHTU, deviceJKT, tok, time.Now().UTC()); vErr != nil {
				http.Error(w, "bad dpop: "+vErr.Error(), http.StatusUnauthorized)
				return
			}
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(sample)
		default:
			http.NotFound(w, r)
		}
	}))
	defer liveClockBroker.Close()

	directCreds := creds.Clone()
	directCreds.BrokerURL = liveClockBroker.URL + "/agy-broker"
	directSnap, err := FetchUsageSnapshot(context.Background(), FetchUsageOptions{
		LocalBaseURL: "http://127.0.0.1:1", // unreachable local port
		Store:        NewMemorySecretStore(directCreds),
		HTTPClient:   liveClockBroker.Client(),
	})
	if err != nil {
		t.Fatalf("FetchUsageSnapshot direct fallback failed: %v", err)
	}
	if directSnap.Cloud == nil || directSnap.Cloud.Limits.Monthly.SpendUsd != 2.27 {
		t.Fatalf("unexpected direct fallback snapshot: %+v", directSnap)
	}
}

func TestAdaptivePollIntervalScaling(t *testing.T) {
	clock := &testClock{now: time.Unix(1760000000, 0).UTC()}
	ut := NewUsageTracker(nil, nil)
	ut.nowFn = clock.Now

	// Idle with no calls or limits -> 5m
	if got := ut.ComputeAdaptivePollInterval(); got != 5*time.Minute {
		t.Fatalf("expected 5m idle interval, got %v", got)
	}

	// Recent local calls stay capped at 5m because live budget state comes from response headers.
	ut.mu.Lock()
	ut.recentCallTS = []time.Time{clock.Now()}
	ut.mu.Unlock()
	if got := ut.ComputeAdaptivePollInterval(); got != 5*time.Minute {
		t.Fatalf("expected 5m interval after recent call, got %v", got)
	}

	// High utilization (>=90%) stays capped at 5m in the background poller.
	ut.mu.Lock()
	ut.recentCallTS = nil
	ut.session.LastHeaderPct = floatPtr(92.5)
	ut.mu.Unlock()
	if got := ut.ComputeAdaptivePollInterval(); got != 5*time.Minute {
		t.Fatalf("expected 5m interval at 92.5%% utilization, got %v", got)
	}

	// Downgraded action stays capped at 5m in the background poller.
	ut.mu.Lock()
	ut.session.LastHeaderPct = floatPtr(40)
	ut.session.LastBudgetAction = "downgraded"
	ut.mu.Unlock()
	if got := ut.ComputeAdaptivePollInterval(); got != 5*time.Minute {
		t.Fatalf("expected 5m interval when downgraded, got %v", got)
	}
}

func TestPromptOnceAndDashboardRendering(t *testing.T) {
	sample := sampleBrokerPersonalUsage()
	syncTS := "2026-12-18T05:00:00Z"
	snap := &LocalUsageResponse{
		OK:              true,
		Source:          "cloud+local",
		Cloud:           sample,
		LastCloudSyncAt: &syncTS,
		LocalSession: LocalSessionUsage{
			StartedAt:        "2026-12-18T04:00:00Z",
			RequestCount:     2,
			TotalTokens:      15000,
			InputTokens:      5000,
			CachedInputTokens: 8000,
			OutputTokens:     1700,
			ThinkingTokens:   300,
			LiveTokensPerSec: 74.2,
			LastModel:        "gemini-4-hydrogen",
			LastBudgetAction: "allowed",
			RecentCalls: []LocalCallRecord{
				{
					RequestID:         "local-1",
					Timestamp:         "2026-12-18T05:01:00Z",
					RequestedModel:    "gemini-4-hydrogen",
					ServedModel:       "gemini-4-hydrogen",
					BudgetAction:      "allowed",
					InputTokens:       5000,
					CachedInputTokens: 8000,
					OutputTokens:      1700,
					ThinkingTokens:    300,
					TotalTokens:       15000,
					EstimatedCostUsd:  0.0071,
					TokensPerSec:      74.2,
				},
			},
		},
	}

	// 1. --prompt formatting across states: daily-first capped, uncapped, downgraded, blocked, nil.
	if got := formatPromptString(snap); got != "AGY $0.42/$25 (1.7%) today · 70% cache" {
		t.Fatalf("unexpected daily-first capped prompt: %q", got)
	}

	uncappedSnap := *snap
	uncappedCloud := *sample
	uncappedCloud.Limits.Daily = &BrokerUsageLimitScope{
		Scope:    "user_daily",
		Label:    "Daily Personal",
		SpendUsd: 0.42,
		Uncapped: true,
		Status:   "healthy",
	}
	uncappedCloud.Limits.Monthly = &BrokerUsageLimitScope{
		Scope:    "user_monthly",
		Label:    "Monthly Personal",
		SpendUsd: 2.27,
		Uncapped: true,
		Status:   "healthy",
	}
	uncappedSnap.Cloud = &uncappedCloud
	if got := formatPromptString(&uncappedSnap); got != "AGY $0.42 today · 70% cache" {
		t.Fatalf("unexpected uncapped prompt: %q", got)
	}

	downgradedSnap := *snap
	downgradedSnap.LastCloudSyncAt = nil
	downgradedSnap.LocalSession.LastBudgetAction = "downgraded"
	downgradedSnap.LocalSession.LastHeaderDailySpendUsd = floatPtr(23.0)
	downgradedSnap.LocalSession.LastHeaderDailyLimitUsd = floatPtr(25.0)
	downgradedSnap.LocalSession.LastHeaderDailyPct = floatPtr(92.0)
	if got := formatPromptString(&downgradedSnap); got != "AGY 92% DOWNGRADED" {
		t.Fatalf("unexpected downgraded prompt: %q", got)
	}

	blockedSnap := *snap
	blockedSnap.LastCloudSyncAt = nil
	blockedSnap.LocalSession.LastBudgetAction = "blocked"
	blockedSnap.LocalSession.LastHeaderDailySpendUsd = floatPtr(25.0)
	blockedSnap.LocalSession.LastHeaderDailyLimitUsd = floatPtr(25.0)
	blockedSnap.LocalSession.LastHeaderDailyPct = floatPtr(100.0)
	if got := formatPromptString(&blockedSnap); got != "AGY 100% BLOCKED" {
		t.Fatalf("unexpected blocked prompt: %q", got)
	}

	if got := formatPromptString(nil); got != "" {
		t.Fatalf("expected empty prompt for nil snap, got %q", got)
	}

	// 2. --once static report (personal allowances ONLY; zero Team/BU pool dollar figures)
	onceOut := renderOnceReport(snap, tuiRenderState{
		Width:   88,
		Period:  periodToday,
		NoColor: true,
		Now:     time.Date(2026, 12, 18, 5, 0, 0, 0, time.UTC),
	})
	for _, want := range []string{
		"alice@example.com",
		"120,000",
		"47.4% hit",
		"Daily Personal",
		"Monthly Personal",
		"Gemini 4 Hydrogen",
		"Recent Requests",
		"https://portal.example.com",
	} {
		if !strings.Contains(onceOut, want) {
			t.Errorf("--once report missing %q:\n%s", want, onceOut)
		}
	}
	for _, forbidden := range []string{"Team Pool", "BU Pool", "$380", "$1K", "$4120", "$5K", "shared budget"} {
		if strings.Contains(onceOut, forbidden) {
			t.Errorf("--once report must not contain %q when healthy:\n%s", forbidden, onceOut)
		}
	}

	// 3. Full-screen TUI frame rendering across sizes, periods, compact, color/no-color, local_only.
	fixedNow := time.Date(2026, 12, 18, 5, 0, 0, 0, time.UTC)
	matrix := []tuiRenderState{
		{Width: 120, Height: 34, Period: periodToday, Compact: false, NoColor: false, Port: 8787, GatewayURL: "https://gateway.example.com", Now: fixedNow},
		{Width: 100, Height: 30, Period: periodMonth, Compact: false, NoColor: true, Port: 8787, GatewayURL: "https://gateway.example.com", Now: fixedNow},
		{Width: 80, Height: 24, Period: period14d, Compact: true, NoColor: true, Port: 8787, Now: fixedNow},
		{Width: 60, Height: 22, Period: periodToday, Compact: false, NoColor: true, Port: 8787, Now: fixedNow},
	}
	for _, st := range matrix {
		frame := renderDashboardFrame(snap, st)
		plain := stripANSIForTest(frame)
		if !st.NoColor && !strings.Contains(frame, "\x1b[") {
			t.Errorf("expected ANSI color sequences when NoColor=false")
		}
		if st.NoColor && strings.Contains(frame, "\x1b[") {
			t.Errorf("expected zero ANSI sequences when NoColor=true")
		}
		for _, want := range []string{"Antigravity Usage", "Top Models", "Recent Requests", "Budget Limits", "Live Activity", "q quit"} {
			if !strings.Contains(plain, want) {
				t.Errorf("TUI frame (%dx%d period=%s) missing %q", st.Width, st.Height, st.Period, want)
			}
		}
		// Verify no Team/BU pool dollar rows appear in TUI frame when healthy.
		for _, forbidden := range []string{"BU Pool", "Team Pool", "$380", "$4120", "$5K"} {
			if strings.Contains(plain, forbidden) {
				t.Errorf("TUI frame (%dx%d) must not disclose %q:\n%s", st.Width, st.Height, forbidden, plain)
			}
		}
		// Verify no box border overflows the requested width.
		for lineNo, line := range strings.Split(strings.TrimRight(frame, "\n"), "\n") {
			if vw := visibleWidth(line); vw > st.Width {
				t.Errorf("TUI frame (%dx%d) line %d overflowed width: visible=%d > %d\nline=%q", st.Width, st.Height, lineNo, vw, st.Width, line)
			}
		}
	}

	// 4. SharedPoolNotice rendering (non-dollar), redacted Team/BU JSON parsing, and --prompt maxPct/shared badge.
	rawRedactedJSON := `{
		"user":{"userId":"u1","email":"dev@acme.example","displayName":"Dev","teamName":"Core","buName":"Eng","orgName":"Acme","role":"developer"},
		"currency":{"code":"USD","exchangeRateToUsd":1},
		"limits":{
			"daily":{"scope":"user_daily","label":"Daily Personal","spendUsd":14.2,"limitUsd":25,"uncapped":false,"utilizationPct":56.8,"remainingPct":43.2,"status":"healthy","resetAtIso":"2026-12-19T00:00:00Z","downgradePct":90,"hardStopPct":100},
			"monthly":{"scope":"user_monthly","label":"Monthly Personal","spendUsd":42.0,"limitUsd":200,"uncapped":false,"utilizationPct":21.0,"remainingPct":79.0,"status":"healthy","resetAtIso":"2027-01-01T00:00:00Z","downgradePct":90,"hardStopPct":100}
		},
		"sharedPoolNotice":{"scope":"team","scopeName":"Core","state":"downgraded","downgradeModelName":"Gemini 4 Hydrogen"},
		"windows":{"today":{"totalTokens":50000,"spendUsd":14.2,"requestCount":8},"month":{"totalTokens":200000,"spendUsd":42.0,"requestCount":40},"rolling14d":{"totalTokens":180000,"spendUsd":38.0,"requestCount":34}},
		"syncedAt":"2026-12-18T05:00:00Z"
	}`
	var parsedRedacted BrokerPersonalUsageResponse
	if err := json.Unmarshal([]byte(rawRedactedJSON), &parsedRedacted); err != nil {
		t.Fatalf("unmarshal redacted BrokerPersonalUsageResponse failed: %v", err)
	}
	if parsedRedacted.SharedPoolNotice == nil || parsedRedacted.SharedPoolNotice.State != "downgraded" ||
		parsedRedacted.SharedPoolNotice.DowngradeModelName != "Gemini 4 Hydrogen" {
		t.Fatalf("unexpected SharedPoolNotice: %+v", parsedRedacted.SharedPoolNotice)
	}
	if parsedRedacted.Limits.TeamMonthly != nil || parsedRedacted.Limits.BUMonthly != nil {
		t.Fatalf("expected omitted TeamMonthly/BUMonthly to parse cleanly as nil")
	}

	sharedDowngradeSnap := &LocalUsageResponse{
		OK:           true,
		Source:       "cloud+local",
		Cloud:        &parsedRedacted,
		LocalSession: LocalSessionUsage{LastBudgetAction: "allowed"},
	}
	if got := formatPromptString(sharedDowngradeSnap); got != "AGY DOWNGRADED" {
		t.Fatalf("expected AGY DOWNGRADED for active sharedPoolNotice, got %q", got)
	}
	sharedOnce := renderOnceReport(sharedDowngradeSnap, tuiRenderState{
		Width:   88,
		Period:  periodToday,
		NoColor: true,
		Now:     fixedNow,
	})
	if !strings.Contains(sharedOnce, "Note: Team shared budget is in Economy mode — frontier calls route to Gemini 4 Hydrogen until reset.") {
		t.Errorf("--once missing shared pool downgrade notice:\n%s", sharedOnce)
	}
	if strings.Contains(sharedOnce, "Team Pool") || strings.Contains(sharedOnce, "BU Pool") {
		t.Errorf("--once must not render Team Pool or BU Pool:\n%s", sharedOnce)
	}
	sharedTui := renderDashboardFrame(sharedDowngradeSnap, tuiRenderState{
		Width:   100,
		Height:  30,
		Period:  periodToday,
		NoColor: true,
		Now:     fixedNow,
	})
	if !strings.Contains(sharedTui, "Note: Team shared budget") {
		t.Errorf("TUI frame missing shared pool notice:\n%s", sharedTui)
	}
	for lineNo, line := range strings.Split(strings.TrimRight(sharedTui, "\n"), "\n") {
		if vw := visibleWidth(line); vw > 100 {
			t.Errorf("sharedNotice TUI line %d overflowed width 100: visible=%d line=%q", lineNo, vw, line)
		}
	}

	// Blocked sharedPoolNotice fallback via TeamMonthly.Status="blocked" (without leaking dollar figures)
	blockedPoolCloud := *sample
	blockedPoolCloud.Limits.TeamMonthly = &BrokerUsageLimitScope{
		Scope:          "team_monthly",
		Label:          "Team Pool",
		SpendUsd:       1000,
		LimitUsd:       floatPtr(1000),
		UtilizationPct: 100,
		Status:         "blocked",
	}
	blockedPoolSnap := &LocalUsageResponse{
		OK:           true,
		Source:       "cloud+local",
		Cloud:        &blockedPoolCloud,
		LocalSession: LocalSessionUsage{LastBudgetAction: "allowed"},
	}
	if got := formatPromptString(blockedPoolSnap); got != "AGY BLOCKED" {
		t.Fatalf("expected AGY BLOCKED for blocked team pool fallback, got %q", got)
	}
	blockedOnce := renderOnceReport(blockedPoolSnap, tuiRenderState{
		Width:   88,
		Period:  periodToday,
		NoColor: true,
		Now:     fixedNow,
	})
	if !strings.Contains(blockedOnce, "Note: Team shared budget reached its limit — ask your manager for a top-up.") {
		t.Errorf("--once missing blocked shared pool notice:\n%s", blockedOnce)
	}
	if strings.Contains(blockedOnce, "$1000") || strings.Contains(blockedOnce, "$1K") {
		t.Errorf("--once leaked blocked team pool dollar amount:\n%s", blockedOnce)
	}

	// Personal daily limit maxPct triggers DOWNGRADED in --prompt even when monthly is low.
	dailyHighCloud := *sample
	dailyHighCloud.Limits.Daily = &BrokerUsageLimitScope{
		Scope:          "user_daily",
		Label:          "Daily Personal",
		SpendUsd:       23.5,
		LimitUsd:       floatPtr(25),
		UtilizationPct: 94.0,
		RemainingPct:   6.0,
		Status:         "downgraded",
		DowngradePct:   90,
		HardStopPct:    100,
	}
	dailyHighSnap := &LocalUsageResponse{
		OK:           true,
		Source:       "cloud+local",
		Cloud:        &dailyHighCloud,
		LocalSession: LocalSessionUsage{LastBudgetAction: "allowed"},
	}
	if got := formatPromptString(dailyHighSnap); got != "AGY 94% DOWNGRADED" {
		t.Fatalf("expected AGY 94%% DOWNGRADED for personal daily limit, got %q", got)
	}

	// Local-only mode renders cleanly without panicking.
	localOnly := &LocalUsageResponse{
		OK:           true,
		Source:       "local_only",
		LocalSession: snap.LocalSession,
	}
	localFrame := renderDashboardFrame(localOnly, tuiRenderState{Width: 100, Height: 30, Period: periodToday, NoColor: true, Now: fixedNow})
	if !strings.Contains(localFrame, "Local session") {
		t.Errorf("expected Local session badge in local_only frame:\n%s", localFrame)
	}
}

func stripANSIForTest(s string) string {
	var b strings.Builder
	b.Grow(len(s))
	inEsc := false
	for i := 0; i < len(s); i++ {
		if !inEsc && s[i] == 0x1b && i+1 < len(s) && s[i+1] == '[' {
			inEsc = true
			i++
			continue
		}
		if inEsc {
			if s[i] >= '@' && s[i] <= '~' {
				inEsc = false
			}
			continue
		}
		b.WriteByte(s[i])
	}
	return b.String()
}

func TestTUIKeyReader(t *testing.T) {
	input := bytes.NewBufferString("123\x1b[C\x1b[Drcq")
	ch := make(chan tuiKeyEvent, 16)
	readKeysLoop(input, ch)

	want := []tuiKeyEvent{
		keyPeriodToday,
		keyPeriodMonth,
		keyPeriod14d,
		keyNextPeriod,
		keyPrevPeriod,
		keyRefresh,
		keyToggleCompact,
		keyQuit,
	}
	for idx, w := range want {
		got, ok := <-ch
		if !ok {
			t.Fatalf("key channel closed early at index %d", idx)
		}
		if got != w {
			t.Fatalf("key[%d]: got %v, want %v", idx, got, w)
		}
	}
}

func TestTopUpCommandPayloadDPoPAndFormatting(t *testing.T) {
	priv, err := GenerateP256KeyPair()
	if err != nil {
		t.Fatalf("GenerateP256KeyPair: %v", err)
	}
	pkcs8, _ := EncodePrivateKeyPKCS8Base64(priv)
	pubJWK, _ := PublicJWKFromKey(&priv.PublicKey)
	deviceJKT, _ := ComputeJWKThumbprint(pubJWK)
	clock := &testClock{now: time.Unix(1760000000, 0).UTC()}

	var tokenCalls atomic.Int32
	var topupCalls atomic.Int32
	var failFirstTopup401 atomic.Bool
	failFirstTopup401.Store(true)

	var lastReqPayload BrokerTopUpCreateRequest
	var lastTokenClientVersion string
	var lastTopUpClientVersion string
	var returnServerError atomic.Bool

	brokerSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.URL.Path == "/agy-broker/token" && r.Method == http.MethodPost:
			n := int(tokenCalls.Add(1))
			lastTokenClientVersion = r.Header.Get("X-AGY-Client-Version")
			expectedHTU := "http://" + r.Host + "/agy-broker/token"
			if _, vErr := VerifyDPoPProof(r.Header.Get("DPoP"), http.MethodPost, expectedHTU, deviceJKT, "", clock.Now()); vErr != nil {
				http.Error(w, "invalid token dpop: "+vErr.Error(), http.StatusUnauthorized)
				return
			}
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(TokenRefreshResponse{
				DeviceID:     "dev-topup-01",
				AccessToken:  makeFakeBrokerJWT(clock.Now().Add(15*time.Minute), n),
				RefreshToken: fmt.Sprintf("rt-topup-%d", n),
				ExpiresIn:    900,
				GatewayURL:   "http://" + r.Host,
			})
		case r.URL.Path == "/agy-broker/me/topups" && r.Method == http.MethodPost:
			topupCalls.Add(1)
			lastTopUpClientVersion = r.Header.Get("X-AGY-Client-Version")
			auth := r.Header.Get("Authorization")
			if !strings.HasPrefix(auth, "Bearer "+BrokerTokenPrefix) {
				http.Error(w, "missing bearer token", http.StatusUnauthorized)
				return
			}
			tok := strings.TrimPrefix(auth, "Bearer ")
			expectedHTU := "http://" + r.Host + "/agy-broker/me/topups"
			if _, vErr := VerifyDPoPProof(r.Header.Get("DPoP"), http.MethodPost, expectedHTU, deviceJKT, tok, clock.Now()); vErr != nil {
				http.Error(w, "invalid topup dpop: "+vErr.Error(), http.StatusUnauthorized)
				return
			}
			if failFirstTopup401.Swap(false) {
				w.WriteHeader(http.StatusUnauthorized)
				_, _ = w.Write([]byte(`{"error":"stale access token","code":"TOKEN_EXPIRED"}`))
				return
			}
			if returnServerError.Load() {
				w.WriteHeader(http.StatusForbidden)
				_, _ = w.Write([]byte(`{"error":"Cohort budget is frozen","code":"COHORT_FROZEN"}`))
				return
			}
			if err := json.NewDecoder(r.Body).Decode(&lastReqPayload); err != nil {
				http.Error(w, "invalid json", http.StatusBadRequest)
				return
			}
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusCreated)
			_ = json.NewEncoder(w).Encode(BrokerTopUpResponse{
				RequestID:     "topup-cli-4242",
				ScopeType:     lastReqPayload.ScopeType,
				ScopeID:       "usr-alice-1",
				ScopeName:     "Alice Engineer",
				RequestedUsd:  lastReqPayload.RequestedUsd,
				DurationDays:  lastReqPayload.DurationDays,
				Justification: lastReqPayload.Justification,
				Status:        "pending",
				CreatedAt:     "2026-12-22T02:00:00Z",
			})
		default:
			http.NotFound(w, r)
		}
	}))
	defer brokerSrv.Close()

	baseCreds := &StoredCredentials{
		DevicePrivateKeyPKCS8: pkcs8,
		DeviceID:              "dev-topup-01",
		RefreshToken:          "rt-topup-0",
		BrokerURL:             brokerSrv.URL + "/agy-broker",
		GatewayURL:            brokerSrv.URL,
		UserEmail:             "alice@example.com",
		LocalSecret:           "local-sec-topup",
		Port:                  8787,
	}

	boolPtr := func(v bool) *bool { return &v }

	// 1. Flag-driven submission with 401 retry + human-readable formatting + X-AGY-Client-Version
	var stdout, stderr bytes.Buffer
	err = runTopUpCommand(
		[]string{"--amount", "25.5", "--reason", "Release regression testing burst", "--scope", "team", "--days", "10"},
		TopUpCLIOptions{
			Store:      NewMemorySecretStore(baseCreds.Clone()),
			HTTPClient: brokerSrv.Client(),
			NowFn:      clock.Now,
			Stdout:     &stdout,
			Stderr:     &stderr,
			IsTTY:      boolPtr(false),
		},
	)
	if err != nil {
		t.Fatalf("runTopUpCommand human mode failed: %v", err)
	}
	if tokenCalls.Load() != 2 || topupCalls.Load() != 2 {
		t.Fatalf("expected 1 retry after 401 (tokenCalls=2, topupCalls=2), got token=%d topup=%d", tokenCalls.Load(), topupCalls.Load())
	}
	if lastTokenClientVersion != Version || lastTopUpClientVersion != Version {
		t.Fatalf("expected X-AGY-Client-Version=%q on /token and /me/topups, got token=%q topup=%q", Version, lastTokenClientVersion, lastTopUpClientVersion)
	}
	if lastReqPayload.ScopeType != "team" || lastReqPayload.RequestedUsd != 25.5 ||
		lastReqPayload.DurationDays != 10 || lastReqPayload.Justification != "Release regression testing burst" {
		t.Fatalf("unexpected top-up payload: %+v", lastReqPayload)
	}
	outText := stdout.String()
	for _, want := range []string{"topup-cli-4242", "pending", "$25.50", "10 days", "team (Alice Engineer)"} {
		if !strings.Contains(outText, want) {
			t.Errorf("human output missing %q:\n%s", want, outText)
		}
	}

	// 2. Interactive TTY fallback + --json output
	stdout.Reset()
	stderr.Reset()
	err = runTopUpCommand(
		[]string{"--json"},
		TopUpCLIOptions{
			Store:      NewMemorySecretStore(baseCreds.Clone()),
			HTTPClient: brokerSrv.Client(),
			NowFn:      clock.Now,
			Stdin:      strings.NewReader("$40\nInteractive prompt justification\n"),
			Stdout:     &stdout,
			Stderr:     &stderr,
			IsTTY:      boolPtr(true),
		},
	)
	if err != nil {
		t.Fatalf("runTopUpCommand TTY+--json failed: %v", err)
	}
	var jsonOut BrokerTopUpResponse
	if err := json.Unmarshal(stdout.Bytes(), &jsonOut); err != nil {
		t.Fatalf("unmarshal --json output: %v (raw=%s)", err, stdout.String())
	}
	if jsonOut.RequestID != "topup-cli-4242" || jsonOut.RequestedUsd != 40 || jsonOut.ScopeType != "user" {
		t.Fatalf("unexpected --json response: %+v", jsonOut)
	}

	// 3. Validation failures: negative/zero amount, invalid scope, short reason, non-TTY missing flags
	validationCases := [][]string{
		{"--amount", "-10", "--reason", "Valid justification text"},
		{"--amount", "0", "--reason", "Valid justification text"},
		{"--amount", "100001", "--reason", "Valid justification text"},
		{"--amount", "25", "--reason", "tiny"},
		{"--amount", "25", "--reason", "Valid justification text", "--scope", "org"},
		{"--amount", "25"},
		{"--reason", "Valid justification text"},
	}
	for _, args := range validationCases {
		stdout.Reset()
		stderr.Reset()
		if vErr := runTopUpCommand(args, TopUpCLIOptions{
			Store:      NewMemorySecretStore(baseCreds.Clone()),
			HTTPClient: brokerSrv.Client(),
			NowFn:      clock.Now,
			Stdout:     &stdout,
			Stderr:     &stderr,
			IsTTY:      boolPtr(false),
		}); vErr == nil {
			t.Errorf("expected validation error for args %v, got nil", args)
		}
	}

	// 4. Structured server error formatting (403 COHORT_FROZEN)
	returnServerError.Store(true)
	err = runTopUpCommand(
		[]string{"--amount", "20", "--reason", "Testing server error handling"},
		TopUpCLIOptions{
			Store:      NewMemorySecretStore(baseCreds.Clone()),
			HTTPClient: brokerSrv.Client(),
			NowFn:      clock.Now,
			Stdout:     &stdout,
			Stderr:     &stderr,
			IsTTY:      boolPtr(false),
		},
	)
	if err == nil || !strings.Contains(err.Error(), "COHORT_FROZEN") || !strings.Contains(err.Error(), "Cohort budget is frozen") {
		t.Fatalf("expected structured 403 COHORT_FROZEN error, got: %v", err)
	}
}

func TestPhase5DailyFirstUncappedMonthlyAndHonestBlockDisplay(t *testing.T) {
	fixedNow := time.Date(2026, 12, 18, 10, 0, 0, 0, time.UTC)

	// 1. Zero-spend daily allowance + uncapped monthly -> "AGY $0.00/$25 today" + plain MTD text without progress bar
	cloud := sampleBrokerPersonalUsage()
	cloud.Limits.Daily.SpendUsd = 0
	cloud.Limits.Daily.LimitUsd = floatPtr(25)
	cloud.Limits.Daily.UtilizationPct = 0
	cloud.Limits.Daily.RemainingPct = 100
	cloud.Limits.Monthly.SpendUsd = 1.35
	cloud.Limits.Monthly.Uncapped = true
	cloud.Limits.Monthly.LimitUsd = nil
	cloud.Limits.Monthly.UtilizationPct = 0
	cloud.SyncedAt = fixedNow.Format(time.RFC3339)
	cloud.RecentRequests = []BrokerRecentRequest{
		{
			RequestID:        "req-blk-concurrency",
			Timestamp:        "2026-12-18T09:59:00Z",
			RequestedModel:   "gemini-4-neon",
			ServedModel:      "gemini-4-neon",
			BudgetAction:     "blocked",
			ErrorCode:        "RATE_LIMIT_CONCURRENCY",
			TriggeredScope:   "user_monthly",
			HTTPStatus:       429,
			BlockCategory:    "rate_limit",
			BlockReasonLabel: "Too many parallel calls (retry in 5s)",
		},
		{
			RequestID:        "req-blk-armor",
			Timestamp:        "2026-12-18T09:58:00Z",
			RequestedModel:   "claude-opus-5-6",
			ServedModel:      "claude-opus-5-6",
			BudgetAction:     "blocked",
			ErrorCode:        "MODEL_ARMOR_PROMPT_BLOCKED",
			TriggeredScope:   "model_armor",
			HTTPStatus:       400,
			BlockCategory:    "guardrail",
			BlockReasonLabel: "Blocked by Model Armor",
		},
	}

	syncTS := fixedNow.Format(time.RFC3339)
	staleHdrTS := fixedNow.Add(-10 * time.Second).Format(time.RFC3339)
	snap := &LocalUsageResponse{
		OK:              true,
		Source:          "cloud+local",
		Cloud:           cloud,
		LastCloudSyncAt: &syncTS,
		LocalSession: LocalSessionUsage{
			StartedAt:               "2026-12-18T09:00:00Z",
			LastHeaderAt:            &staleHdrTS,
			LastCallAt:              &staleHdrTS,
			LastBudgetAction:        "blocked", // stale local block superseded by fresher healthy cloud sync
			LastHeaderSpendUsd:      floatPtr(3.38),
			LastHeaderDailySpendUsd: floatPtr(2.03),
		},
	}

	// Prompt shows clean daily headline (ignoring stale $3.38/$2.03 headers & stale blocked action)
	if got := formatPromptStringAt(snap, fixedNow); got != "AGY $0.00/$25 today · 70% cache" {
		t.Fatalf("expected daily-first zero-spend prompt ignoring stale headers, got %q", got)
	}

	// --once report shows Daily allowance bar + plain informational "This month: $1.35" (no monthly bar) + real block reasons
	onceOut := renderOnceReport(snap, tuiRenderState{Width: 88, Period: periodToday, NoColor: true, Now: fixedNow})
	for _, want := range []string{
		"Daily Personal",
		"This month: $1.35 (no personal monthly cap)",
		"RATE LIMITED (Too many parallel calls (retry in 5s))",
		"BLOCKED (Blocked by Model Armor)",
	} {
		if !strings.Contains(onceOut, want) {
			t.Errorf("--once report missing %q:\n%s", want, onceOut)
		}
	}
	if strings.Contains(onceOut, "Monthly Personal") || strings.Contains(onceOut, "$3.38") {
		t.Errorf("--once report should hide uncapped Monthly Personal progress bar and drop stale $3.38:\n%s", onceOut)
	}

	// TUI renderLimitsBox hides personal Monthly progress bar when uncapped and renders informational MTD
	limitsLines := strings.Join(renderLimitsBox(snap, 48, fixedNow, ansiPalette{enabled: false}), "\n")
	if !strings.Contains(limitsLines, "Daily") || !strings.Contains(limitsLines, "This month: $1.35") {
		t.Errorf("renderLimitsBox missing Daily or plain This month text:\n%s", limitsLines)
	}
	if strings.Contains(limitsLines, "Monthly") || strings.Contains(limitsLines, "uncapped") {
		t.Errorf("renderLimitsBox must hide Monthly bar when uncapped:\n%s", limitsLines)
	}

	// TUI renderRecentRequestsBox shows real block reasons instead of bare BLOCK
	recentLines := strings.Join(renderRecentRequestsBox(snap, 100, 4, ansiPalette{enabled: false}), "\n")
	if !strings.Contains(recentLines, "Too many parallel calls") || !strings.Contains(recentLines, "Blocked by Model Armor") {
		t.Errorf("renderRecentRequestsBox missing real block reasons:\n%s", recentLines)
	}

	// 2. Proxy parses X-AGY-Error-Code / X-AGY-Block-Category / X-AGY-Triggered-Scope / Retry-After
	//    and transient rate limit auto-clears after 15s (never 100% BLOCKED), while sticky blocked clears on fresh cloud sync.
	priv, err := GenerateP256KeyPair()
	if err != nil {
		t.Fatalf("GenerateP256KeyPair: %v", err)
	}
	pkcs8, _ := EncodePrivateKeyPKCS8Base64(priv)
	clock := &testClock{now: fixedNow}
	healthyCloud := sampleBrokerPersonalUsage()
	healthyCloud.Limits.Daily.Status = "healthy"
	healthyCloud.Limits.Monthly.Uncapped = true
	healthyCloud.Limits.Monthly.LimitUsd = nil

	brokerSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/agy-broker/token":
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(TokenRefreshResponse{
				DeviceID:     "dev-p5-go",
				AccessToken:  makeFakeBrokerJWT(clock.Now().Add(15*time.Minute), 1),
				RefreshToken: "rt-p5-1",
				ExpiresIn:    900,
				GatewayURL:   "https://gw.example.com",
			})
		case "/agy-broker/me/usage":
			cp := *healthyCloud
			cp.SyncedAt = clock.Now().Format(time.RFC3339)
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(&cp)
		default:
			http.NotFound(w, r)
		}
	}))
	defer brokerSrv.Close()

	creds := &StoredCredentials{
		DevicePrivateKeyPKCS8: pkcs8,
		DeviceID:              "dev-p5-go",
		RefreshToken:          "rt-p5-0",
		BrokerURL:             brokerSrv.URL + "/agy-broker",
		GatewayURL:            "https://gw.example.com",
		LocalSecret:           "sec-p5",
		Port:                  8787,
	}
	tm, err := NewTokenManager(NewMemorySecretStore(creds), creds, brokerSrv.Client())
	if err != nil {
		t.Fatalf("NewTokenManager: %v", err)
	}
	tm.nowFn = clock.Now
	tracker := NewUsageTracker(tm, brokerSrv.Client())
	tracker.nowFn = clock.Now

	// Transient 429 RATE_LIMIT_CONCURRENCY
	rlObs := tracker.BeginCall("v1beta/models/gemini-4-neon:streamGenerateContent", clock.Now(), http.StatusTooManyRequests, http.Header{
		"X-Agy-Budget-Action":        []string{"blocked"},
		"X-Agy-Error-Code":           []string{"RATE_LIMIT_CONCURRENCY"},
		"X-Agy-Block-Category":       []string{"rate_limit"},
		"X-Agy-Triggered-Scope":      []string{"user_monthly"},
		"Retry-After":                []string{"5"},
		"X-Agy-User-Daily-Spend-Usd": []string{"4.2000"},
		"X-Agy-User-Daily-Limit-Usd": []string{"25.00"},
		"X-Agy-User-Daily-Pct":       []string{"16.8"},
	})
	rlObs.Finish()

	rlSnap := tracker.Snapshot()
	if rlSnap.LocalSession.LastBudgetAction != "rate_limited" || rlSnap.LocalSession.LastRetryAfterSec != 5 {
		t.Fatalf("expected rate_limited with retryAfter=5, got action=%q retry=%d", rlSnap.LocalSession.LastBudgetAction, rlSnap.LocalSession.LastRetryAfterSec)
	}
	if rlSnap.LocalSession.LastHeaderDailyLimitUsd == nil || *rlSnap.LocalSession.LastHeaderDailyLimitUsd != 25 {
		t.Fatalf("expected LastHeaderDailyLimitUsd=25, got %v", rlSnap.LocalSession.LastHeaderDailyLimitUsd)
	}
	if len(rlSnap.LocalSession.RecentCalls) != 1 || rlSnap.LocalSession.RecentCalls[0].ErrorCode != "RATE_LIMIT_CONCURRENCY" ||
		rlSnap.LocalSession.RecentCalls[0].BlockCategory != "rate_limit" ||
		!strings.Contains(rlSnap.LocalSession.RecentCalls[0].BlockReasonLabel, "Too many parallel calls") {
		t.Fatalf("unexpected recent call block metadata: %+v", rlSnap.LocalSession.RecentCalls)
	}
	// Within 15s -> RATE LIMITED (5s), NOT BLOCKED!
	if got := formatPromptStringAt(&rlSnap, clock.Now().Add(3*time.Second)); got != "AGY RATE LIMITED (5s)" {
		t.Fatalf("expected AGY RATE LIMITED (5s), got %q", got)
	}
	// After 15s -> auto-clears back to daily spend headline!
	if got := formatPromptStringAt(&rlSnap, clock.Now().Add(16*time.Second)); got != "AGY $4.20/$25 (17%) today" {
		t.Fatalf("expected auto-cleared daily prompt after 15s, got %q", got)
	}

	// Genuine BUDGET_EXCEEDED -> RefreshNow at T+5s with healthy cloud MUST clear sticky LastBudgetAction!
	blkObs := tracker.BeginCall("v1beta/models/gemini-4-neon:generateContent", clock.Now(), http.StatusTooManyRequests, http.Header{
		"X-Agy-Budget-Action":   []string{"blocked"},
		"X-Agy-Error-Code":      []string{"BUDGET_EXCEEDED"},
		"X-Agy-Block-Category":  []string{"budget"},
		"X-Agy-Triggered-Scope": []string{"user_daily"},
	})
	blkObs.Finish()
	if tracker.Snapshot().LocalSession.LastBudgetAction != "blocked" {
		t.Fatalf("expected blocked after BUDGET_EXCEEDED")
	}

	clock.Advance(5 * time.Second)
	if err := tracker.RefreshNow(context.Background()); err != nil {
		t.Fatalf("RefreshNow failed: %v", err)
	}
	afterSync := tracker.Snapshot()
	if afterSync.LocalSession.LastBudgetAction != "allowed" || afterSync.LocalSession.LastErrorCode != "" {
		t.Fatalf("expected sticky LastBudgetAction cleared on healthy cloud sync, got action=%q err=%q", afterSync.LocalSession.LastBudgetAction, afterSync.LocalSession.LastErrorCode)
	}
}
