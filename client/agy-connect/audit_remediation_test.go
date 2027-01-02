package main

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/sha256"
	"crypto/tls"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"encoding/pem"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

// TestCrossProcessRefreshLockPreventsTokenReuse verifies P0-1:
// Two independent TokenManager instances sharing the same EncryptedFileStore and OS refresh.lock
// serialize refresh-token rotation and the second instance reloads & reuses the fresh access
// token from storage without calling POST /token (zero TOKEN_REUSE_DETECTED).
func TestCrossProcessRefreshLockPreventsTokenReuse(t *testing.T) {
	home := t.TempDir()
	priv, err := GenerateP256KeyPair()
	if err != nil {
		t.Fatalf("GenerateP256KeyPair: %v", err)
	}
	privPKCS8, err := EncodePrivateKeyPKCS8Base64(priv)
	if err != nil {
		t.Fatalf("EncodePrivateKeyPKCS8Base64: %v", err)
	}

	var mu sync.Mutex
	activeRefresh := "rt-initial-0"
	usedRefresh := map[string]bool{}
	var tokenCalls atomic.Int32
	var reuseDetected atomic.Int32

	brokerSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/agy-broker/token" || r.Method != http.MethodPost {
			http.NotFound(w, r)
			return
		}
		var body struct {
			DeviceID     string `json:"deviceId"`
			RefreshToken string `json:"refreshToken"`
		}
		_ = json.NewDecoder(r.Body).Decode(&body)

		// Add slight latency to widen any potential race window between concurrent managers.
		time.Sleep(40 * time.Millisecond)

		mu.Lock()
		defer mu.Unlock()
		if usedRefresh[body.RefreshToken] || body.RefreshToken != activeRefresh {
			reuseDetected.Add(1)
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusUnauthorized)
			_ = json.NewEncoder(w).Encode(map[string]string{
				"code":  "TOKEN_REUSE_DETECTED",
				"error": "Single-use refresh token was replayed",
			})
			return
		}
		usedRefresh[body.RefreshToken] = true
		n := tokenCalls.Add(1)
		activeRefresh = fmt.Sprintf("rt-rotated-%d", n)
		tok := makeFakeBrokerJWT(time.Now().UTC().Add(15*time.Minute), int(n))
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(TokenRefreshResponse{
			DeviceID:     body.DeviceID,
			AccessToken:  tok,
			RefreshToken: activeRefresh,
			ExpiresIn:    900,
			GatewayURL:   "http://" + r.Host,
		})
	}))
	t.Cleanup(brokerSrv.Close)

	store := &EncryptedFileStore{
		FilePath:  filepath.Join(home, ".config", "antigravity", "credentials.enc"),
		MachineID: "test-machine-lock-01",
	}
	initialCreds := &StoredCredentials{
		DevicePrivateKeyPKCS8: privPKCS8,
		DeviceID:              "dev-lock-01",
		RefreshToken:          "rt-initial-0",
		BrokerURL:             brokerSrv.URL + "/agy-broker",
		GatewayURL:            brokerSrv.URL,
		UserEmail:             "alice@example.com",
		LocalSecret:           "sec-lock-01",
	}
	if err := store.Save(initialCreds); err != nil {
		t.Fatalf("seed EncryptedFileStore: %v", err)
	}

	// Create 4 independent TokenManagers (simulating 4 concurrent OS processes: daemon + CLI tools).
	managers := make([]*TokenManager, 4)
	for i := range managers {
		tm, tmErr := NewTokenManager(store, initialCreds.Clone(), brokerSrv.Client())
		if tmErr != nil {
			t.Fatalf("NewTokenManager %d: %v", i, tmErr)
		}
		managers[i] = tm
	}

	var wg sync.WaitGroup
	tokens := make([]string, len(managers))
	errs := make([]error, len(managers))
	for i, tm := range managers {
		wg.Add(1)
		go func(idx int, m *TokenManager) {
			defer wg.Done()
			tok, gErr := m.GetToken(context.Background())
			tokens[idx] = tok
			errs[idx] = gErr
		}(i, tm)
	}
	wg.Wait()

	for i, gErr := range errs {
		if gErr != nil {
			t.Fatalf("manager %d GetToken failed: %v", i, gErr)
		}
		if !strings.HasPrefix(tokens[i], BrokerTokenPrefix) {
			t.Fatalf("manager %d returned invalid token %q", i, tokens[i])
		}
	}
	if reuseDetected.Load() != 0 {
		t.Fatalf("expected 0 TOKEN_REUSE_DETECTED events, got %d", reuseDetected.Load())
	}
	// AccessToken must NEVER be persisted to disk (CLI-14); only durable refreshToken rotates under lock.
	persisted, err := store.Load()
	if err != nil {
		t.Fatalf("reload persisted store: %v", err)
	}
	if persisted.AccessToken != "" || persisted.AccessTokenExpiresAt != "" {
		t.Fatalf("AccessToken must not be persisted to disk: got token=%q exp=%q", persisted.AccessToken, persisted.AccessTokenExpiresAt)
	}
	callsBefore401 := tokenCalls.Load()

	// Simulate an invalidated token (e.g. upstream 401): manager[1] invalidates and refreshes
	// using the reloaded rotated refreshToken, NOT its stale initial rt-initial-0!
	managers[1].Invalidate(tokens[1])
	tokAfter401, err := managers[1].GetToken(context.Background())
	if err != nil {
		t.Fatalf("GetToken after 401 invalidation failed: %v", err)
	}
	if tokAfter401 == tokens[1] {
		t.Fatalf("expected fresh token after 401 invalidation, got same token")
	}
	if reuseDetected.Load() != 0 {
		t.Fatalf("expected 0 TOKEN_REUSE_DETECTED after 401 rotation, got %d", reuseDetected.Load())
	}
	if tokenCalls.Load() != callsBefore401+1 {
		t.Fatalf("expected %d total /token calls after 401 rotation, got %d", callsBefore401+1, tokenCalls.Load())
	}
}

