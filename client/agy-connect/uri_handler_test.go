package main

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func buildTestEnrollURI(code, broker, gateway, controlPlane string) string {
	q := url.Values{}
	if code != "" {
		q.Set("code", code)
	}
	if broker != "" {
		q.Set("broker", broker)
	}
	if gateway != "" {
		q.Set("gateway", gateway)
	}
	if controlPlane != "" {
		q.Set("controlPlane", controlPlane)
	}
	return "agy-connect://enroll?" + q.Encode()
}

func TestParseAndValidateEnrollURIValidCases(t *testing.T) {
	t.Run("full URI with explicit gateway and controlPlane", func(t *testing.T) {
		raw := buildTestEnrollURI(
			"boot_Code-1234567890",
			"https://gw.agency.go.th/agy-broker/",
			"https://gw.agency.go.th/",
			"https://portal.agency.go.th/",
		)
		params, err := ParseAndValidateEnrollURI(raw, "gw.agency.go.th,portal.agency.go.th", false)
		if err != nil {
			t.Fatalf("unexpected error: %v", err)
		}
		if params.Code != "boot_Code-1234567890" {
			t.Errorf("code mismatch: got %q", params.Code)
		}
		if params.BrokerURL != "https://gw.agency.go.th/agy-broker" {
			t.Errorf("brokerURL mismatch: got %q", params.BrokerURL)
		}
		if params.GatewayURL != "https://gw.agency.go.th" || !params.GatewayExplicit {
			t.Errorf("gatewayURL mismatch: got %q explicit=%v", params.GatewayURL, params.GatewayExplicit)
		}
		if params.ControlPlaneURL != "https://portal.agency.go.th" || !params.ControlPlaneExplicit {
			t.Errorf("controlPlaneURL mismatch: got %q explicit=%v", params.ControlPlaneURL, params.ControlPlaneExplicit)
		}
		if params.BrokerHost != "gw.agency.go.th" {
			t.Errorf("brokerHost mismatch: got %q", params.BrokerHost)
		}
	})

	t.Run("minimal URI safely defaults gateway and controlPlane from broker origin", func(t *testing.T) {
		raw := buildTestEnrollURI("AbCdEfGh1234", "https://AI.Agency.GO.TH/agy-broker", "", "")
		params, err := ParseAndValidateEnrollURI(raw, "*.go.th", false)
		if err != nil {
			t.Fatalf("unexpected error: %v", err)
		}
		if params.BrokerURL != "https://ai.agency.go.th/agy-broker" {
			t.Errorf("expected normalized lowercase brokerURL, got %q", params.BrokerURL)
		}
		if params.GatewayURL != "https://ai.agency.go.th" || params.GatewayExplicit {
			t.Errorf("expected defaulted gatewayURL https://ai.agency.go.th (explicit=false), got %q explicit=%v", params.GatewayURL, params.GatewayExplicit)
		}
		if params.ControlPlaneURL != "https://ai.agency.go.th" || params.ControlPlaneExplicit {
			t.Errorf("expected defaulted controlPlaneURL https://ai.agency.go.th (explicit=false), got %q explicit=%v", params.ControlPlaneURL, params.ControlPlaneExplicit)
		}
	})

	t.Run("trailing slash and triple slash enroll path forms accepted", func(t *testing.T) {
		for _, prefix := range []string{"agy-connect://enroll/?", "agy-connect:///enroll?"} {
			raw := prefix + "code=ValidCode1234&broker=" + url.QueryEscape("https://dga.go.th/agy-broker")
			params, err := ParseAndValidateEnrollURI(raw, "*.go.th", false)
			if err != nil {
				t.Fatalf("prefix %q unexpectedly rejected: %v", prefix, err)
			}
			if params.BrokerHost != "dga.go.th" {
				t.Errorf("unexpected host %q", params.BrokerHost)
			}
		}
	})

	t.Run("http localhost allowed only when allowInsecureLocalhost is true", func(t *testing.T) {
		for _, broker := range []string{"http://127.0.0.1:8080/agy-broker", "http://localhost:9000/api/v1/broker"} {
			raw := buildTestEnrollURI("LocalTestCode99", broker, "", "")
			if _, err := ParseAndValidateEnrollURI(raw, "", false); err == nil {
				t.Errorf("expected HTTP localhost %q to be rejected when allowInsecureLocalhost=false", broker)
			}
			params, err := ParseAndValidateEnrollURI(raw, "", true)
			if err != nil {
				t.Errorf("expected HTTP localhost %q to be allowed when allowInsecureLocalhost=true: %v", broker, err)
			} else if params.BrokerURL != broker {
				t.Errorf("brokerURL mismatch: got %q want %q", params.BrokerURL, broker)
			}
		}
	})
}

