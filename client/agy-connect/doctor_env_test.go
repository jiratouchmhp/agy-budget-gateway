package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"runtime"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func makeTestStoredCreds(t *testing.T, gatewayURL, brokerURL string) *StoredCredentials {
	t.Helper()
	priv, err := GenerateP256KeyPair()
	if err != nil {
		t.Fatalf("GenerateP256KeyPair: %v", err)
	}
	pkcs8, err := EncodePrivateKeyPKCS8Base64(priv)
	if err != nil {
		t.Fatalf("EncodePrivateKeyPKCS8Base64: %v", err)
	}
	return &StoredCredentials{
		DevicePrivateKeyPKCS8: pkcs8,
		DeviceID:              "dev-doc-001",
		RefreshToken:          "rt-doc-001",
		ControlPlaneURL:       "https://portal.agency.go.th",
		BrokerURL:             brokerURL,
		GatewayURL:            gatewayURL,
		OTLPEndpoint:          gatewayURL + "/agy-otel",
		UserEmail:             "doctor@agency.go.th",
		TeamName:              "cohort-2026",
		CohortExpiresAt:       "2026-12-31T23:59:59Z",
		LocalSecret:           "local-secret-doctor-xyz",
		Port:                  18787,
	}
}

func TestDoctorAllChecksPassAndJSONOutput(t *testing.T) {
	home := t.TempDir()
	fixedNow := time.Date(2026, 6, 1, 12, 0, 0, 0, time.UTC)
	var otlpProbeSeen atomic.Bool

	gwSrv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Date", fixedNow.UTC().Format(http.TimeFormat))
		switch r.URL.Path {
		case "/api/v1/health":
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"ok":true}`))
		case "/agy-broker/jwks.json":
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"keys":[]}`))
		case "/agy-broker/token":
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(TokenRefreshResponse{
				DeviceID:     "dev-doc-001",
				AccessToken:  makeFakeBrokerJWT(fixedNow.Add(15*time.Minute), 1),
				RefreshToken: "rt-doc-rotated",
				ExpiresIn:    900,
				GatewayURL:   "https://" + r.Host,
			})
		case "/agy-otel/v1/logs":
			body, _ := io.ReadAll(r.Body)
			if strings.TrimSpace(string(body)) != `{"resourceLogs":[]}` {
				http.Error(w, "unexpected probe payload", http.StatusBadRequest)
				return
			}
			if !strings.HasPrefix(r.Header.Get("Authorization"), "Bearer "+BrokerTokenPrefix) || r.Header.Get("DPoP") == "" {
				http.Error(w, "missing DPoP auth", http.StatusUnauthorized)
				return
			}
			if !hasAntigravityUserAgentIndicator(r.Header.Get("User-Agent")) {
				http.Error(w, "missing antigravity user-agent", http.StatusForbidden)
				return
			}
			otlpProbeSeen.Store(true)
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"partialSuccess":{},"acceptedRecords":0,"persistedRows":0}`))
		default:
			http.NotFound(w, r)
		}
	}))
	defer gwSrv.Close()

	creds := makeTestStoredCreds(t, gwSrv.URL, gwSrv.URL+"/agy-broker")
	creds.ControlPlaneURL = gwSrv.URL
	store := NewMemorySecretStore(creds)

	cfgMgr := &ConfigManager{
		HomeDir:       home,
		ShellProfiles: []string{filepath.Join(home, ".bashrc")},
		GOOS:          "linux",
	}
	if err := cfgMgr.ApplyConfig(ApplyConfigOptions{
		Port:        creds.Port,
		LocalSecret: creds.LocalSecret,
		NoOtel:      false,
	}); err != nil {
		t.Fatalf("ApplyConfig: %v", err)
	}

	report := runDoctorChecks(context.Background(), doctorOptions{
		HomeDir:    home,
		Store:      store,
		HTTPClient: gwSrv.Client(),
		NowFn:      func() time.Time { return fixedNow },
		FetchHealthFn: func(port int) (*HealthResponse, error) {
			if port != creds.Port {
				return nil, errors.New("unexpected port")
			}
			return &HealthResponse{
				Status:            "ok",
				DeviceID:          creds.DeviceID,
				UserEmail:         creds.UserEmail,
				GatewayURL:        creds.GatewayURL,
				TokenExpiresInSec: 720,
			}, nil
		},
		FindAgyPathFn: func(string) string { return "/usr/local/bin/agy" },
		AgyVersionFn:  func(string) (string, error) { return "agy 2.4.1", nil },
		GOOS:          "linux",
	})

	if !report.OK || report.OverallStatus != DoctorStatusPass {
		t.Fatalf("expected PASS overall, got %+v", report)
	}
	if !otlpProbeSeen.Load() {
		t.Fatal("expected Check 6 OTLP probe to hit /agy-otel/v1/logs")
	}
	if report.Summary.Pass != 10 || report.Summary.Warn != 0 || report.Summary.Fail != 0 {
		t.Fatalf("expected 10/0/0 summary, got %+v", report.Summary)
	}

	var humanBuf bytes.Buffer
	if err := writeDoctorReport(&humanBuf, report, false); err != nil {
		t.Fatalf("writeDoctorReport human: %v", err)
	}
	humanOut := humanBuf.String()
	for _, want := range []string{"[PASS]", "Credentials & Cohort", "Local Loopback Proxy", "Remote Gateway TLS", "Clock Skew", "TLS 1.", "Antigravity Config", "0600", "agy 2.4.1", "OTLP Tool Telemetry", "GitHub Copilot CLI", "Claude Code", "Codex", "Summary: 10 PASS, 0 WARN, 0 FAIL"} {
		if !strings.Contains(humanOut, want) {
			t.Errorf("human doctor output missing %q:\n%s", want, humanOut)
		}
	}

	var jsonBuf bytes.Buffer
	if err := writeDoctorReport(&jsonBuf, report, true); err != nil {
		t.Fatalf("writeDoctorReport json: %v", err)
	}
	var decoded DoctorReport
	if err := json.Unmarshal(jsonBuf.Bytes(), &decoded); err != nil {
		t.Fatalf("unmarshal doctor JSON: %v\nraw:\n%s", err, jsonBuf.String())
	}
	if !decoded.OK || len(decoded.Checks) != 10 {
		t.Fatalf("unexpected decoded JSON doctor report: %+v", decoded)
	}
}

func TestDoctorDetectsFailuresAndWarnings(t *testing.T) {
	home := t.TempDir()

	// Dead remote gateway server (closed immediately)
	deadSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {}))
	deadURL := deadSrv.URL
	deadSrv.Close()

	creds := makeTestStoredCreds(t, deadURL, deadURL+"/agy-broker")
	creds.ControlPlaneURL = deadURL
	creds.CohortExpiresAt = "2026-05-01T00:00:00Z" // expired relative to NowFn below
	store := NewMemorySecretStore(creds)

	// Write config.json with loose 0644 permissions and NO backup manifest, and wrong secret
	cfgMgr := NewConfigManager(home)
	badCfg := `{"gateway":{"enabled":true,"url":"http://127.0.0.1:18787","customHeaders":{"X-AGY-Local-Secret":"wrong-secret"}}}` + "\n"
	if err := writeFileAtomic(cfgMgr.GeminiConfigPath(), []byte(badCfg), 0o644, 0o700); err != nil {
		t.Fatalf("write bad config: %v", err)
	}

	report := runDoctorChecks(context.Background(), doctorOptions{
		HomeDir: home,
		Store:   store,
		NowFn:   func() time.Time { return time.Date(2026, 6, 1, 12, 0, 0, 0, time.UTC) },
		FetchHealthFn: func(port int) (*HealthResponse, error) {
			return &HealthResponse{
				Status:     "ok",
				DeviceID:   "foreign-device-999", // EUX-07 mismatch!
				UserEmail:  "other@agency.go.th",
				GatewayURL: deadURL,
			}, nil
		},
		FindAgyPathFn: func(string) string { return "" },
		GOOS:          "linux",
	})

	if report.OK || report.OverallStatus != DoctorStatusFail {
		t.Fatalf("expected overall FAIL, got %+v", report)
	}

	byID := map[string]DoctorCheck{}
	for _, c := range report.Checks {
		byID[c.ID] = c
	}

	if byID["credentials"].Status != DoctorStatusFail || !strings.Contains(byID["credentials"].Message, "expired") {
		t.Errorf("expected expired cohort FAIL, got %+v", byID["credentials"])
	}
	if byID["local_proxy"].Status != DoctorStatusFail || !strings.Contains(byID["local_proxy"].Message, "mismatch") {
		t.Errorf("expected deviceId mismatch FAIL, got %+v", byID["local_proxy"])
	}
	if byID["remote_gateway"].Status != DoctorStatusFail {
		t.Errorf("expected remote gateway FAIL, got %+v", byID["remote_gateway"])
	}
	if byID["antigravity_config"].Status != DoctorStatusFail || !strings.Contains(byID["antigravity_config"].Message, "does not match") {
		t.Errorf("expected secret mismatch FAIL, got %+v", byID["antigravity_config"])
	}
	if byID["agy_cli"].Status != DoctorStatusWarn {
		t.Errorf("expected missing agy CLI WARN, got %+v", byID["agy_cli"])
	}

	// Verify loose permissions (0644) with valid secret produces WARN on Unix.
	if runtime.GOOS != "windows" {
		goodCfg := `{"gateway":{"enabled":true,"url":"http://127.0.0.1:18787","customHeaders":{"X-AGY-Local-Secret":"local-secret-doctor-xyz"}}}` + "\n"
		if err := writeFileAtomic(cfgMgr.GeminiConfigPath(), []byte(goodCfg), 0o644, 0o700); err != nil {
			t.Fatalf("write loose config: %v", err)
		}
		cfgCheck := doctorCheckConfigAndBackup(cfgMgr, creds, "linux")
		if cfgCheck.Status != DoctorStatusWarn || !strings.Contains(cfgCheck.Message, "0644") {
			t.Errorf("expected WARN for 0644 perms, got %+v", cfgCheck)
		}
	}
}

func TestEnvCommandJetBrainsFormatWithAndWithoutOTLP(t *testing.T) {
	home := t.TempDir()
	cfgMgr := &ConfigManager{
		HomeDir:       home,
		ShellProfiles: []string{filepath.Join(home, ".bashrc")},
		GOOS:          "linux",
	}

	// 1. With OTLP enabled in gateway.env
	if err := cfgMgr.ApplyConfig(ApplyConfigOptions{
		Port:        19292,
		LocalSecret: "jb-secret-token-42",
		NoOtel:      false,
	}); err != nil {
		t.Fatalf("ApplyConfig: %v", err)
	}

	out, err := renderEnvCommand(envOptions{
		Format:  "jetbrains",
		HomeDir: home,
		Store:   NewMemorySecretStore(nil),
	})
	if err != nil {
		t.Fatalf("renderEnvCommand jetbrains: %v", err)
	}

	expectedLines := []string{
		`AGY_LLM_GATEWAY_URL=http://127.0.0.1:19292`,
		`AGY_LLM_GATEWAY_API_KEY=local-broker-managed`,
		`AGY_LLM_GATEWAY_WIRE_PROTOCOL=genai`,
		`AGY_LLM_GATEWAY_HEADERS={"X-AGY-Local-Secret":"jb-secret-token-42"}`,
		`ANTIGRAVITY_OTEL_EXPORTER_OTLP_ENDPOINT=http://127.0.0.1:19292/agy-otel`,
		`ANTIGRAVITY_OTEL_EXPORTER_OTLP_PROTOCOL=http/protobuf`,
		`ANTIGRAVITY_OTEL_EXPORTER_OTLP_HEADERS=X-AGY-Local-Secret=` + deriveOtlpKey("jb-secret-token-42"),
	}
	for _, want := range expectedLines {
		if !strings.Contains(out, want) {
			t.Errorf("jetbrains env output missing %q:\n%s", want, out)
		}
	}

	// 2. With --no-otel (OTLP omitted from gateway.env)
	if err := cfgMgr.ApplyConfig(ApplyConfigOptions{
		Port:        19292,
		LocalSecret: "jb-secret-token-42",
		NoOtel:      true,
	}); err != nil {
		t.Fatalf("ApplyConfig no-otel: %v", err)
	}
	outNoOtel, err := renderEnvCommand(envOptions{
		Format:  "jetbrains",
		HomeDir: home,
		Store:   NewMemorySecretStore(nil),
	})
	if err != nil {
		t.Fatalf("renderEnvCommand no-otel: %v", err)
	}
	if strings.Contains(outNoOtel, "ANTIGRAVITY_OTEL_EXPORTER_OTLP_") {
		t.Errorf("expected OTLP vars omitted when --no-otel, got:\n%s", outNoOtel)
	}
	if !strings.Contains(outNoOtel, `AGY_LLM_GATEWAY_HEADERS={"X-AGY-Local-Secret":"jb-secret-token-42"}`) {
		t.Errorf("missing JSON headers line:\n%s", outNoOtel)
	}

	// 3. Fallback to Keychain when config.json does not exist
	emptyHome := t.TempDir()
	store := NewMemorySecretStore(&StoredCredentials{
		Port:         9898,
		LocalSecret:  "keychain-only-secret",
		OTLPEndpoint: "https://gw.example.com/agy-otel",
	})
	outFallback, err := renderEnvCommand(envOptions{
		Format:  "jetbrains",
		HomeDir: emptyHome,
		Store:   store,
	})
	if err != nil {
		t.Fatalf("renderEnvCommand fallback: %v", err)
	}
	if !strings.Contains(outFallback, "AGY_LLM_GATEWAY_URL=http://127.0.0.1:9898") ||
		!strings.Contains(outFallback, `AGY_LLM_GATEWAY_HEADERS={"X-AGY-Local-Secret":"keychain-only-secret"}`) ||
		!strings.Contains(outFallback, "ANTIGRAVITY_OTEL_EXPORTER_OTLP_ENDPOINT=http://127.0.0.1:9898/agy-otel") {
		t.Errorf("unexpected fallback env output:\n%s", outFallback)
	}

	// 4. Unsupported format returns error
	if _, err := renderEnvCommand(envOptions{Format: "bogus", HomeDir: home, Store: store}); err == nil {
		t.Fatal("expected error for unsupported format")
	}
}