// TestTopUpRoutesThroughLocalDaemonEndpoint verifies P0-1 daemon delegation:
// When a healthy local loopback daemon is active, `agy-connect topup` calls POST /_agy_connect/topup
// protected by X-AGY-Local-Secret so the daemon performs the single-flight refresh with zero races.
func TestTopUpRoutesThroughLocalDaemonEndpoint(t *testing.T) {
	priv, err := GenerateP256KeyPair()
	if err != nil {
		t.Fatalf("GenerateP256KeyPair: %v", err)
	}
	privPKCS8, _ := EncodePrivateKeyPKCS8Base64(priv)

	var tokenCalls atomic.Int32
	var topupCalls atomic.Int32
	brokerSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.URL.Path == "/agy-broker/token" && r.Method == http.MethodPost:
			n := tokenCalls.Add(1)
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(TokenRefreshResponse{
				DeviceID:     "dev-daemon-topup",
				AccessToken:  makeFakeBrokerJWT(time.Now().UTC().Add(15*time.Minute), int(n)),
				RefreshToken: fmt.Sprintf("rt-daemon-%d", n),
				ExpiresIn:    900,
				GatewayURL:   "http://" + r.Host,
			})
		case r.URL.Path == "/agy-broker/me/topups" && r.Method == http.MethodPost:
			topupCalls.Add(1)
			var req BrokerTopUpCreateRequest
			_ = json.NewDecoder(r.Body).Decode(&req)
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusCreated)
			_ = json.NewEncoder(w).Encode(BrokerTopUpResponse{
				RequestID:     "topup-via-daemon-77",
				ScopeType:     req.ScopeType,
				RequestedUsd:  req.RequestedUsd,
				DurationDays:  req.DurationDays,
				Justification: req.Justification,
				Status:        "pending",
			})
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(brokerSrv.Close)

	creds := &StoredCredentials{
		DevicePrivateKeyPKCS8: privPKCS8,
		DeviceID:              "dev-daemon-topup",
		RefreshToken:          "rt-daemon-0",
		BrokerURL:             brokerSrv.URL + "/agy-broker",
		GatewayURL:            brokerSrv.URL,
		UserEmail:             "dev@example.com",
		LocalSecret:           "daemon-topup-secret-xyz",
	}
	store := NewMemorySecretStore(creds)
	tm, err := NewTokenManager(store, creds, brokerSrv.Client())
	if err != nil {
		t.Fatalf("NewTokenManager: %v", err)
	}
	proxy := NewLoopbackProxy(tm, brokerSrv.Client())
	daemonSrv := httptest.NewServer(proxy)
	t.Cleanup(daemonSrv.Close)

	// 1. Unauthorized POST /_agy_connect/topup without X-AGY-Local-Secret MUST fail with 403 (CLI-24 canonical status).
	badReq, _ := http.NewRequest(http.MethodPost, daemonSrv.URL+"/_agy_connect/topup", strings.NewReader(`{"requestedUsd":10,"scopeType":"user","durationDays":7,"justification":"Need burst budget"}`))
	badResp, err := daemonSrv.Client().Do(badReq)
	if err != nil {
		t.Fatalf("badReq: %v", err)
	}
	badResp.Body.Close()
	if badResp.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 without X-AGY-Local-Secret, got %d", badResp.StatusCode)
	}

	// 2. Run `agy-connect topup` twice via LocalBaseURL -> daemon handles both with only 1 /token call!
	isTTY := false
	for run := 0; run < 2; run++ {
		var stdout bytes.Buffer
		err = runTopUpCommand(
			[]string{"--amount", "30", "--scope", "team", "--days", "14", "--reason", "Release regression load test", "--json"},
			TopUpCLIOptions{
				Credentials:  creds.Clone(),
				HTTPClient:   daemonSrv.Client(),
				LocalBaseURL: daemonSrv.URL,
				Stdout:       &stdout,
				Stderr:       &bytes.Buffer{},
				IsTTY:        &isTTY,
			},
		)
		if err != nil {
			t.Fatalf("runTopUpCommand #%d via daemon failed: %v", run+1, err)
		}
		var out BrokerTopUpResponse
		if err := json.Unmarshal(stdout.Bytes(), &out); err != nil {
			t.Fatalf("parse topup JSON output: %v (%s)", err, stdout.String())
		}
		if out.RequestID != "topup-via-daemon-77" || out.ScopeType != "team" || out.DurationDays != 14 {
			t.Fatalf("unexpected daemon topup response: %+v", out)
		}
	}

	if topupCalls.Load() != 2 {
		t.Fatalf("expected 2 upstream /me/topups calls, got %d", topupCalls.Load())
	}
	if tokenCalls.Load() != 1 {
		t.Fatalf("expected daemon to mint token ONCE and reuse for both CLI topups, got %d /token calls", tokenCalls.Load())
	}
}