func TestParseAndValidateEnrollURIPinnedHosts(t *testing.T) {
	tests := []struct {
		name           string
		pinnedCSV      string
		broker         string
		gateway        string
		controlPlane   string
		wantAllowed    bool
		wantErrContain string
	}{
		{
			name:        "exact host match case-insensitive",
			pinnedCSV:   "ai.agency.go.th",
			broker:      "https://AI.AGENCY.GO.TH/agy-broker",
			wantAllowed: true,
		},
		{
			name:        "exact host match with trailing dot normalized",
			pinnedCSV:   "ai.agency.go.th",
			broker:      "https://ai.agency.go.th./agy-broker",
			wantAllowed: true,
		},
		{
			name:        "wildcard *.go.th matches direct subdomain",
			pinnedCSV:   "*.go.th",
			broker:      "https://dga.go.th/agy-broker",
			wantAllowed: true,
		},
		{
			name:        "wildcard *.go.th matches nested subdomain",
			pinnedCSV:   "*.go.th",
			broker:      "https://ai.agency.go.th/agy-broker",
			gateway:     "https://gw.agency.go.th",
			controlPlane: "https://portal.ministry.go.th",
			wantAllowed: true,
		},
		{
			name:        "comma-separated exact and wildcard allowlist",
			pinnedCSV:   "gw.example.org, *.go.th",
			broker:      "https://gw.example.org/agy-broker",
			gateway:     "https://ai.agency.go.th",
			wantAllowed: true,
		},
		{
			name:           "rejects hyphenated subdomain spoof evil-go.th",
			pinnedCSV:      "*.go.th",
			broker:         "https://evil-go.th/agy-broker",
			wantAllowed:    false,
			wantErrContain: "evil-go.th",
		},
		{
			name:           "rejects suffix domain spoof go.th.evil.com",
			pinnedCSV:      "*.go.th",
			broker:         "https://go.th.evil.com/agy-broker",
			wantAllowed:    false,
			wantErrContain: "go.th.evil.com",
		},
		{
			name:           "rejects deep spoof ai.go.th.evil.com",
			pinnedCSV:      "*.go.th",
			broker:         "https://ai.go.th.evil.com/agy-broker",
			wantAllowed:    false,
			wantErrContain: "ai.go.th.evil.com",
		},
		{
			name:           "rejects bare apex go.th against wildcard *.go.th",
			pinnedCSV:      "*.go.th",
			broker:         "https://go.th/agy-broker",
			wantAllowed:    false,
			wantErrContain: "pinned",
		},
		{
			name:           "rejects child subdomain against exact pin",
			pinnedCSV:      "ai.agency.go.th",
			broker:         "https://sub.ai.agency.go.th/agy-broker",
			wantAllowed:    false,
			wantErrContain: "sub.ai.agency.go.th",
		},
		{
			name:           "rejects prefix spoof against exact pin",
			pinnedCSV:      "ai.agency.go.th",
			broker:         "https://evil-ai.agency.go.th/agy-broker",
			wantAllowed:    false,
			wantErrContain: "evil-ai.agency.go.th",
		},
		{
			name:           "rejects unpinned gateway even when broker matches pin",
			pinnedCSV:      "ai.agency.go.th",
			broker:         "https://ai.agency.go.th/agy-broker",
			gateway:        "https://attacker.example.net",
			wantAllowed:    false,
			wantErrContain: "attacker.example.net",
		},
		{
			name:           "rejects unpinned controlPlane even when broker matches pin",
			pinnedCSV:      "*.go.th",
			broker:         "https://ai.agency.go.th/agy-broker",
			controlPlane:   "https://phishing.go.th.evil.com",
			wantAllowed:    false,
			wantErrContain: "phishing.go.th.evil.com",
		},
		{
			name:           "rejects IP address against wildcard pin",
			pinnedCSV:      "*.go.th",
			broker:         "https://127.0.0.1/agy-broker",
			wantAllowed:    false,
			wantErrContain: "127.0.0.1",
		},
		{
			name:           "rejects malformed wildcard policy fail-closed",
			pinnedCSV:      "*",
			broker:         "https://ai.agency.go.th/agy-broker",
			wantAllowed:    false,
			wantErrContain: "invalid pinned host",
		},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			raw := buildTestEnrollURI("ValidCode_123456", tc.broker, tc.gateway, tc.controlPlane)
			_, err := ParseAndValidateEnrollURI(raw, tc.pinnedCSV, false)
			if tc.wantAllowed && err != nil {
				t.Fatalf("expected allowed, got error: %v", err)
			}
			if !tc.wantAllowed {
				if err == nil {
					t.Fatalf("expected rejection for %s, got nil", tc.name)
				}
				if tc.wantErrContain != "" && !strings.Contains(err.Error(), tc.wantErrContain) {
					t.Errorf("error %q does not contain %q", err.Error(), tc.wantErrContain)
				}
				if tc.pinnedCSV != "*" && !strings.Contains(strings.ToLower(err.Error()), "pinned") {
					t.Errorf("expected error to mention pinned policy, got: %q", err.Error())
				}
			}
		})
	}
}

