package main

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"runtime"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func TestRelease2LoginClearsVSCodeRoutingAndPreservesOriginalBackup(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(deviceCompleteResponse{
			DeviceID:     "dev-r2-takeover",
			AccessToken:  "agy_bt_r2",
			RefreshToken: "rt-r2",
			ExpiresIn:    900,
			GatewayURL:   "http://" + r.Host,
			BrokerURL:    "http://" + r.Host + "/agy-broker",
			UserEmail:    "dev@example.com",
		})
	}))
	defer srv.Close()

	home := t.TempDir()
	cfgMgr := NewConfigManager(home)
	trueOrig := `{"theme":"solarized","gateway":{"url":"https://mine.example.com","apiKey":"sk-mine"}}` + "\n"
	extCfg := `{"theme":"solarized","gateway":{"enabled":true,"url":"http://127.0.0.1:45671","apiKey":"local-broker-managed"}}` + "\n"
	manifestPath := filepath.Join(cfgMgr.BackupDir(), "manifest.json")
	routingPath := filepath.Join(cfgMgr.AntigravityConfigDir(), "vscode-routing.json")

	if err := writeFileAtomic(cfgMgr.GeminiConfigPath(), []byte(extCfg), 0o600, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := writeFileAtomic(cfgMgr.BackupConfigPath(), []byte(trueOrig), 0o600, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := writeFileAtomic(manifestPath, []byte(`{"existedBefore":true}`), 0o600, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := writeFileAtomic(routingPath, []byte(`{"port":45671}`), 0o600, 0o700); err != nil {
		t.Fatal(err)
	}

	port, err := findAvailableLoopbackPort(22100)
	if err != nil {
		t.Fatal(err)
	}
	var stdout, stderr bytes.Buffer
	if err := runBootstrapEnrollment(enrollmentOptions{
		ControlPlaneURL:        srv.URL,
		BrokerURL:              srv.URL + "/agy-broker",
		BootstrapCode:          "BootstrapCode_R2",
		Port:                   port,
		NoService:              true,
		NoOtel:                 true,
		AllowInsecureLocalhost: true,
		HomeDir:                home,
		Store:                  NewMemorySecretStore(nil),
		HTTPClient:             srv.Client(),
		Stdout:                 &stdout,
		Stderr:                 &stderr,
	}); err != nil {
		t.Fatalf("runBootstrapEnrollment: %v", err)
	}

	if _, err := os.Stat(manifestPath); !os.IsNotExist(err) {
		t.Fatalf("expected backups/manifest.json removed, err=%v", err)
	}
	if _, err := os.Stat(routingPath); !os.IsNotExist(err) {
		t.Fatalf("expected vscode-routing.json removed, err=%v", err)
	}
	if got := mustRead(t, cfgMgr.BackupConfigPath()); got != trueOrig {
		t.Fatalf("original-config.json was overwritten: %q, want %q", got, trueOrig)
	}
	if _, err := os.Stat(cfgMgr.BackupMetadataPath()); err != nil {
		t.Fatalf("expected metadata.json kept: %v", err)
	}
	if !strings.Contains(stdout.String(), "AI Enterprise Gateway enrollment complete.") {
		t.Fatalf("expected rebranded enrollment message, got:\n%s", stdout.String())
	}
	if strings.Contains(stdout.String(), "Antigravity Connect") {
		t.Fatalf("unexpected legacy brand in stdout:\n%s", stdout.String())
	}
}

func TestRelease2VerifyRouteEndpoint(t *testing.T) {
	var upstreamMode atomic.Value
	upstreamMode.Store("ok")
	var upstreamCalls atomic.Int32

	proxySrv, _, _, _, _, localSecret := setupTestProxyFixture(t, func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/v1/models" {
			http.NotFound(w, r)
			return
		}
		n := upstreamCalls.Add(1)
		if !strings.HasPrefix(r.Header.Get("Authorization"), "Bearer "+BrokerTokenPrefix) || r.Header.Get("DPoP") == "" {
			http.Error(w, "missing auth", http.StatusUnauthorized)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		switch upstreamMode.Load().(string) {
		case "ok":
			_, _ = w.Write([]byte(`{"data":[{"id":"gemini-4-neon"},{"id":"claude-sonnet"},{"id":"gemini-4-neon"}],"models":[{"name":"models/gemini-4-hydrogen"}]}`))
		case "retry401":
			if n == 1 {
				w.WriteHeader(http.StatusUnauthorized)
				_, _ = w.Write([]byte(`{"error":"expired"}`))
				return
			}
			_, _ = w.Write([]byte(`{"data":[{"id":"gemini-4-neon"}]}`))
		case "nonjson":
			_, _ = w.Write([]byte(`<html>login</html>`))
		case "err500":
			w.WriteHeader(http.StatusInternalServerError)
			_, _ = w.Write([]byte(`{"code":"UPSTREAM_DOWN","message":"gateway unavailable"}`))
		}
	})
	client := proxySrv.Client()

	// Missing secret -> 401
	resp, err := client.Get(proxySrv.URL + "/_agy_connect/verify-route")
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("missing secret: got %d, want 401", resp.StatusCode)
	}

	// Copilot CLI key cannot call verify-route -> 401
	req, _ := http.NewRequest(http.MethodGet, proxySrv.URL+"/_agy_connect/verify-route", nil)
	req.Header.Set("Authorization", "Bearer "+deriveCopilotCLIKey(localSecret))
	resp, err = client.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("copilot key: got %d, want 401", resp.StatusCode)
	}

	// POST -> 405
	req, _ = http.NewRequest(http.MethodPost, proxySrv.URL+"/_agy_connect/verify-route", nil)
	req.Header.Set(LocalSecretHeaderName, localSecret)
	resp, err = client.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusMethodNotAllowed {
		t.Fatalf("POST verify-route: got %d, want 405", resp.StatusCode)
	}

	// Happy path
	req, _ = http.NewRequest(http.MethodGet, proxySrv.URL+"/_agy_connect/verify-route", nil)
	req.Header.Set(LocalSecretHeaderName, localSecret)
	resp, err = client.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	var payload map[string]any
	_ = json.NewDecoder(resp.Body).Decode(&payload)
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("GET verify-route: got %d %+v", resp.StatusCode, payload)
	}
	wantIDs := []any{"claude-sonnet", "gemini-4-hydrogen", "gemini-4-neon"}
	if payload["ok"] != true || payload["modelCount"] != float64(3) || !reflect.DeepEqual(payload["modelIds"], wantIDs) {
		t.Fatalf("unexpected verify-route payload: %+v", payload)
	}

	// Retries once on 401
	upstreamCalls.Store(0)
	upstreamMode.Store("retry401")
	req, _ = http.NewRequest(http.MethodGet, proxySrv.URL+"/_agy_connect/verify-route", nil)
	req.Header.Set(LocalSecretHeaderName, localSecret)
	resp, err = client.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK || upstreamCalls.Load() != 2 {
		t.Fatalf("expected 401 retry to succeed (status=%d calls=%d)", resp.StatusCode, upstreamCalls.Load())
	}

	// Non-JSON response -> 502 ok=false
	upstreamMode.Store("nonjson")
	req, _ = http.NewRequest(http.MethodGet, proxySrv.URL+"/_agy_connect/verify-route", nil)
	req.Header.Set(LocalSecretHeaderName, localSecret)
	resp, err = client.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	payload = nil
	_ = json.NewDecoder(resp.Body).Decode(&payload)
	resp.Body.Close()
	if resp.StatusCode != http.StatusBadGateway || payload["ok"] != false {
		t.Fatalf("expected 502 ok=false for non-JSON, got %d %+v", resp.StatusCode, payload)
	}

	// Upstream 500 -> 502 with code & error
	upstreamMode.Store("err500")
	req, _ = http.NewRequest(http.MethodGet, proxySrv.URL+"/_agy_connect/verify-route", nil)
	req.Header.Set(LocalSecretHeaderName, localSecret)
	resp, err = client.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	payload = nil
	_ = json.NewDecoder(resp.Body).Decode(&payload)
	resp.Body.Close()
	if resp.StatusCode != http.StatusBadGateway || payload["code"] != "UPSTREAM_DOWN" || payload["error"] != "gateway unavailable" {
		t.Fatalf("unexpected 500 verify-route payload: %d %+v", resp.StatusCode, payload)
	}
}