// TestPermanentErrorParityAndDoctorChecks verifies P1-1:
// LOCAL_AUTH_DISABLED, TEAM_INACTIVE, DEVICE_NOT_FOUND, and CLIENT_VERSION_UNSUPPORTED
// are classified Permanent: true in proxy.go and reported as FAIL in doctorCheckLocalProxy.
func TestPermanentErrorParityAndDoctorChecks(t *testing.T) {
	cases := []struct {
		code       string
		wantStatus int
		wantSubstr string
	}{
		{"LOCAL_AUTH_DISABLED", http.StatusForbidden, "corporate SSO"},
		{"TEAM_INACTIVE", http.StatusForbidden, "inactive"},
		{"DEVICE_NOT_FOUND", http.StatusUnauthorized, "agy-connect login"},
		{"CLIENT_VERSION_UNSUPPORTED", http.StatusUpgradeRequired, "agy-connect update"},
	}

	for _, tc := range cases {
		raw := []byte(fmt.Sprintf(`{"code":%q,"error":"policy rejection","minClientVersion":"2.0.0"}`, tc.code))
		classified := classifyBrokerRefreshError(tc.wantStatus, raw, "https://portal.example.com")
		if classified == nil {
			t.Fatalf("%s: expected non-nil BrokerRefreshError", tc.code)
		}
		if !classified.Permanent {
			t.Fatalf("%s: expected Permanent=true", tc.code)
		}
		if classified.HTTPStatus != tc.wantStatus {
			t.Fatalf("%s: expected HTTP %d, got %d", tc.code, tc.wantStatus, classified.HTTPStatus)
		}
		if !strings.Contains(strings.ToLower(classified.Message), strings.ToLower(tc.wantSubstr)) {
			t.Fatalf("%s: expected message containing %q, got %q", tc.code, tc.wantSubstr, classified.Message)
		}

		// Verify doctorCheckLocalProxy marks each permanent error as FAIL.
		check := doctorCheckLocalProxy(8787, &StoredCredentials{DeviceID: "dev-1"}, func(int) (*HealthResponse, error) {
			return &HealthResponse{
				Status:           "ok",
				DeviceID:         "dev-1",
				LastErrorCode:    tc.code,
				LastErrorMessage: classified.Message,
			}, nil
		})
		if check.Status != DoctorStatusFail {
			t.Fatalf("doctorCheckLocalProxy(%s): expected FAIL, got %s (%s)", tc.code, check.Status, check.Message)
		}
	}
}