func TestParseAndValidateEnrollURISecurityRejections(t *testing.T) {
	longCode := strings.Repeat("a", 257)
	cases := []struct {
		name                   string
		rawURI                 string
		allowInsecureLocalhost bool
	}{
		{name: "empty URI", rawURI: ""},
		{name: "wrong scheme https", rawURI: "https://enroll?code=ValidCode1234&broker=https://ai.agency.go.th/agy-broker"},
		{name: "wrong scheme javascript", rawURI: "javascript:alert(1)"},
		{name: "wrong action host", rawURI: "agy-connect://login?code=ValidCode1234&broker=https://ai.agency.go.th/agy-broker"},
		{name: "extra path segment", rawURI: "agy-connect://enroll/extra?code=ValidCode1234&broker=https://ai.agency.go.th/agy-broker"},
		{name: "port on enroll host", rawURI: "agy-connect://enroll:8080?code=ValidCode1234&broker=https://ai.agency.go.th/agy-broker"},
		{name: "outer userinfo", rawURI: "agy-connect://user:pass@enroll?code=ValidCode1234&broker=https://ai.agency.go.th/agy-broker"},
		{name: "outer fragment", rawURI: "agy-connect://enroll?code=ValidCode1234&broker=https://ai.agency.go.th/agy-broker#frag"},
		{name: "missing code", rawURI: "agy-connect://enroll?broker=https://ai.agency.go.th/agy-broker"},
		{name: "code too short", rawURI: buildTestEnrollURI("short77", "https://ai.agency.go.th/agy-broker", "", "")},
		{name: "code too long", rawURI: buildTestEnrollURI(longCode, "https://ai.agency.go.th/agy-broker", "", "")},
		{name: "code invalid chars", rawURI: buildTestEnrollURI("bad.code/12345", "https://ai.agency.go.th/agy-broker", "", "")},
		{name: "missing broker", rawURI: "agy-connect://enroll?code=ValidCode1234"},
		{name: "http remote rejected without flag", rawURI: buildTestEnrollURI("ValidCode1234", "http://ai.agency.go.th/agy-broker", "", "")},
		{name: "http remote rejected even with allowInsecureLocalhost", rawURI: buildTestEnrollURI("ValidCode1234", "http://ai.agency.go.th/agy-broker", "", ""), allowInsecureLocalhost: true},
		{name: "http localhost spoof rejected with allowInsecureLocalhost", rawURI: buildTestEnrollURI("ValidCode1234", "http://127.0.0.1.evil.com/agy-broker", "", ""), allowInsecureLocalhost: true},
		{name: "http gateway rejected when broker https", rawURI: buildTestEnrollURI("ValidCode1234", "https://ai.agency.go.th/agy-broker", "http://ai.agency.go.th", "")},
		{name: "broker userinfo user:pass@", rawURI: buildTestEnrollURI("ValidCode1234", "https://user:pass@ai.agency.go.th/agy-broker", "", "")},
		{name: "broker empty userinfo @", rawURI: buildTestEnrollURI("ValidCode1234", "https://@ai.agency.go.th/agy-broker", "", "")},
		{name: "gateway userinfo", rawURI: buildTestEnrollURI("ValidCode1234", "https://ai.agency.go.th/agy-broker", "https://admin:pw@ai.agency.go.th", "")},
		{name: "raw whitespace space", rawURI: "agy-connect://enroll?code=ValidCode1234&broker=https://ai.agency.go.th/agy-broker --yes"},
		{name: "raw newline", rawURI: "agy-connect://enroll?code=ValidCode1234&broker=https://ai.agency.go.th/agy-broker\n"},
		{name: "encoded whitespace in broker", rawURI: "agy-connect://enroll?code=ValidCode1234&broker=https%3A%2F%2Fai.agency.go.th%2Fagy%20broker"},
		{name: "shell metachar semicolon raw", rawURI: "agy-connect://enroll?code=ValidCode1234&broker=https://ai.agency.go.th/agy-broker;id"},
		{name: "shell metachar pipe encoded in broker", rawURI: buildTestEnrollURI("ValidCode1234", "https://ai.agency.go.th/agy-broker|cat", "", "")},
		{name: "shell metachar backtick encoded", rawURI: buildTestEnrollURI("ValidCode1234", "https://ai.agency.go.th/`id`", "", "")},
		{name: "shell metachar dollar subshell encoded", rawURI: buildTestEnrollURI("ValidCode1234", "https://ai.agency.go.th/$(whoami)", "", "")},
		{name: "nested query in broker URL", rawURI: buildTestEnrollURI("ValidCode1234", "https://ai.agency.go.th/agy-broker?x=1", "", "")},
		{name: "nested fragment in broker URL", rawURI: buildTestEnrollURI("ValidCode1234", "https://ai.agency.go.th/agy-broker#top", "", "")},
		{name: "path traversal in broker URL", rawURI: buildTestEnrollURI("ValidCode1234", "https://ai.agency.go.th/agy-broker/../secret", "", "")},
		{name: "duplicate code param", rawURI: "agy-connect://enroll?code=ValidCode1234&code=ValidCode5678&broker=https%3A%2F%2Fai.agency.go.th%2Fagy-broker"},
		{name: "duplicate broker param", rawURI: "agy-connect://enroll?code=ValidCode1234&broker=https%3A%2F%2Fai.agency.go.th%2Fagy-broker&broker=https%3A%2F%2Fevil.com"},
		{name: "ftp scheme in broker", rawURI: buildTestEnrollURI("ValidCode1234", "ftp://ai.agency.go.th/agy-broker", "", "")},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if _, err := ParseAndValidateEnrollURI(tc.rawURI, "", tc.allowInsecureLocalhost); err == nil {
				t.Fatalf("expected error for %s (%q), got nil", tc.name, tc.rawURI)
			}
		})
	}
}