func TestPortOwnershipVerificationRestartsOrSelectsFallbackPort(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(deviceCompleteResponse{
			DeviceID:     "dev-new-owner",
			AccessToken:  "agy_bt_ephemeral",
			RefreshToken: "rt-new-owner",
			ExpiresIn:    900,
			GatewayURL:   "http://" + r.Host,
			BrokerURL:    "http://" + r.Host + "/agy-broker",
			UserEmail:    "owner@agency.go.th",
		})
	}))
	defer srv.Close()

	t.Run("reclaims requested port when managed service restart succeeds", func(t *testing.T) {
		home := t.TempDir()
		store := NewMemorySecretStore(nil)
		var restarted atomic.Bool
		var stdout, stderr bytes.Buffer

		err := runBootstrapEnrollment(enrollmentOptions{
			ControlPlaneURL:        srv.URL,
			BrokerURL:              srv.URL + "/agy-broker",
			BootstrapCode:          "BootstrapCode_Reclaim",
			Port:                   18787,
			NoOtel:                 true,
			AllowInsecureLocalhost: true,
			HomeDir:                home,
			Store:                  store,
			HTTPClient:             srv.Client(),
			HealthWaitTimeout:      300 * time.Millisecond,
			FetchHealthFn: func(port int) (*HealthResponse, error) {
				if port == 18787 && restarted.Load() {
					return &HealthResponse{Status: "ok", DeviceID: "dev-new-owner"}, nil
				}
				return &HealthResponse{Status: "ok", DeviceID: "dev-stale-old"}, nil
			},
			InstallSvc: func(_ string, port int, _ string) (*ServiceInstallResult, error) {
				restarted.Store(true)
				return &ServiceInstallResult{Manager: "test-svc", Target: "unit", Started: true}, nil
			},
			VerifyServiceFn: func(context.Context, *ConfigManager, *StoredCredentials, int) error {
				return nil
			},
			Stdout: &stdout,
			Stderr: &stderr,
		})
		if err != nil {
			t.Fatalf("runBootstrapEnrollment failed: %v", err)
		}
		if !strings.Contains(stderr.String(), "dev-stale-old") {
			t.Errorf("expected warning mentioning stale foreign deviceId, got stderr:\n%s", stderr.String())
		}
		creds, _ := store.Load()
		if creds.Port != 18787 {
			t.Errorf("expected port 18787 retained after restart reclaimed it, got %d", creds.Port)
		}
	})

	t.Run("switches to available port when foreign proxy refuses to yield", func(t *testing.T) {
		home := t.TempDir()
		store := NewMemorySecretStore(nil)
		var installedPorts []int
		var stdout, stderr bytes.Buffer

		err := runBootstrapEnrollment(enrollmentOptions{
			ControlPlaneURL:        srv.URL,
			BrokerURL:              srv.URL + "/agy-broker",
			BootstrapCode:          "BootstrapCode_Fallback",
			Port:                   18787,
			NoOtel:                 true,
			AllowInsecureLocalhost: true,
			HomeDir:                home,
			Store:                  store,
			HTTPClient:             srv.Client(),
			HealthWaitTimeout:      120 * time.Millisecond,
			FetchHealthFn: func(port int) (*HealthResponse, error) {
				if port == 18787 {
					return &HealthResponse{Status: "ok", DeviceID: "dev-other-user"}, nil
				}
				if port == 18799 {
					return &HealthResponse{Status: "ok", DeviceID: "dev-new-owner"}, nil
				}
				return nil, errors.New("not listening")
			},
			FindFreePortFn: func(startPort int) (int, error) {
				return 18799, nil
			},
			InstallSvc: func(_ string, port int, _ string) (*ServiceInstallResult, error) {
				installedPorts = append(installedPorts, port)
				return &ServiceInstallResult{Manager: "test-svc", Target: "unit", Started: true}, nil
			},
			VerifyServiceFn: func(context.Context, *ConfigManager, *StoredCredentials, int) error {
				return nil
			},
			Stdout: &stdout,
			Stderr: &stderr,
		})
		if err != nil {
			t.Fatalf("runBootstrapEnrollment failed: %v", err)
		}
		if len(installedPorts) != 2 || installedPorts[0] != 18787 || installedPorts[1] != 18799 {
			t.Fatalf("expected service restart on 18787 then fallback on 18799, got %v", installedPorts)
		}
		creds, _ := store.Load()
		if creds.Port != 18799 {
			t.Fatalf("expected stored creds port updated to 18799, got %d", creds.Port)
		}
		cfgPort, _, cfgErr := readLocalGatewayConfig(NewConfigManager(home).GeminiConfigPath())
		if cfgErr != nil || cfgPort != 18799 {
			t.Fatalf("expected config.json updated to fallback port 18799, got port=%d err=%v", cfgPort, cfgErr)
		}
		if !strings.Contains(stderr.String(), "18799") {
			t.Errorf("expected stderr warning about switching to port 18799:\n%s", stderr.String())
		}
	})
}