func TestRelease2DoctorClockSkew(t *testing.T) {
	serverTime := time.Date(2026, 6, 1, 12, 0, 0, 0, time.UTC)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/api/v1/health" {
			w.Header().Set("Date", serverTime.Format(http.TimeFormat))
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte(`{"ok":true}`))
			return
		}
		http.NotFound(w, r)
	}))
	defer srv.Close()

	creds := &StoredCredentials{ControlPlaneURL: srv.URL}
	cases := []struct {
		name       string
		localTime  time.Time
		wantStatus string
		wantMsg    string
	}{
		{"in sync", serverTime.Add(45 * time.Second), DoctorStatusPass, "45s offset"},
		{"boundary 120s", serverTime.Add(120 * time.Second), DoctorStatusPass, "120s offset"},
		{"16 minutes ahead", serverTime.Add(16 * time.Minute), DoctorStatusWarn, "Your computer's clock is 16 minutes ahead."},
		{"5 minutes behind", serverTime.Add(-5 * time.Minute), DoctorStatusWarn, "Your computer's clock is 5 minutes behind."},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got := doctorCheckClockSkew(context.Background(), srv.Client(), creds, func() time.Time { return tc.localTime })
			if got.Status != tc.wantStatus || !strings.Contains(got.Message, tc.wantMsg) {
				t.Fatalf("got %+v, want status=%s containing %q", got, tc.wantStatus, tc.wantMsg)
			}
		})
	}
}