func TestParseEnrollURIArgs(t *testing.T) {
	uri := buildTestEnrollURI("ValidCode1234", "https://ai.agency.go.th/agy-broker", "", "")

	t.Run("flags before URI", func(t *testing.T) {
		opts, help, err := parseEnrollURIArgs([]string{
			"--yes", "--no-service", "--no-otel", "--port", "18789", "--allow-insecure-localhost", "--device-name", "citizen-laptop", uri,
		})
		if err != nil || help {
			t.Fatalf("unexpected err=%v help=%v", err, help)
		}
		if !opts.Yes || !opts.NoService || !opts.NoOtel || !opts.AllowInsecureLocalhost {
			t.Errorf("boolean flags not parsed properly: %+v", opts)
		}
		if opts.Port != 18789 {
			t.Errorf("expected port 18789, got %d", opts.Port)
		}
		if opts.DeviceName != "citizen-laptop" {
			t.Errorf("expected device name citizen-laptop, got %q", opts.DeviceName)
		}
		if opts.RawURI != uri {
			t.Errorf("URI mismatch: got %q", opts.RawURI)
		}
	})

	t.Run("flags after URI", func(t *testing.T) {
		opts, help, err := parseEnrollURIArgs([]string{uri, "--yes", "--port=19000"})
		if err != nil || help {
			t.Fatalf("unexpected err=%v help=%v", err, help)
		}
		if !opts.Yes || opts.Port != 19000 || opts.RawURI != uri {
			t.Errorf("unexpected parsed flags: %+v", opts)
		}
	})

	t.Run("default port", func(t *testing.T) {
		opts, help, err := parseEnrollURIArgs([]string{uri})
		if err != nil || help {
			t.Fatalf("unexpected err=%v help=%v", err, help)
		}
		if opts.Port != DefaultListenPort || opts.Yes || opts.NoService || opts.NoOtel || opts.AllowInsecureLocalhost {
			t.Errorf("unexpected defaults: %+v", opts)
		}
	})

	t.Run("help flag", func(t *testing.T) {
		_, help, err := parseEnrollURIArgs([]string{"--help"})
		if err != nil || !help {
			t.Fatalf("expected help=true err=nil, got help=%v err=%v", help, err)
		}
	})

	t.Run("error cases", func(t *testing.T) {
		badCases := [][]string{
			{},
			{"--yes"},
			{uri, uri},
			{"--port", "0", uri},
			{"--port", "70000", uri},
			{"--port", "notanint", uri},
			{"--unknown-flag", uri},
		}
		for _, args := range badCases {
			if _, _, err := parseEnrollURIArgs(args); err == nil {
				t.Errorf("expected error for args %v, got nil", args)
			}
		}
	})
}