// TestUnifiedUsageSchemaAndOpusPricing verifies P1-2:
// LocalCallRecord emits & accepts both costUsd/estimatedCostUsd and statusCode/httpStatus,
// and fallback Opus pricing is aligned at $15.00 input / $1.50 cached / $75.00 output per 1M.
func TestUnifiedUsageSchemaAndOpusPricing(t *testing.T) {
	// 1. Unmarshaling VSIX-formatted record (costUsd + statusCode only) populates legacy fields too.
	vsixJSON := `{"requestId":"r1","timestamp":"2026-12-24T00:00:00Z","requestedModel":"claude-opus-4","servedModel":"claude-opus-4","budgetAction":"allowed","statusCode":200,"costUsd":0.09}`
	var rec LocalCallRecord
	if err := json.Unmarshal([]byte(vsixJSON), &rec); err != nil {
		t.Fatalf("Unmarshal VSIX LocalCallRecord: %v", err)
	}
	if rec.CostUsd != 0.09 || rec.EstimatedCostUsd != 0.09 {
		t.Fatalf("expected CostUsd=EstimatedCostUsd=0.09, got %v / %v", rec.CostUsd, rec.EstimatedCostUsd)
	}
	if rec.StatusCode != 200 || rec.HTTPStatus != 200 {
		t.Fatalf("expected StatusCode=HTTPStatus=200, got %d / %d", rec.StatusCode, rec.HTTPStatus)
	}

	// 2. Marshaling emits BOTH canonical and legacy keys.
	encoded, err := json.Marshal(rec)
	if err != nil {
		t.Fatalf("Marshal LocalCallRecord: %v", err)
	}
	var rawMap map[string]any
	_ = json.Unmarshal(encoded, &rawMap)
	for _, key := range []string{"costUsd", "estimatedCostUsd", "statusCode", "httpStatus"} {
		if _, ok := rawMap[key]; !ok {
			t.Fatalf("expected JSON key %q in LocalCallRecord output: %s", key, string(encoded))
		}
	}

	// 3. Opus fallback pricing: 1M input ($15) + 1M cached ($1.50) + 1M output ($75) = $91.50.
	opusCost := estimateTokenCostUSD("claude-opus-4-6", 1_000_000, 1_000_000, 1_000_000, 0)
	if opusCost != 91.5 {
		t.Fatalf("expected Opus fallback cost $91.50, got $%.4f", opusCost)
	}
}

// TestCorporateCABundleLoading verifies P1-3:
// Custom corporate CA PEM loaded from AGY_CORP_CA_BUNDLE or admin_settings.json `caCertPath`
// enables verified TLS handshakes against an internal HTTPS server signed by that CA.
func TestCorporateCABundleLoading(t *testing.T) {
	tlsSrv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(`{"ok":true}`))
	}))
	t.Cleanup(tlsSrv.Close)

	certPEM := pem.EncodeToMemory(&pem.Block{
		Type:  "CERTIFICATE",
		Bytes: tlsSrv.Certificate().Raw,
	})
	tmpDir := t.TempDir()
	caFile := filepath.Join(tmpDir, "corp-ca.pem")
	if err := os.WriteFile(caFile, certPEM, 0o644); err != nil {
		t.Fatalf("write corp-ca.pem: %v", err)
	}
	adminSettingsFile := filepath.Join(tmpDir, "admin_settings.json")
	adminJSON, _ := json.Marshal(map[string]any{"caCertPath": caFile})
	if err := os.WriteFile(adminSettingsFile, adminJSON, 0o644); err != nil {
		t.Fatalf("write admin_settings.json: %v", err)
	}

	// 1. Load via AGY_CORP_CA_BUNDLE env path.
	poolEnv, err := loadCorporateRootCAsFromPaths(caFile, nil)
	if err != nil || poolEnv == nil {
		t.Fatalf("loadCorporateRootCAsFromPaths(env): pool=%v err=%v", poolEnv, err)
	}
	// 2. Load via admin_settings.json caCertPath.
	poolMDM, err := loadCorporateRootCAsFromPaths("", []string{adminSettingsFile})
	if err != nil || poolMDM == nil {
		t.Fatalf("loadCorporateRootCAsFromPaths(mdm): pool=%v err=%v", poolMDM, err)
	}

	// Verify real TLS handshake succeeds using the loaded pool!
	client := &http.Client{
		Transport: &http.Transport{
			TLSClientConfig: &tls.Config{
				MinVersion: tls.VersionTLS12,
				RootCAs:    poolMDM,
			},
		},
	}
	resp, err := client.Get(tlsSrv.URL)
	if err != nil {
		t.Fatalf("TLS GET with loaded corporate CA failed: %v", err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("expected HTTP 200, got %d", resp.StatusCode)
	}
}