func TestRelease2ProxyTransportTimeoutAndOccupiedPortFallback(t *testing.T) {
	proxyClient := newProxyHTTPClient()
	if tr, ok := proxyClient.Transport.(*http.Transport); !ok || tr.ResponseHeaderTimeout != 0 {
		t.Fatalf("expected proxy client ResponseHeaderTimeout=0, got %+v", proxyClient.Transport)
	}
	brokerClient := newUpstreamHTTPClient()
	if tr, ok := brokerClient.Transport.(*http.Transport); !ok || tr.ResponseHeaderTimeout <= 0 || tr.ResponseHeaderTimeout > 2*time.Minute {
		t.Fatalf("expected bounded broker client ResponseHeaderTimeout, got %+v", brokerClient.Transport)
	}

	// Simulate another non-agy-connect HTTP server (e.g. wrangler dev) occupying the target port.
	otherSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.NotFound(w, r)
	}))
	defer otherSrv.Close()
	occupiedPort := otherSrv.Listener.Addr().(*net.TCPAddr).Port

	brokerSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(deviceCompleteResponse{
			DeviceID:     "dev-r2-port",
			AccessToken:  "agy_bt_r2_port",
			RefreshToken: "rt-r2-port",
			ExpiresIn:    900,
			GatewayURL:   "http://" + r.Host,
			BrokerURL:    "http://" + r.Host + "/agy-broker",
			UserEmail:    "dev@example.com",
		})
	}))
	defer brokerSrv.Close()

	store := NewMemorySecretStore(nil)
	home := t.TempDir()
	var installedPort int
	var stdout, stderr bytes.Buffer
	err := runBootstrapEnrollment(enrollmentOptions{
		ControlPlaneURL:        brokerSrv.URL,
		BrokerURL:              brokerSrv.URL + "/agy-broker",
		BootstrapCode:          "BootstrapCode_Occupied",
		Port:                   occupiedPort,
		NoOtel:                 true,
		AllowInsecureLocalhost: true,
		HomeDir:                home,
		Store:                  store,
		HTTPClient:             brokerSrv.Client(),
		InstallSvc: func(_ string, port int, _ string) (*ServiceInstallResult, error) {
			installedPort = port
			return &ServiceInstallResult{Manager: "test-svc", Target: "unit", Started: false}, nil
		},
		Stdout: &stdout,
		Stderr: &stderr,
	})
	if err != nil {
		t.Fatalf("runBootstrapEnrollment: %v", err)
	}
	if installedPort == occupiedPort || installedPort == 0 {
		t.Fatalf("expected fallback port distinct from occupied %d, got %d", occupiedPort, installedPort)
	}
	cfgPort, _, err := readLocalGatewayConfig(NewConfigManager(home).GeminiConfigPath())
	if err != nil || cfgPort != installedPort {
		t.Fatalf("config.json port=%d err=%v, want %d", cfgPort, err, installedPort)
	}
	if !strings.Contains(stderr.String(), "another program") {
		t.Fatalf("expected warning about occupied port, got:\n%s", stderr.String())
	}
}