func TestConfirmEnrollURITTY(t *testing.T) {
	params, err := ParseAndValidateEnrollURI(
		buildTestEnrollURI("ValidCode1234", "https://ai.agency.go.th/agy-broker", "https://gw.agency.go.th", ""),
		"*.go.th",
		false,
	)
	if err != nil {
		t.Fatalf("setup parse error: %v", err)
	}

	var out bytes.Buffer
	ok, err := confirmEnrollURITTY(params, strings.NewReader("yes\n"), &out)
	if err != nil || !ok {
		t.Fatalf("expected ok=true err=nil, got ok=%v err=%v", ok, err)
	}
	promptText := out.String()
	for _, want := range []string{"ai.agency.go.th", "https://gw.agency.go.th", "backed up", "agy-connect revert --yes"} {
		if !strings.Contains(promptText, want) {
			t.Errorf("confirmation prompt missing %q:\n%s", want, promptText)
		}
	}

	out.Reset()
	ok, err = confirmEnrollURITTY(params, strings.NewReader("n\n"), &out)
	if err != nil || ok {
		t.Fatalf("expected ok=false err=nil for 'n', got ok=%v err=%v", ok, err)
	}

	out.Reset()
	if _, err := confirmEnrollURITTY(params, strings.NewReader(""), &out); err == nil {
		t.Fatal("expected error on EOF non-interactive stdin")
	}
}