func TestDoctorCheck6OTLPTelemetryModes(t *testing.T) {
	t.Run("PASS end-to-end through live local LoopbackProxy", func(t *testing.T) {
		var sawProbe atomic.Bool
		var returnStatus atomic.Int32
		returnStatus.Store(http.StatusOK)

		proxySrv, _, clock, store, _, localSecret := setupTestProxyFixture(t, func(w http.ResponseWriter, r *http.Request) {
			if r.URL.Path == "/agy-otel/v1/logs" {
				body, _ := io.ReadAll(r.Body)
				if strings.TrimSpace(string(body)) == `{"resourceLogs":[]}` &&
					r.Header.Get("X-AGY-Client-Version") == Version &&
					hasAntigravityUserAgentIndicator(r.Header.Get("User-Agent")) {
					sawProbe.Store(true)
				}
				w.WriteHeader(int(returnStatus.Load()))
				_, _ = w.Write([]byte(`{"partialSuccess":{},"acceptedRecords":0}`))
				return
			}
			http.NotFound(w, r)
		})

		home := t.TempDir()
		cfgMgr := &ConfigManager{
			HomeDir:       home,
			ShellProfiles: []string{filepath.Join(home, ".bashrc")},
			GOOS:          "linux",
		}
		if err := cfgMgr.ApplyConfig(ApplyConfigOptions{
			Port:        8787,
			LocalSecret: localSecret,
			NoOtel:      false,
		}); err != nil {
			t.Fatalf("ApplyConfig: %v", err)
		}

		creds, _ := store.Load()
		check := doctorCheckOTLPTelemetry(context.Background(), cfgMgr, creds, store, 8787, true, proxySrv.Client(), doctorOptions{
			HomeDir:        home,
			LocalProxyBase: proxySrv.URL,
			NowFn:          clock.Now,
			EnvLookup:      func(string) string { return "" },
		})
		if check.Status != DoctorStatusPass || !sawProbe.Load() {
			t.Fatalf("expected PASS via local proxy, got %+v (sawProbe=%v)", check, sawProbe.Load())
		}

		// Verify upstream HTTP 403 causes FAIL.
		returnStatus.Store(http.StatusForbidden)
		checkFail := doctorCheckOTLPTelemetry(context.Background(), cfgMgr, creds, store, 8787, true, proxySrv.Client(), doctorOptions{
			HomeDir:        home,
			LocalProxyBase: proxySrv.URL,
			NowFn:          clock.Now,
			EnvLookup:      func(string) string { return "" },
		})
		if checkFail.Status != DoctorStatusFail || !strings.Contains(checkFail.Message, "HTTP 403") {
			t.Fatalf("expected FAIL on HTTP 403, got %+v", checkFail)
		}
	})

	t.Run("WARN when OTLP is not configured (--no-otel)", func(t *testing.T) {
		home := t.TempDir()
		cfgMgr := &ConfigManager{
			HomeDir:       home,
			ShellProfiles: []string{filepath.Join(home, ".bashrc")},
			GOOS:          "linux",
		}
		if err := cfgMgr.ApplyConfig(ApplyConfigOptions{
			Port:        8787,
			LocalSecret: "no-otel-sec",
			NoOtel:      true,
		}); err != nil {
			t.Fatalf("ApplyConfig: %v", err)
		}
		check := doctorCheckOTLPTelemetry(context.Background(), cfgMgr, nil, nil, 8787, false, &http.Client{}, doctorOptions{
			HomeDir:   home,
			EnvLookup: func(string) string { return "" },
		})
		if check.Status != DoctorStatusWarn {
			t.Fatalf("expected WARN when --no-otel, got %+v", check)
		}
	})
}