func TestRelease2RevertRestoresOriginalKeysPreservesNonManagedAndSymlink(t *testing.T) {
	t.Run("restores original gateway and models into user-edited config.json and survives second revert", func(t *testing.T) {
		home := t.TempDir()
		mgr := &ConfigManager{HomeDir: home, ShellProfiles: []string{filepath.Join(home, ".bashrc")}, GOOS: "linux"}
		orig := `{
  "theme": "light",
  "gateway": {"enabled": true, "url": "https://my-gw.example.com", "apiKey": "sk-user-own"},
  "models": {"defaultModelId": "my-custom-model"}
}
`
		if err := writeFileAtomic(mgr.GeminiConfigPath(), []byte(orig), 0o600, 0o700); err != nil {
			t.Fatal(err)
		}
		if err := mgr.ApplyConfig(ApplyConfigOptions{Port: 8787, LocalSecret: "sec-r2", NoOtel: true}); err != nil {
			t.Fatal(err)
		}
		// User adds a plugin while signed in.
		var edited map[string]any
		_ = json.Unmarshal([]byte(mustRead(t, mgr.GeminiConfigPath())), &edited)
		edited["plugins"] = map[string]any{"lint": true}
		rawEdited, _ := json.MarshalIndent(edited, "", "  ")
		if err := writeFileAtomic(mgr.GeminiConfigPath(), rawEdited, 0o600, 0o700); err != nil {
			t.Fatal(err)
		}

		if _, err := mgr.Revert(); err != nil {
			t.Fatalf("first Revert: %v", err)
		}
		checkRestored := func(label string) {
			t.Helper()
			var got map[string]any
			if err := json.Unmarshal([]byte(mustRead(t, mgr.GeminiConfigPath())), &got); err != nil {
				t.Fatalf("%s: parse config: %v", label, err)
			}
			gw, _ := got["gateway"].(map[string]any)
			models, _ := got["models"].(map[string]any)
			plugins, _ := got["plugins"].(map[string]any)
			if gw["url"] != "https://my-gw.example.com" || gw["apiKey"] != "sk-user-own" {
				t.Fatalf("%s: original gateway not preserved: %+v", label, gw)
			}
			if models["defaultModelId"] != "my-custom-model" {
				t.Fatalf("%s: original models not preserved: %+v", label, models)
			}
			if plugins["lint"] != true || got["theme"] != "light" {
				t.Fatalf("%s: user edits not preserved: %+v", label, got)
			}
		}
		checkRestored("first revert")

		// Second revert without backup must NOT delete user's own gateway/models.
		if _, err := mgr.Revert(); err != nil {
			t.Fatalf("second Revert: %v", err)
		}
		checkRestored("second revert")
	})

	t.Run("without backup never removes non-managed gateway including 127.0.0.1 with user apiKey", func(t *testing.T) {
		for _, raw := range []string{
			`{"theme":"dark","gateway":{"url":"https://own.example.com","apiKey":"local-broker-managed"},"models":{"defaultModelId":"m"}}`,
			`{"theme":"dark","gateway":{"url":"http://127.0.0.1:9000","apiKey":"sk-personal"},"models":{"defaultModelId":"m"}}`,
			`{"theme":"dark","models":{"defaultModelId":"m"}}`,
		} {
			home := t.TempDir()
			mgr := &ConfigManager{HomeDir: home, ShellProfiles: []string{filepath.Join(home, ".bashrc")}, GOOS: "linux"}
			if err := writeFileAtomic(mgr.GeminiConfigPath(), []byte(raw), 0o600, 0o700); err != nil {
				t.Fatal(err)
			}
			if _, err := mgr.Revert(); err != nil {
				t.Fatalf("Revert: %v", err)
			}
			if got := mustRead(t, mgr.GeminiConfigPath()); got != raw {
				t.Fatalf("non-managed config was modified:\ngot:  %s\nwant: %s", got, raw)
			}
		}
	})

	t.Run("preserves symlink on ApplyConfig, SyncAllowedModels, and Revert", func(t *testing.T) {
		if runtime.GOOS == "windows" {
			t.Skip("symlinks require privileges on Windows")
		}
		home := t.TempDir()
		mgr := &ConfigManager{HomeDir: home, ShellProfiles: []string{filepath.Join(home, ".bashrc")}, GOOS: "linux"}
		dotfilesDir := filepath.Join(home, "dotfiles")
		target := filepath.Join(dotfilesDir, "config.json")
		if err := os.MkdirAll(dotfilesDir, 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.MkdirAll(mgr.GeminiConfigDir(), 0o700); err != nil {
			t.Fatal(err)
		}
		orig := `{"theme":"dotfiles"}` + "\n"
		if err := os.WriteFile(target, []byte(orig), 0o600); err != nil {
			t.Fatal(err)
		}
		if err := os.Symlink(target, mgr.GeminiConfigPath()); err != nil {
			t.Fatal(err)
		}
		assertSymlink := func(stage string) {
			t.Helper()
			info, err := os.Lstat(mgr.GeminiConfigPath())
			if err != nil || info.Mode()&os.ModeSymlink == 0 {
				t.Fatalf("%s: expected config.json to remain a symlink, info=%v err=%v", stage, info, err)
			}
		}

		if err := mgr.ApplyConfig(ApplyConfigOptions{Port: 8787, LocalSecret: "sec-link", NoOtel: true}); err != nil {
			t.Fatal(err)
		}
		assertSymlink("after ApplyConfig")
		if !strings.Contains(mustRead(t, target), "http://127.0.0.1:8787") {
			t.Fatalf("symlink target was not updated: %s", mustRead(t, target))
		}

		if _, err := mgr.SyncAllowedModels([]AllowedModelEntry{{ModelID: "gemini-4-neon", DisplayName: "Neon", Provider: "google"}}); err != nil {
			t.Fatal(err)
		}
		assertSymlink("after SyncAllowedModels")

		if _, err := mgr.Revert(); err != nil {
			t.Fatal(err)
		}
		assertSymlink("after Revert")
		if got := mustRead(t, target); got != orig {
			t.Fatalf("symlink target after Revert = %q, want %q", got, orig)
		}
	})
}

func TestRelease2CopilotCLICWDAttributionAndSessionHeader(t *testing.T) {
	clearAttributionCache()
	t.Cleanup(clearAttributionCache)

	// Daemon lives in "website" repo with daemon-level env vars that must NEVER leak to Copilot CLI.
	daemonRepo := filepath.Join(t.TempDir(), "website")
	if err := os.MkdirAll(filepath.Join(daemonRepo, ".git"), 0o755); err != nil {
		t.Fatal(err)
	}
	writeTestFile(t, filepath.Join(daemonRepo, ".git", "config"), "[remote \"origin\"]\n\turl = git@github.com:acme/website.git\n")
	writeTestFile(t, filepath.Join(daemonRepo, ".agy-project"), "project: web-site\nteam: team-website\n")

	// Copilot CLI runs in "payments" repo.
	paymentsRepo := filepath.Join(t.TempDir(), "payments")
	if err := os.MkdirAll(filepath.Join(paymentsRepo, ".git"), 0o755); err != nil {
		t.Fatal(err)
	}
	writeTestFile(t, filepath.Join(paymentsRepo, ".git", "config"), "[remote \"origin\"]\n\turl = https://github.com/acme/payments.git\n")
	writeTestFile(t, filepath.Join(paymentsRepo, ".agy-project"), "project: payments-api\nteam: team-payments\n")

	t.Setenv("AGY_REPO_SLUG", "env/leaked-repo")
	t.Setenv("AGY_PROJECT_TAG", "env-leaked-project")
	t.Setenv("AGY_TEAM_ID", "env-leaked-team")

	var lastHeader http.Header
	priv, _ := GenerateP256KeyPair()
	pkcs8, _ := EncodePrivateKeyPKCS8Base64(priv)
	clock := &testClock{now: time.Unix(1760000000, 0).UTC()}
	const localSecret = "r2-copilot-cwd-secret"

	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/agy-broker/token" {
			_ = json.NewEncoder(w).Encode(TokenRefreshResponse{
				DeviceID: "dev-cwd", AccessToken: makeFakeBrokerJWT(clock.Now().Add(time.Hour), 1), RefreshToken: "rt-1", ExpiresIn: 3600,
			})
			return
		}
		lastHeader = r.Header.Clone()
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(`{"id":"ok"}`))
	}))
	defer upstream.Close()

	creds := &StoredCredentials{
		DevicePrivateKeyPKCS8: pkcs8,
		DeviceID:              "dev-cwd",
		RefreshToken:          "rt-0",
		BrokerURL:             upstream.URL + "/agy-broker",
		GatewayURL:            upstream.URL,
		LocalSecret:           localSecret,
	}
	tm, err := NewTokenManager(NewMemorySecretStore(creds), creds, upstream.Client())
	if err != nil {
		t.Fatal(err)
	}
	tm.nowFn = clock.Now
	proxy := NewLoopbackProxy(tm, upstream.Client())
	proxy.SetWorkDir(daemonRepo)
	proxySrv := httptest.NewServer(proxy)
	defer proxySrv.Close()

	key := deriveCopilotCLIKey(localSecret)

	// 1. Plain key: accepted, ZERO daemon repo/project/team leakage, maps x-client-session-id.
	resp, body := callProxy(t, http.MethodPost, proxySrv.URL+"/v1/chat/completions", "{}", map[string]string{
		"Authorization":       "Bearer " + key,
		"X-Client-Session-Id": "sess-plain-1",
	})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("plain key: HTTP %d %s", resp.StatusCode, body)
	}
	if lastHeader.Get(AttributionRepoHeader) != "" || lastHeader.Get(AttributionProjectHeader) != "" || lastHeader.Get(AttributionTeamHeader) != "" {
		t.Fatalf("plain key leaked attribution: repo=%q project=%q team=%q",
			lastHeader.Get(AttributionRepoHeader), lastHeader.Get(AttributionProjectHeader), lastHeader.Get(AttributionTeamHeader))
	}
	if lastHeader.Get(AttributionConversationHeader) != "sess-plain-1" {
		t.Fatalf("expected X-AGY-Conversation-Id=sess-plain-1, got %q", lastHeader.Get(AttributionConversationHeader))
	}

	// 2. Extended key with paymentsRepo cwd (including output of actual POSIX command when not Windows).
	encodedPayments := base64.RawURLEncoding.EncodeToString([]byte(paymentsRepo))
	token := key + "." + encodedPayments
	if runtime.GOOS != "windows" {
		m := newCopilotManager(t, nil)
		writeTestFile(t, m.CopilotCLIKeyPath(), key+"\n")
		cmd := exec.Command("sh", "-c", copilotKeyCommand(runtime.GOOS, m.CopilotCLIKeyPath()))
		cmd.Dir = paymentsRepo
		out, err := cmd.CombinedOutput()
		if err != nil {
			t.Fatalf("run copilotKeyCommand: %v (%s)", err, out)
		}
		token = strings.TrimSpace(string(out))
	}
	resp, body = callProxy(t, http.MethodPost, proxySrv.URL+"/v1/chat/completions", "{}", map[string]string{
		"Authorization":       "Bearer " + token,
		"X-Client-Session-Id": "sess-pay-2",
	})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("extended key: HTTP %d %s", resp.StatusCode, body)
	}
	if lastHeader.Get(AttributionRepoHeader) != "acme/payments" ||
		lastHeader.Get(AttributionProjectHeader) != "payments-api" ||
		lastHeader.Get(AttributionTeamHeader) != "team-payments" ||
		lastHeader.Get(AttributionConversationHeader) != "sess-pay-2" {
		t.Fatalf("unexpected payments attribution: repo=%q project=%q team=%q conv=%q",
			lastHeader.Get(AttributionRepoHeader), lastHeader.Get(AttributionProjectHeader),
			lastHeader.Get(AttributionTeamHeader), lastHeader.Get(AttributionConversationHeader))
	}

	// 3. Trailing newline from `pwd | base64` is also decoded cleanly.
	withNewline := key + "." + base64.RawURLEncoding.EncodeToString([]byte(paymentsRepo+"\n"))
	resp, _ = callProxy(t, http.MethodPost, proxySrv.URL+"/v1/chat/completions", "{}", map[string]string{
		"Authorization": "Bearer " + withNewline,
	})
	if resp.StatusCode != http.StatusOK || lastHeader.Get(AttributionRepoHeader) != "acme/payments" {
		t.Fatalf("trailing newline cwd failed: status=%d repo=%q", resp.StatusCode, lastHeader.Get(AttributionRepoHeader))
	}

	// 4. Invalid / nonexistent / NUL / oversized / relative cwd segments do not leak daemon repo and do not 401.
	badCWDs := []string{
		"!!!not-base64!!!",
		base64.RawURLEncoding.EncodeToString([]byte(paymentsRepo + "\x00bad")),
		base64.RawURLEncoding.EncodeToString([]byte(filepath.Join(t.TempDir(), "does-not-exist"))),
		base64.RawURLEncoding.EncodeToString([]byte("relative/path")),
		base64.RawURLEncoding.EncodeToString(bytes.Repeat([]byte("a"), 5000)),
	}
	for _, bad := range badCWDs {
		lastHeader = nil
		resp, _ = callProxy(t, http.MethodPost, proxySrv.URL+"/v1/chat/completions", "{}", map[string]string{
			"Authorization": "Bearer " + key + "." + bad,
		})
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("bad cwd %q returned HTTP %d, want 200 with empty attribution", bad, resp.StatusCode)
		}
		if lastHeader.Get(AttributionRepoHeader) != "" || lastHeader.Get(AttributionTeamHeader) != "" {
			t.Fatalf("bad cwd %q leaked repo=%q team=%q", bad, lastHeader.Get(AttributionRepoHeader), lastHeader.Get(AttributionTeamHeader))
		}
	}

	// 5. Tampered HMAC before dot -> 401.
	badKey := strings.Repeat("0", len(key)) + "." + encodedPayments
	resp, _ = callProxy(t, http.MethodPost, proxySrv.URL+"/v1/chat/completions", "{}", map[string]string{
		"Authorization": "Bearer " + badKey,
	})
	if resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("tampered HMAC with valid cwd: got %d, want 401", resp.StatusCode)
	}
}