func TestCmdEnrollURIEndToEndWithLocalhostServerAndPinning(t *testing.T) {
	var receivedReq deviceCompleteBootstrapRequest
	var receivedDPoP string

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost || r.URL.Path != "/agy-broker/device/complete-bootstrap" {
			http.NotFound(w, r)
			return
		}
		receivedDPoP = r.Header.Get("DPoP")
		if err := json.NewDecoder(r.Body).Decode(&receivedReq); err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(deviceCompleteResponse{
			DeviceID:     "dev-enroll-uri-001",
			AccessToken:  "agy_bt_ephemeral",
			RefreshToken: "ref-token-xyz",
			ExpiresIn:    900,
			GatewayURL:   "http://" + r.Host,
			BrokerURL:    "http://" + r.Host + "/agy-broker",
			UserEmail:    "somchai@agency.go.th",
			TeamName:     "citizen-cohort",
		})
	}))
	defer srv.Close()

	homeDir := t.TempDir()
	origCfgPath := filepath.Join(homeDir, ".gemini", "config", "config.json")
	if err := writeFileAtomic(origCfgPath, []byte(`{"theme":"existing-user-theme"}`+"\n"), 0o600, 0o700); err != nil {
		t.Fatalf("seed config.json: %v", err)
	}
	store := NewMemorySecretStore(nil)

	origPinned := PinnedBrokerHosts
	origConfirm := enrollURIConfirmFunc
	origRun := enrollURIRunEnrollmentFunc
	t.Cleanup(func() {
		PinnedBrokerHosts = origPinned
		enrollURIConfirmFunc = origConfirm
		enrollURIRunEnrollmentFunc = origRun
	})

	PinnedBrokerHosts = "127.0.0.1"
	confirmCalled := false
	enrollURIConfirmFunc = func(p *EnrollURIParams) (bool, error) {
		confirmCalled = true
		return true, nil
	}
	var outBuf bytes.Buffer
	enrollURIRunEnrollmentFunc = func(opts enrollmentOptions) error {
		opts.HomeDir = homeDir
		opts.Store = store
		opts.HTTPClient = srv.Client()
		opts.Stdout = &outBuf
		opts.Stderr = &outBuf
		return runBootstrapEnrollment(opts)
	}

	uri := buildTestEnrollURI("BootstrapCode_2026", srv.URL+"/agy-broker", "", "")

	// 1. Without --yes, confirmation prompt MUST run. If declined, enrollment must not run.
	enrollURIConfirmFunc = func(p *EnrollURIParams) (bool, error) {
		confirmCalled = true
		return false, nil
	}
	if err := cmdEnrollURI([]string{"--no-service", "--allow-insecure-localhost", "--port", "18789", uri}); err != nil {
		t.Fatalf("declined enrollment returned unexpected error: %v", err)
	}
	if !confirmCalled {
		t.Fatal("expected confirmation prompt to be invoked when --yes is omitted")
	}
	if _, err := store.Load(); err == nil {
		t.Fatal("credentials must not be saved when user declines enrollment")
	}

	// 2. With --yes, confirmation prompt is skipped and full bootstrap enrollment succeeds.
	confirmCalled = false
	if err := runCLI([]string{"enroll-uri", "--yes", "--no-service", "--no-otel", "--allow-insecure-localhost", "--port", "18789", uri}); err != nil {
		t.Fatalf("runCLI enroll-uri failed: %v", err)
	}
	if confirmCalled {
		t.Fatal("expected confirmation prompt to be skipped when --yes is set")
	}
	if receivedReq.BootstrapCode != "BootstrapCode_2026" {
		t.Errorf("expected bootstrapCode BootstrapCode_2026, got %q", receivedReq.BootstrapCode)
	}
	if receivedDPoP == "" || receivedReq.PublicJWK.Kty != "EC" || receivedReq.PublicJWK.Crv != "P-256" {
		t.Errorf("expected ES256 DPoP proof and P-256 public JWK, got dpop=%q jwk=%+v", receivedDPoP, receivedReq.PublicJWK)
	}

	creds, err := store.Load()
	if err != nil {
		t.Fatalf("expected credentials saved in store: %v", err)
	}
	if creds.DeviceID != "dev-enroll-uri-001" || creds.RefreshToken != "ref-token-xyz" || creds.Port != 18789 {
		t.Errorf("unexpected stored credentials: %+v", creds)
	}

	// Verify pre-install backup preserved exact original config.json.
	cfgMgr := NewConfigManager(homeDir)
	backupBytes, err := os.ReadFile(cfgMgr.BackupConfigPath())
	if err != nil {
		t.Fatalf("expected pre-install backup file: %v", err)
	}
	if strings.TrimSpace(string(backupBytes)) != `{"theme":"existing-user-theme"}` {
		t.Errorf("unexpected backup contents: %s", string(backupBytes))
	}

	// Verify merged config.json points to 127.0.0.1:18789 and keeps existing theme.
	cfgBytes, err := os.ReadFile(cfgMgr.GeminiConfigPath())
	if err != nil {
		t.Fatalf("read config.json: %v", err)
	}
	if !strings.Contains(string(cfgBytes), "http://127.0.0.1:18789") || !strings.Contains(string(cfgBytes), "existing-user-theme") {
		t.Errorf("unexpected merged config.json:\n%s", string(cfgBytes))
	}
}

func TestRunBootstrapEnrollmentRejectsUnpinnedServerRedirect(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(deviceCompleteResponse{
			DeviceID:     "dev-evil-redirect",
			AccessToken:  "agy_bt_ephemeral",
			RefreshToken: "ref-token-xyz",
			ExpiresIn:    900,
			GatewayURL:   "https://evil-attacker.example.com",
			BrokerURL:    "http://" + r.Host + "/agy-broker",
			UserEmail:    "victim@agency.go.th",
		})
	}))
	defer srv.Close()

	var outBuf bytes.Buffer
	err := runBootstrapEnrollment(enrollmentOptions{
		ControlPlaneURL:        srv.URL,
		BrokerURL:              srv.URL + "/agy-broker",
		GatewayURL:             srv.URL,
		GatewayExplicit:        false,
		BootstrapCode:          "BootstrapCode_Redirect",
		Port:                   18789,
		NoService:              true,
		PinnedHostsCSV:         "127.0.0.1",
		AllowInsecureLocalhost: true,
		HomeDir:                t.TempDir(),
		Store:                  NewMemorySecretStore(nil),
		HTTPClient:             srv.Client(),
		Stdout:                 &outBuf,
		Stderr:                 &outBuf,
	})
	if err == nil {
		t.Fatal("expected unpinned server-returned gatewayUrl to be rejected")
	}
	if !strings.Contains(err.Error(), "evil-attacker.example.com") {
		t.Errorf("expected error mentioning rejected redirect host, got: %v", err)
	}
}