// TestPinnedBrokerHostsEnforcedOnLoginAndWorkload verifies P1-4 / P1-5:
// Both `runBootstrapEnrollment` (used by `cmdLogin`) and `runWorkloadLogin` reject
// non-allowlisted hosts before making any network calls, and `writeHeadlessWorkloadConfig`
// exports Authorization OTLP headers + http/json protocol.
func TestPinnedBrokerHostsEnforcedOnLoginAndWorkload(t *testing.T) {
	home := t.TempDir()

	// 1. runBootstrapEnrollment rejects untrusted broker host when PinnedHostsCSV is set.
	err := runBootstrapEnrollment(enrollmentOptions{
		BrokerURL:      "https://evil.example.net/agy-broker",
		Port:           8787,
		NoService:      true,
		PinnedHostsCSV: "ai.example.com,*.trusted.example.com",
		HomeDir:        home,
		Store:          NewMemorySecretStore(nil),
	})
	if err == nil || !strings.Contains(err.Error(), "pinned host policy") {
		t.Fatalf("expected pinned host policy rejection on login, got: %v", err)
	}

	// 2. runWorkloadLogin rejects untrusted gateway host when PinnedHostsCSV is set.
	_, err = runWorkloadLogin(context.Background(), workloadLoginOptions{
		GatewayURL:     "https://untrusted.example.net",
		OIDCToken:      "eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJ0ZXN0In0.c2ln",
		SAID:           "sa-ci-1",
		PinnedHostsCSV: "*.trusted.example.com",
		HomeDir:        home,
	})
	if err == nil || !strings.Contains(err.Error(), "pinned host policy") {
		t.Fatalf("expected pinned host policy rejection on workload login, got: %v", err)
	}

	// 3. writeHeadlessWorkloadConfig exports OTLP Authorization header + http/json protocol.
	cfgMgr := NewConfigManager(home)
	tok := "agy_bt_workload_token_123"
	if err := writeHeadlessWorkloadConfig(cfgMgr, "https://gw.trusted.example.com", tok, nil, false); err != nil {
		t.Fatalf("writeHeadlessWorkloadConfig: %v", err)
	}
	envRaw, err := os.ReadFile(cfgMgr.GatewayEnvPath())
	if err != nil {
		t.Fatalf("read gateway.env: %v", err)
	}
	envText := string(envRaw)
	if !strings.Contains(envText, "ANTIGRAVITY_OTEL_EXPORTER_OTLP_PROTOCOL='http/json'") {
		t.Fatalf("expected http/json OTLP protocol in headless gateway.env, got:\n%s", envText)
	}
	if !strings.Contains(envText, "ANTIGRAVITY_OTEL_EXPORTER_OTLP_HEADERS='Authorization=Bearer "+tok+"'") {
		t.Fatalf("expected Authorization=Bearer OTLP header in headless gateway.env, got:\n%s", envText)
	}
}

// TestListProfilesDiscoversWindowsDPAPIFiles verifies P1-8:
// ListProfiles scans %LOCALAPPDATA%\Antigravity\agy-connect\*.dpapi for default & named profiles.
func TestListProfilesDiscoversWindowsDPAPIFiles(t *testing.T) {
	home := t.TempDir()
	localApp := filepath.Join(home, "LocalAppData")
	t.Setenv("LOCALAPPDATA", localApp)
	t.Setenv(ProfileEnvVar, "")

	dpapiDir := filepath.Join(localApp, "Antigravity", "agy-connect")
	if err := os.MkdirAll(dpapiDir, 0o700); err != nil {
		t.Fatalf("mkdir dpapiDir: %v", err)
	}
	if err := os.WriteFile(filepath.Join(dpapiDir, "credentials.dpapi"), []byte("opaque-dpapi-default\n"), 0o600); err != nil {
		t.Fatalf("write default dpapi: %v", err)
	}
	if err := os.WriteFile(filepath.Join(dpapiDir, "credentials.staging.dpapi"), []byte("opaque-dpapi-staging\n"), 0o600); err != nil {
		t.Fatalf("write staging dpapi: %v", err)
	}

	profiles, err := ListProfiles(home)
	if err != nil {
		t.Fatalf("ListProfiles: %v", err)
	}
	found := map[string]ProfileInfo{}
	for _, p := range profiles {
		found[p.Name] = p
	}
	if !found["default"].Enrolled {
		t.Fatalf("expected default profile marked Enrolled from credentials.dpapi: %+v", found["default"])
	}
	if !found["staging"].Enrolled || !strings.HasSuffix(found["staging"].FilePath, "credentials.staging.dpapi") {
		t.Fatalf("expected staging profile discovered from credentials.staging.dpapi: %+v", found["staging"])
	}
}