func TestRelease2CopilotDefaultModelOpusAliasAndWriteOrder(t *testing.T) {
	t.Run("C14b claude-opus-5-6 and 5.6 include modelId alias", func(t *testing.T) {
		m := newCopilotManager(t, nil)
		models, err := parseCopilotModels([]byte(`{"data":[
			{"id":"claude-opus-5-6","display_name":"Claude Opus 5.6"},
			{"id":"claude-opus-5.6-20261201","display_name":"Claude Opus 5.6 Dated"},
			{"id":"gemini-4-neon","display_name":"Gemini 4 Neon"}
		]}`))
		if err != nil {
			t.Fatal(err)
		}
		if models[0].ModelID != "claude-opus-5.5" || models[1].ModelID != "claude-opus-5.5" || models[2].ModelID != "" {
			t.Fatalf("unexpected modelId aliases: %+v", models)
		}
		if _, err := m.AddCopilotCLI(8787, copilotTestSecret, models); err != nil {
			t.Fatal(err)
		}
		var doc struct {
			Models []map[string]any `json:"models"`
		}
		if err := json.Unmarshal([]byte(mustRead(t, defaultProvidersPath(m))), &doc); err != nil {
			t.Fatal(err)
		}
		if doc.Models[0]["modelId"] != "claude-opus-5.5" || doc.Models[1]["modelId"] != "claude-opus-5.5" {
			t.Fatalf("providers.json missing modelId alias: %+v", doc.Models)
		}
		if _, has := doc.Models[2]["modelId"]; has {
			t.Fatalf("non-opus model must omit modelId: %+v", doc.Models[2])
		}
	})

	t.Run("C9 CopilotCLICommand prefers default model from arg or cached state", func(t *testing.T) {
		m := newCopilotManager(t, nil)
		models, err := parseCopilotModels([]byte(`{"data":[
			{"id":"claude-opus-5-6"},
			{"id":"gemini-4-neon"}
		]}`))
		if err != nil {
			t.Fatal(err)
		}
		if _, err := m.AddCopilotCLIWithDefault(8787, copilotTestSecret, models, "gemini-4-neon"); err != nil {
			t.Fatal(err)
		}
		if cmd, err := m.CopilotCLICommand(); err != nil || cmd != "copilot --model company-gateway/gemini-4-neon" {
			t.Fatalf("cached default: got %q err=%v", cmd, err)
		}
		if cmd, err := m.CopilotCLICommand("company-gateway/claude-opus-5-6"); err != nil || cmd != "copilot --model company-gateway/claude-opus-5-6" {
			t.Fatalf("explicit override: got %q err=%v", cmd, err)
		}
		// Missing/unsafe preferred falls back to first model.
		if _, err := m.AddCopilotCLIWithDefault(8787, copilotTestSecret, models, "removed-model"); err != nil {
			t.Fatal(err)
		}
		if cmd, err := m.CopilotCLICommand(); err != nil || cmd != "copilot --model company-gateway/claude-opus-5-6" {
			t.Fatalf("fallback on missing default: got %q err=%v", cmd, err)
		}
		// Clearing default omits defaultModelId from state file again.
		if _, err := m.AddCopilotCLIWithDefault(8787, copilotTestSecret, models, ""); err != nil {
			t.Fatal(err)
		}
		if strings.Contains(mustRead(t, m.CopilotCLIStatePath()), "defaultModelId") {
			t.Fatalf("expected cleared defaultModelId omitted from state: %s", mustRead(t, m.CopilotCLIStatePath()))
		}
	})

	t.Run("C14c failed providers.json write never creates key or state marker files", func(t *testing.T) {
		m := newCopilotManager(t, nil)
		providersPath := defaultProvidersPath(m)
		if runtime.GOOS != "windows" && os.Geteuid() != 0 {
			dir := filepath.Dir(providersPath)
			if err := os.MkdirAll(dir, 0o500); err != nil {
				t.Fatal(err)
			}
			defer os.Chmod(dir, 0o700)
		} else {
			if err := os.MkdirAll(providersPath, 0o755); err != nil {
				t.Fatal(err)
			}
		}
		changed, err := m.AddCopilotCLI(8787, copilotTestSecret, copilotTestModels(t))
		if err == nil || changed {
			t.Fatalf("expected write failure, got changed=%v err=%v", changed, err)
		}
		wantGone(t, m.CopilotCLIKeyPath(), m.CopilotCLIStatePath())
	})
}