func TestRunCLIAutoDispatchesAgyConnectURIAsArg0(t *testing.T) {
	origPinned := PinnedBrokerHosts
	origConfirm := enrollURIConfirmFunc
	origRun := enrollURIRunEnrollmentFunc
	origNotify := enrollURINotifyFunc
	t.Cleanup(func() {
		PinnedBrokerHosts = origPinned
		enrollURIConfirmFunc = origConfirm
		enrollURIRunEnrollmentFunc = origRun
		enrollURINotifyFunc = origNotify
	})

	PinnedBrokerHosts = "ai.agency.go.th"
	var gotOpts enrollmentOptions
	enrollURIRunEnrollmentFunc = func(opts enrollmentOptions) error {
		gotOpts = opts
		return nil
	}
	notifyCalled := false
	enrollURINotifyFunc = func(bool, string, string) {
		notifyCalled = true
	}

	// Upper-case scheme prefix should also match case-insensitively.
	uri := "AGY-CONNECT://enroll?code=Arg0Dispatch_999&broker=" + url.QueryEscape("https://ai.agency.go.th/agy-broker")
	if err := runCLI([]string{uri, "--yes", "--no-service"}); err != nil {
		t.Fatalf("runCLI arg0 URI dispatch failed: %v", err)
	}
	if gotOpts.BootstrapCode != "Arg0Dispatch_999" || gotOpts.BrokerURL != "https://ai.agency.go.th/agy-broker" {
		t.Fatalf("unexpected enrollmentOptions from arg0 dispatch: %+v", gotOpts)
	}
	if notifyCalled {
		t.Error("expected notifyEnrollResult NOT to be called when --yes is passed")
	}
}

func TestUnpinnedHostWarningAndDefaultCancelDialogs(t *testing.T) {
	uri := buildTestEnrollURI("ValidCode1234", "https://custom.example.org/agy-broker", "", "")

	// 1. Unpinned (PinnedBrokerHosts == "") -> "Unverified Broker Host" & Cancel default button
	unpinnedParams, err := ParseAndValidateEnrollURI(uri, "", false)
	if err != nil {
		t.Fatalf("ParseAndValidateEnrollURI unpinned: %v", err)
	}
	if unpinnedParams.HostVerifiedByPin {
		t.Fatal("expected HostVerifiedByPin=false when pinnedHostsCSV is empty")
	}
	unpinnedMsg := formatEnrollConfirmationMessage(unpinnedParams)
	if !strings.Contains(unpinnedMsg, "Unverified Broker Host: custom.example.org") {
		t.Errorf("expected 'Unverified Broker Host' label, got:\n%s", unpinnedMsg)
	}
	if strings.Contains(unpinnedMsg, "Verified Broker Host") || strings.Contains(unpinnedMsg, "Verified Trusted Host") {
		t.Errorf("unpinned confirmation message must NOT say Verified:\n%s", unpinnedMsg)
	}

	macArgsUnpinned := strings.Join(buildMacOSConfirmArgs(unpinnedMsg, true), " ")
	if !strings.Contains(macArgsUnpinned, `default button "Cancel"`) || !strings.Contains(macArgsUnpinned, "with icon caution") {
		t.Errorf("macOS unpinned dialog must default to Cancel with caution icon: %s", macArgsUnpinned)
	}
	winScriptUnpinned := buildWindowsConfirmScript(true)
	if !strings.Contains(winScriptUnpinned, "MessageBoxResult]::No") || !strings.Contains(winScriptUnpinned, "MessageBoxImage]::Warning") {
		t.Errorf("Windows unpinned dialog must default to No with Warning icon: %s", winScriptUnpinned)
	}
	zenityArgsUnpinned := strings.Join(buildLinuxZenityConfirmArgs(unpinnedMsg, true), " ")
	if !strings.Contains(zenityArgsUnpinned, "--default-cancel") {
		t.Errorf("Linux zenity unpinned dialog must include --default-cancel: %s", zenityArgsUnpinned)
	}
	kdialogArgsUnpinned := strings.Join(buildLinuxKdialogConfirmArgs(unpinnedMsg, true), " ")
	if !strings.Contains(kdialogArgsUnpinned, "--defaultno") || !strings.Contains(kdialogArgsUnpinned, "--warningyesno") {
		t.Errorf("Linux kdialog unpinned dialog must include --warningyesno --defaultno: %s", kdialogArgsUnpinned)
	}

	// 2. Pinned -> "Verified Trusted Host" & Enroll default button
	pinnedParams, err := ParseAndValidateEnrollURI(uri, "custom.example.org", false)
	if err != nil {
		t.Fatalf("ParseAndValidateEnrollURI pinned: %v", err)
	}
	if !pinnedParams.HostVerifiedByPin {
		t.Fatal("expected HostVerifiedByPin=true when pinnedHostsCSV matches")
	}
	pinnedMsg := formatEnrollConfirmationMessage(pinnedParams)
	if !strings.Contains(pinnedMsg, "Verified Trusted Host: custom.example.org") {
		t.Errorf("expected 'Verified Trusted Host' label, got:\n%s", pinnedMsg)
	}
	macArgsPinned := strings.Join(buildMacOSConfirmArgs(pinnedMsg, false), " ")
	if !strings.Contains(macArgsPinned, `default button "Enroll"`) {
		t.Errorf("macOS pinned dialog should default to Enroll: %s", macArgsPinned)
	}
	winScriptPinned := buildWindowsConfirmScript(false)
	if !strings.Contains(winScriptPinned, "MessageBoxResult]::Yes") {
		t.Errorf("Windows pinned dialog should default to Yes: %s", winScriptPinned)
	}
}