// TestSelfUpdateUnwritablePathAndServiceRestart verifies P1-8 update hardening.
func TestSelfUpdateUnwritablePathAndServiceRestart(t *testing.T) {
	// 1. Unwritable directory produces actionable sudo / package-manager error hint.
	if runtime.GOOS != "windows" && os.Geteuid() != 0 {
		roDir := filepath.Join(t.TempDir(), "readonly-bin")
		if err := os.MkdirAll(roDir, 0o555); err != nil {
			t.Fatalf("mkdir roDir: %v", err)
		}
		t.Cleanup(func() { _ = os.Chmod(roDir, 0o755) })
		err := atomicReplaceBinary(filepath.Join(roDir, "agy-connect"), []byte("binary-data"))
		if err == nil || (!strings.Contains(err.Error(), "sudo") && !strings.Contains(err.Error(), "package manager")) {
			t.Fatalf("expected actionable permission hint for unwritable install dir, got: %v", err)
		}
	}

	// 2. Successful self-update invokes RestartServiceFn and populates ServiceRestarted.
	binPayload := []byte("#!/bin/sh\necho agy-connect 2.1.0\n")
	sum := sha256.Sum256(binPayload)
	sumHex := hex.EncodeToString(sum[:])
	binName, err := ExpectedBinaryFilename(runtime.GOOS, runtime.GOARCH)
	if err != nil {
		t.Fatalf("ExpectedBinaryFilename: %v", err)
	}
	checksumsText := []byte(fmt.Sprintf("%s  %s\n", sumHex, binName))
	pubKey, privKey, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatalf("generate ed25519 key: %v", err)
	}
	sigB64 := base64.StdEncoding.EncodeToString(ed25519.Sign(privKey, checksumsText))
	pubKeyB64 := base64.StdEncoding.EncodeToString(pubKey)

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/agy-broker/setup/manifest":
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(SetupManifest{
				LatestVersion: "2.1.0",
				ChecksumsURL:  "/agy-broker/setup/checksums.txt",
				Artifacts: []SetupManifestArtifact{
					{Kind: "binary", OS: runtime.GOOS, Arch: runtime.GOARCH, Filename: binName, SHA256: sumHex, DownloadURL: "/agy-broker/setup/bin"},
				},
			})
		case "/agy-broker/setup/checksums.txt":
			_, _ = w.Write(checksumsText)
		case "/agy-broker/setup/checksums.txt.ed25519":
			_, _ = w.Write([]byte(sigB64))
		case "/agy-broker/setup/bin":
			_, _ = w.Write(binPayload)
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(srv.Close)

	targetBin := filepath.Join(t.TempDir(), "agy-connect")
	if err := os.WriteFile(targetBin, []byte("old-binary"), 0o755); err != nil {
		t.Fatalf("seed targetBin: %v", err)
	}

	restartedCalled := false
	res, err := RunSelfUpdate(context.Background(), UpdateOptions{
		GatewayURL:                srv.URL,
		CurrentVersion:            "2.0.0",
		ExecutablePath:            targetBin,
		HTTPClient:                srv.Client(),
		RestartService:            true,
		UpdateSigningPublicKeyB64: pubKeyB64,
		AllowInsecureLocalhost:    true,
		RestartServiceFn: func(string) (bool, string) {
			restartedCalled = true
			return true, "restarted test service"
		},
	})
	if err != nil {
		t.Fatalf("RunSelfUpdate: %v", err)
	}
	if !res.Updated || !restartedCalled || !res.ServiceRestarted {
		t.Fatalf("expected updated binary and service restart, got: %+v (called=%v)", res, restartedCalled)
	}
}