func TestRelease2HealthEndpointMinimalWithoutSecretAndFalseWhenUnhealthy(t *testing.T) {
	unhealthySrv := httptest.NewServer(&LoopbackProxy{})
	defer unhealthySrv.Close()
	resp, err := unhealthySrv.Client().Get(unhealthySrv.URL + "/healthz")
	if err != nil {
		t.Fatal(err)
	}
	raw, _ := io.ReadAll(resp.Body)
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK || strings.TrimSpace(string(raw)) != `{"ok":false}` {
		t.Fatalf("expected 200 {\"ok\":false} when unhealthy, got %d %s", resp.StatusCode, string(raw))
	}

	proxySrv, _, _, _, _, localSecret := setupTestProxyFixture(t, func(w http.ResponseWriter, r *http.Request) {})
	for _, hPath := range []string{"/healthz", "/_agy_connect/health"} {
		// Wrong secret -> minimal {"ok":true}
		req, _ := http.NewRequest(http.MethodGet, proxySrv.URL+hPath, nil)
		req.Header.Set(LocalSecretHeaderName, "wrong")
		resp, err := proxySrv.Client().Do(req)
		if err != nil {
			t.Fatal(err)
		}
		raw, _ := io.ReadAll(resp.Body)
		resp.Body.Close()
		if resp.StatusCode != http.StatusOK || strings.TrimSpace(string(raw)) != `{"ok":true}` {
			t.Fatalf("%s wrong secret: got %d %s", hPath, resp.StatusCode, string(raw))
		}
		// Valid secret -> full health snapshot
		req, _ = http.NewRequest(http.MethodGet, proxySrv.URL+hPath, nil)
		req.Header.Set(LocalSecretHeaderName, localSecret)
		resp, err = proxySrv.Client().Do(req)
		if err != nil {
			t.Fatal(err)
		}
		var h HealthResponse
		_ = json.NewDecoder(resp.Body).Decode(&h)
		resp.Body.Close()
		if !h.OK || h.Status != "ok" || h.DeviceID != "dev-001" || h.UserEmail != "alice@example.com" {
			t.Fatalf("%s valid secret: got %+v", hPath, h)
		}
	}
}