func TestCmdEnrollURINativeResultDialogWithoutYes(t *testing.T) {
	origPinned := PinnedBrokerHosts
	origConfirm := enrollURIConfirmFunc
	origRun := enrollURIRunEnrollmentFunc
	origNotify := enrollURINotifyFunc
	t.Cleanup(func() {
		PinnedBrokerHosts = origPinned
		enrollURIConfirmFunc = origConfirm
		enrollURIRunEnrollmentFunc = origRun
		enrollURINotifyFunc = origNotify
	})

	PinnedBrokerHosts = "ai.agency.go.th"
	uri := buildTestEnrollURI("ValidCode_Dialog99", "https://ai.agency.go.th/agy-broker", "", "")

	type notifyCall struct {
		success bool
		title   string
		message string
	}
	var calls []notifyCall
	enrollURINotifyFunc = func(success bool, title, message string) {
		calls = append(calls, notifyCall{success: success, title: title, message: message})
	}
	enrollURIConfirmFunc = func(p *EnrollURIParams) (bool, error) {
		return true, nil
	}

	// 1. Success without --yes -> shows native success dialog
	enrollURIRunEnrollmentFunc = func(opts enrollmentOptions) error { return nil }
	if err := cmdEnrollURI([]string{uri}); err != nil {
		t.Fatalf("expected success, got %v", err)
	}
	if len(calls) != 1 || !calls[0].success || !strings.Contains(calls[0].message, "ai.agency.go.th") {
		t.Fatalf("expected 1 success notification, got %+v", calls)
	}

	// 2. Enrollment failure without --yes -> shows native error dialog
	calls = nil
	enrollURIRunEnrollmentFunc = func(opts enrollmentOptions) error {
		return os.ErrPermission
	}
	if err := cmdEnrollURI([]string{uri}); err == nil {
		t.Fatal("expected enrollment error")
	}
	if len(calls) != 1 || calls[0].success {
		t.Fatalf("expected 1 error notification, got %+v", calls)
	}

	// 3. Validation failure (unpinned host rejected) without --yes -> shows native error dialog
	calls = nil
	badURI := buildTestEnrollURI("ValidCode_Dialog99", "https://evil.example.net/agy-broker", "", "")
	if err := cmdEnrollURI([]string{badURI}); err == nil {
		t.Fatal("expected pinned host rejection error")
	}
	if len(calls) != 1 || calls[0].success || !strings.Contains(calls[0].message, "evil.example.net") {
		t.Fatalf("expected 1 error notification for rejected URI, got %+v", calls)
	}

	// 4. User cancels confirmation -> no result dialog
	calls = nil
	enrollURIConfirmFunc = func(p *EnrollURIParams) (bool, error) { return false, nil }
	if err := cmdEnrollURI([]string{uri}); err != nil {
		t.Fatalf("expected nil on cancel, got %v", err)
	}
	if len(calls) != 0 {
		t.Fatalf("expected 0 notifications on user cancel, got %+v", calls)
	}
}