func TestRelease2RebrandLabelsPreservingIdentifiers(t *testing.T) {
	if !strings.Contains(problemUpdate, "AI Enterprise Gateway") || strings.Contains(problemUpdate, "Antigravity Connect") {
		t.Fatalf("problemUpdate = %q", problemUpdate)
	}
	unit := RenderSystemdUnit("/usr/local/bin/agy-connect", 8787)
	if !strings.Contains(unit, "Description=AI Enterprise Gateway Local Proxy") {
		t.Fatalf("unexpected systemd unit:\n%s", unit)
	}
	winXML := RenderWindowsTaskXML(`C:\bin\agy-connect.exe`, 8787)
	if !strings.Contains(winXML, "<Description>AI Enterprise Gateway Local Proxy</Description>") {
		t.Fatalf("unexpected Windows task XML:\n%s", winXML)
	}
	msg := formatEnrollConfirmationMessage(&EnrollURIParams{
		BrokerHost:        "ai.example.com",
		BrokerURL:         "https://ai.example.com/api/v1/broker",
		HostVerifiedByPin: true,
	})
	if !strings.Contains(msg, "AI Enterprise Gateway") || strings.Contains(msg, "Antigravity Connect") {
		t.Fatalf("unexpected confirmation message:\n%s", msg)
	}
	for _, sh := range []string{"zsh", "bash", "powershell"} {
		snippet, err := renderShellInit(sh, false)
		if err != nil || !strings.Contains(snippet, "AI Enterprise Gateway") || strings.Contains(snippet, "Antigravity Connect") {
			t.Fatalf("renderShellInit(%s) err=%v:\n%s", sh, err, snippet)
		}
	}
	if windowsTaskName != "AntigravityConnect" {
		t.Fatalf("windowsTaskName = %q, must stay AntigravityConnect", windowsTaskName)
	}
	wxs := mustRead(t, filepath.Join("..", "..", "packaging", "windows", "agy-connect.wxs"))
	for _, want := range []string{
		`Name="AI Enterprise Gateway"`,
		`Description="AI Enterprise Gateway Local Broker and URL Handler"`,
		`UpgradeCode="7E9C4B2A-61B4-4F8C-9E3A-1D5B8F02A941"`,
		`Name="agy-connect.exe"`,
	} {
		if !strings.Contains(wxs, want) {
			t.Errorf("agy-connect.wxs missing %s", want)
		}
	}
}

func TestRelease2CopilotSettingsSyncAndVerifyRoutePermanentError(t *testing.T) {
	defaultFromToken := "gemini-4-neon"
	defaultFromUsage := "claude-sonnet"
	var revokeBroker atomic.Bool
	var tokenCalls atomic.Int32

	priv, _ := GenerateP256KeyPair()
	pkcs8, _ := EncodePrivateKeyPKCS8Base64(priv)
	clock := &testClock{now: time.Unix(1760000000, 0).UTC()}

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/agy-broker/token":
			tokenCalls.Add(1)
			if revokeBroker.Load() {
				w.WriteHeader(http.StatusUnauthorized)
				_, _ = w.Write([]byte(`{"code":"DEVICE_REVOKED","error":"revoked","revokeReason":"admin_revoked"}`))
				return
			}
			_ = json.NewEncoder(w).Encode(TokenRefreshResponse{
				DeviceID:     "dev-c9",
				AccessToken:  makeFakeBrokerJWT(clock.Now().Add(time.Hour), int(tokenCalls.Load())),
				RefreshToken: "rt-c9-next",
				ExpiresIn:    3600,
				CopilotSettings: &CopilotSettings{
					Enabled:        true,
					DefaultModelID: &defaultFromToken,
				},
			})
		case "/agy-broker/me/usage":
			resp := sampleBrokerPersonalUsage()
			resp.SyncedAt = clock.Now().Format(time.RFC3339)
			resp.CopilotSettings = &CopilotSettings{
				Enabled:        true,
				DefaultModelID: &defaultFromUsage,
			}
			_ = json.NewEncoder(w).Encode(resp)
		case "/v1/models":
			_, _ = w.Write([]byte(`{"data":[{"id":"claude-opus-5-6"},{"id":"claude-sonnet"},{"id":"gemini-4-neon"}]}`))
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	const localSecret = "r2-c9-secret"
	creds := &StoredCredentials{
		DevicePrivateKeyPKCS8: pkcs8,
		DeviceID:              "dev-c9",
		RefreshToken:          "rt-c9-0",
		ControlPlaneURL:       "https://portal.example.com",
		BrokerURL:             srv.URL + "/agy-broker",
		GatewayURL:            srv.URL,
		LocalSecret:           localSecret,
		Port:                  8787,
	}
	store := NewMemorySecretStore(creds)
	tm, err := NewTokenManager(store, creds, srv.Client())
	if err != nil {
		t.Fatal(err)
	}
	tm.nowFn = clock.Now

	m := newCopilotManager(t, nil)
	if err := m.ApplyConfig(ApplyConfigOptions{Port: 8787, LocalSecret: localSecret, NoOtel: true}); err != nil {
		t.Fatal(err)
	}
	syncer := &copilotCLISync{cfgMgr: m, tokens: tm, httpClient: srv.Client(), port: 8787, log: &bytes.Buffer{}}
	syncer.update(context.Background())

	if cmd, err := m.CopilotCLICommand(); err != nil || cmd != "copilot --model company-gateway/gemini-4-neon" {
		t.Fatalf("after /token sync: got %q err=%v", cmd, err)
	}
	saved, _ := store.Load()
	if saved.CopilotDefaultModelID() != "gemini-4-neon" {
		t.Fatalf("expected persisted CopilotDefaultModelID=gemini-4-neon, got %q", saved.CopilotDefaultModelID())
	}

	proxy := NewLoopbackProxy(tm, srv.Client())
	if err := proxy.Usage().RefreshNow(context.Background()); err != nil {
		t.Fatalf("Usage RefreshNow: %v", err)
	}
	syncer.update(context.Background())
	if cmd, err := m.CopilotCLICommand(); err != nil || cmd != "copilot --model company-gateway/claude-sonnet" {
		t.Fatalf("after /me/usage sync: got %q err=%v", cmd, err)
	}

	// Permanent DEVICE_REVOKED on /_agy_connect/verify-route returns 401 + Retry-After + reEnrollRequired.
	revokeBroker.Store(true)
	clock.Advance(2 * time.Hour)
	tm.Invalidate("")
	proxySrv := httptest.NewServer(proxy)
	defer proxySrv.Close()
	req, _ := http.NewRequest(http.MethodGet, proxySrv.URL+"/_agy_connect/verify-route", nil)
	req.Header.Set(LocalSecretHeaderName, localSecret)
	resp, err := proxySrv.Client().Do(req)
	if err != nil {
		t.Fatal(err)
	}
	var payload map[string]any
	_ = json.NewDecoder(resp.Body).Decode(&payload)
	resp.Body.Close()
	if resp.StatusCode != http.StatusUnauthorized || resp.Header.Get("Retry-After") == "" ||
		payload["ok"] != false || payload["code"] != "DEVICE_REVOKED" || payload["reEnrollRequired"] != true {
		t.Fatalf("unexpected revoked verify-route response: status=%d retry=%q payload=%+v",
			resp.StatusCode, resp.Header.Get("Retry-After"), payload)
	}
}
