package main

import (
	"bufio"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"
)

type conformanceFixtures struct {
	SchemaVersion        string `json:"schemaVersion"`
	DerivedKeyDerivation struct {
		LocalSecret     string            `json:"localSecret"`
		Keys            map[string]string `json:"keys"`
		HealthChallenge struct {
			Nonce         string `json:"nonce"`
			ExpectedProof string `json:"expectedProof"`
		} `json:"healthChallenge"`
	} `json:"derivedKeyDerivation"`
	PathFiltering []struct {
		Path                 string `json:"path"`
		Allowed              bool   `json:"allowed"`
		Method               string `json:"method"`
		ExpectedStatus       int    `json:"expectedStatus"`
		ExpectedUpstreamPath string `json:"expectedUpstreamPath"`
	} `json:"pathFiltering"`
	StatusCodes []struct {
		Name           string            `json:"name"`
		Method         string            `json:"method"`
		Path           string            `json:"path"`
		Headers        map[string]string `json:"headers"`
		Auth           string            `json:"auth"`
		ExpectedStatus int               `json:"expectedStatus"`
		ForbidBodyKeys []string          `json:"forbidBodyKeys"`
	} `json:"statusCodes"`
	DerivedKeyRoutes []struct {
		Surface        string `json:"surface"`
		Method         string `json:"method"`
		Path           string `json:"path"`
		ExpectedStatus int    `json:"expectedStatus"`
	} `json:"derivedKeyRoutes"`
	StrippedInboundHeaders    []string `json:"strippedInboundHeaders"`
	DerivedStrippedXAgyHeader []string `json:"derivedStrippedXAgyHeaders"`
	UNCRejectedPaths          []string `json:"uncRejectedPaths"`
	RefusalPrecedence         []struct {
		Name  string `json:"name"`
		Input struct {
			StatusCode int               `json:"statusCode"`
			Headers    map[string]string `json:"headers"`
			Body       string            `json:"body"`
		} `json:"input"`
		ExpectedIsFinal      bool   `json:"expectedIsFinal"`
		ExpectedListChanged  *bool  `json:"expectedListChanged"`
		ExpectedTextContains string `json:"expectedTextContains"`
	} `json:"refusalPrecedence"`
	WorkspaceAttribution struct {
		ProjectTag string `json:"projectTag"`
		TeamID     string `json:"teamId"`
		Cases      []struct {
			SendWorkspaceAttribution bool    `json:"sendWorkspaceAttribution"`
			ExpectProject            *string `json:"expectProject"`
			ExpectTeamID             *string `json:"expectTeamId"`
		} `json:"cases"`
	} `json:"workspaceAttribution"`
	RouteWebFetchDefaults struct {
		Broker bool `json:"broker"`
		MTLS   bool `json:"mtls"`
	} `json:"routeWebFetchDefaults"`
}

func sendRawHTTPRequest(t *testing.T, addr, defaultHost, method, rawPath string, headers map[string]string) (*http.Response, string) {
	t.Helper()
	conn, err := net.DialTimeout("tcp", addr, 2*time.Second)
	if err != nil {
		t.Fatalf("dial %s: %v", addr, err)
	}
	defer conn.Close()
	_ = conn.SetDeadline(time.Now().Add(5 * time.Second))

	if method == "" {
		method = http.MethodGet
	}
	host := defaultHost
	hasHost := false
	for k, v := range headers {
		if strings.EqualFold(k, "Host") {
			host = v
			hasHost = true
		}
	}
	var body string
	if method == http.MethodPost {
		body = "{}"
	}
	var sb strings.Builder
	fmt.Fprintf(&sb, "%s %s HTTP/1.1\r\n", method, rawPath)
	if !hasHost {
		fmt.Fprintf(&sb, "Host: %s\r\n", host)
	}
	sb.WriteString("Connection: close\r\n")
	for k, v := range headers {
		fmt.Fprintf(&sb, "%s: %s\r\n", k, v)
	}
	if body != "" {
		fmt.Fprintf(&sb, "Content-Type: application/json\r\nContent-Length: %d\r\n", len(body))
	}
	sb.WriteString("\r\n")
	sb.WriteString(body)

	if _, err := io.WriteString(conn, sb.String()); err != nil {
		t.Fatalf("write raw request %s %s: %v", method, rawPath, err)
	}
	resp, err := http.ReadResponse(bufio.NewReader(conn), &http.Request{Method: method})
	if err != nil {
		t.Fatalf("read raw response %s %s: %v", method, rawPath, err)
	}
	rawBody, err := io.ReadAll(resp.Body)
	resp.Body.Close()
	if err != nil {
		t.Fatalf("read raw body %s %s: %v", method, rawPath, err)
	}
	return resp, string(rawBody)
}

func TestSharedClientConformanceFixtures(t *testing.T) {
	fixturePath := filepath.Join("..", "conformance", "fixtures.json")
	raw, err := os.ReadFile(fixturePath)
	if err != nil {
		t.Fatalf("read shared conformance fixtures %s: %v", fixturePath, err)
	}
	var fx conformanceFixtures
	if err := json.Unmarshal(raw, &fx); err != nil {
		t.Fatalf("parse shared conformance fixtures: %v", err)
	}
	if fx.SchemaVersion == "" {
		t.Fatal("fixtures.json missing schemaVersion")
	}

	localSecret := fx.DerivedKeyDerivation.LocalSecret
	keys := fx.DerivedKeyDerivation.Keys

	// 1. Derived key derivation & health challenge golden vectors
	if got := deriveCopilotCLIKey(localSecret); got != keys["copilot-cli"] {
		t.Errorf("deriveCopilotCLIKey = %q, want %q", got, keys["copilot-cli"])
	}
	if got := deriveClaudeCodeKey(localSecret); got != keys["claude-code"] {
		t.Errorf("deriveClaudeCodeKey = %q, want %q", got, keys["claude-code"])
	}
	if got := deriveCodexKey(localSecret); got != keys["codex"] {
		t.Errorf("deriveCodexKey = %q, want %q", got, keys["codex"])
	}
	if got := deriveOtlpKey(localSecret); got != keys["otlp"] || got == localSecret {
		t.Errorf("deriveOtlpKey = %q, want %q (distinct from localSecret)", got, keys["otlp"])
	}
	envText := RenderGatewayEnv(ApplyConfigOptions{Port: 8787, LocalSecret: localSecret, ExportStandardOtel: true})
	wantOtlpHdr := LocalSecretHeaderName + "=" + keys["otlp"]
	if !strings.Contains(envText, "ANTIGRAVITY_OTEL_EXPORTER_OTLP_HEADERS='"+wantOtlpHdr+"'") ||
		!strings.Contains(envText, "OTEL_EXPORTER_OTLP_HEADERS='"+wantOtlpHdr+"'") {
		t.Errorf("RenderGatewayEnv missing derived OTLP headers %q:\n%s", wantOtlpHdr, envText)
	}
	for _, line := range strings.Split(envText, "\n") {
		if strings.Contains(line, "OTLP_HEADERS") && strings.Contains(line, localSecret) {
			t.Errorf("RenderGatewayEnv must not expose raw master secret in OTLP header line: %s", line)
		}
	}
	if got := computeHealthProof(localSecret, fx.DerivedKeyDerivation.HealthChallenge.Nonce); got != fx.DerivedKeyDerivation.HealthChallenge.ExpectedProof {
		t.Errorf("computeHealthProof = %q, want %q", got, fx.DerivedKeyDerivation.HealthChallenge.ExpectedProof)
	}

	// 2. UNC / device path rejection
	for _, unc := range fx.UNCRejectedPaths {
		enc := base64.RawURLEncoding.EncodeToString([]byte(unc))
		if got := decodeCopilotCLICWD(enc); got != "" {
			t.Errorf("decodeCopilotCLICWD(%q) = %q, want empty", unc, got)
		}
	}

	// 3. Refusal precedence
	for _, tc := range fx.RefusalPrecedence {
		hdr := http.Header{}
		for k, v := range tc.Input.Headers {
			hdr.Set(k, v)
		}
		refusal := readGatewayRefusal(tc.Input.StatusCode, hdr, []byte(tc.Input.Body))
		reason := refusal.finalReason()
		gotFinal := reason != ""
		if gotFinal != tc.ExpectedIsFinal {
			t.Errorf("refusalPrecedence[%s]: isFinal=%v (reason=%q), want %v", tc.Name, gotFinal, reason, tc.ExpectedIsFinal)
			continue
		}
		if tc.ExpectedIsFinal && tc.ExpectedTextContains != "" {
			if !strings.Contains(strings.ToLower(reason), strings.ToLower(tc.ExpectedTextContains)) {
				t.Errorf("refusalPrecedence[%s]: reason %q does not contain %q", tc.Name, reason, tc.ExpectedTextContains)
			}
		}
	}

	// 4. Broker routeWebFetch default
	cfgHome := t.TempDir()
	mgr := NewConfigManager(cfgHome)
	if err := mgr.ApplyConfig(ApplyConfigOptions{Port: 8787, LocalSecret: localSecret, NoOtel: true}); err != nil {
		t.Fatalf("ApplyConfig: %v", err)
	}
	rawCfg, err := os.ReadFile(mgr.GeminiConfigPath())
	if err != nil {
		t.Fatalf("read config.json: %v", err)
	}
	var parsedCfg struct {
		Gateway struct {
			RouteWebFetch bool `json:"routeWebFetch"`
		} `json:"gateway"`
	}
	if err := json.Unmarshal(rawCfg, &parsedCfg); err != nil {
		t.Fatalf("parse config.json: %v", err)
	}
	if parsedCfg.Gateway.RouteWebFetch != fx.RouteWebFetchDefaults.Broker {
		t.Errorf("routeWebFetch = %v, want %v", parsedCfg.Gateway.RouteWebFetch, fx.RouteWebFetchDefaults.Broker)
	}

	// 5. Live LoopbackProxy conformance checks
	type capturedReq struct {
		Method     string
		RequestURI string
		Headers    http.Header
	}
	var upMu sync.Mutex
	var lastUpstream *capturedReq

	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.Copy(io.Discard, r.Body)
		if r.URL.Path == "/agy-broker/token" {
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"accessToken":  BrokerTokenPrefix + "conformance-tok",
				"expiresInSec": 3600,
				"refreshToken": "rt-conformance",
			})
			return
		}
		upMu.Lock()
		lastUpstream = &capturedReq{
			Method:     r.Method,
			RequestURI: r.RequestURI,
			Headers:    r.Header.Clone(),
		}
		upMu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"ok":true}`))
	}))
	defer upstream.Close()

	priv, err := GenerateP256KeyPair()
	if err != nil {
		t.Fatalf("GenerateP256KeyPair: %v", err)
	}
	pkcs8, err := EncodePrivateKeyPKCS8Base64(priv)
	if err != nil {
		t.Fatalf("EncodePrivateKeyPKCS8Base64: %v", err)
	}
	creds := &StoredCredentials{
		DeviceID:             "dev-conformance-1",
		UserEmail:            "user@example.com",
		BrokerURL:            upstream.URL + "/agy-broker",
		GatewayURL:           upstream.URL,
		RefreshToken:         "rt-conformance",
		LocalSecret:          localSecret,
		DevicePrivateKeyPKCS8: pkcs8,
	}
	tm, err := NewTokenManager(NewMemorySecretStore(creds), creds, upstream.Client())
	if err != nil {
		t.Fatalf("NewTokenManager: %v", err)
	}
	proxy := NewLoopbackProxy(tm, upstream.Client())
	proxySrv := httptest.NewServer(proxy)
	defer proxySrv.Close()
	proxyAddr := proxySrv.Listener.Addr().String()
	proxyPort := proxySrv.Listener.Addr().(*net.TCPAddr).Port
	defaultHost := "127.0.0.1:" + strconv.Itoa(proxyPort)

	authHeadersFor := func(kind, cwdSuffix string) map[string]string {
		suffix := ""
		if cwdSuffix != "" {
			suffix = "." + cwdSuffix
		}
		switch kind {
		case "master":
			return map[string]string{LocalSecretHeaderName: localSecret}
		case "wrong":
			return map[string]string{LocalSecretHeaderName: "wrong-secret"}
		case "otlp":
			return map[string]string{LocalSecretHeaderName: keys["otlp"]}
		case "copilot-cli":
			return map[string]string{"Authorization": "Bearer " + keys["copilot-cli"] + suffix}
		case "claude-code":
			return map[string]string{"x-api-key": keys["claude-code"] + suffix}
		case "codex":
			return map[string]string{"Authorization": "Bearer " + keys["codex"] + suffix}
		default:
			return map[string]string{}
		}
	}

	// Health challenge-response header check
	hResp, hBody := sendRawHTTPRequest(t, proxyAddr, defaultHost, http.MethodGet, "/healthz", map[string]string{
		healthNonceHeaderName: fx.DerivedKeyDerivation.HealthChallenge.Nonce,
	})
	if hResp.StatusCode != http.StatusOK {
		t.Fatalf("health challenge status = %d, want 200 (%s)", hResp.StatusCode, hBody)
	}
	if got := hResp.Header.Get(healthProofHeaderName); got != fx.DerivedKeyDerivation.HealthChallenge.ExpectedProof {
		t.Fatalf("health proof = %q, want %q", got, fx.DerivedKeyDerivation.HealthChallenge.ExpectedProof)
	}
	var hParsed map[string]any
	if err := json.Unmarshal([]byte(hBody), &hParsed); err != nil {
		t.Fatalf("parse health body: %v", err)
	}
	if _, leaked := hParsed["deviceId"]; leaked {
		t.Fatalf("unauthenticated /healthz leaked deviceId: %s", hBody)
	}

	// Path filtering
	for _, tc := range fx.PathFiltering {
		upMu.Lock()
		lastUpstream = nil
		upMu.Unlock()
		resp, body := sendRawHTTPRequest(t, proxyAddr, defaultHost, tc.Method, tc.Path, authHeadersFor("master", ""))
		if resp.StatusCode != tc.ExpectedStatus {
			t.Errorf("pathFiltering[%s %s]: got %d, want %d (body=%s)", tc.Method, tc.Path, resp.StatusCode, tc.ExpectedStatus, body)
		}
		if tc.ExpectedUpstreamPath != "" {
			upMu.Lock()
			gotURI := ""
			if lastUpstream != nil {
				gotURI = lastUpstream.RequestURI
			}
			upMu.Unlock()
			if gotURI != tc.ExpectedUpstreamPath {
				t.Errorf("pathFiltering[%s %s]: upstream URI = %q, want %q", tc.Method, tc.Path, gotURI, tc.ExpectedUpstreamPath)
			}
		}
	}

	// Status codes
	for _, tc := range fx.StatusCodes {
		hdrs := authHeadersFor(tc.Auth, "")
		for k, v := range tc.Headers {
			hdrs[k] = strings.ReplaceAll(v, "__PORT__", strconv.Itoa(proxyPort))
		}
		resp, body := sendRawHTTPRequest(t, proxyAddr, defaultHost, tc.Method, tc.Path, hdrs)
		if resp.StatusCode != tc.ExpectedStatus {
			t.Errorf("statusCodes[%s]: got %d, want %d (body=%s)", tc.Name, resp.StatusCode, tc.ExpectedStatus, body)
		}
		if len(tc.ForbidBodyKeys) > 0 {
			var obj map[string]any
			if err := json.Unmarshal([]byte(body), &obj); err != nil {
				t.Errorf("statusCodes[%s]: parse body: %v (%s)", tc.Name, err, body)
				continue
			}
			for _, key := range tc.ForbidBodyKeys {
				if _, exists := obj[key]; exists {
					t.Errorf("statusCodes[%s]: body must not contain key %q (%s)", tc.Name, key, body)
				}
			}
		}
	}

	// Derived key route matrix
	for _, tc := range fx.DerivedKeyRoutes {
		resp, body := sendRawHTTPRequest(t, proxyAddr, defaultHost, tc.Method, tc.Path, authHeadersFor(tc.Surface, ""))
		if resp.StatusCode != tc.ExpectedStatus {
			t.Errorf("derivedKeyRoutes[%s %s %s]: got %d, want %d (body=%s)", tc.Surface, tc.Method, tc.Path, resp.StatusCode, tc.ExpectedStatus, body)
		}
	}

	// Stripped inbound headers & spoofed x-agy-* headers on derived keys
	upMu.Lock()
	lastUpstream = nil
	upMu.Unlock()
	stripHdrs := authHeadersFor("copilot-cli", "")
	for _, h := range fx.StrippedInboundHeaders {
		stripHdrs[h] = "spoofed"
	}
	for _, h := range fx.DerivedStrippedXAgyHeader {
		stripHdrs[h] = "spoofed-agy"
	}
	resp, body := sendRawHTTPRequest(t, proxyAddr, defaultHost, http.MethodGet, "/v1/models", stripHdrs)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("stripped headers check status = %d, want 200 (%s)", resp.StatusCode, body)
	}
	upMu.Lock()
	captured := lastUpstream
	upMu.Unlock()
	if captured == nil {
		t.Fatal("expected upstream request for stripped headers check")
	}
	for _, h := range append(append([]string{}, fx.StrippedInboundHeaders...), fx.DerivedStrippedXAgyHeader...) {
		if got := captured.Headers.Get(h); got != "" {
			t.Errorf("header %q was not stripped on derived key request: got %q", h, got)
		}
	}
	if got := captured.Headers.Get(AttributionClientSurfaceHeader); got != copilotCLISurface {
		t.Errorf("X-AGY-Client-Surface = %q, want %q", got, copilotCLISurface)
	}

	// sendWorkspaceAttribution toggle for derived keys
	projDir := t.TempDir()
	projContent := fmt.Sprintf("project=%s\nteam=%s\n", fx.WorkspaceAttribution.ProjectTag, fx.WorkspaceAttribution.TeamID)
	if err := os.WriteFile(filepath.Join(projDir, ".agy-project"), []byte(projContent), 0o600); err != nil {
		t.Fatalf("write .agy-project: %v", err)
	}
	cwdB64 := base64.RawURLEncoding.EncodeToString([]byte(projDir))
	for _, tc := range fx.WorkspaceAttribution.Cases {
		proxy.SetNoAttribution(!tc.SendWorkspaceAttribution)
		upMu.Lock()
		lastUpstream = nil
		upMu.Unlock()
		resp, body := sendRawHTTPRequest(t, proxyAddr, defaultHost, http.MethodGet, "/v1/models", authHeadersFor("copilot-cli", cwdB64))
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("workspaceAttribution[send=%v]: status=%d (%s)", tc.SendWorkspaceAttribution, resp.StatusCode, body)
		}
		upMu.Lock()
		c := lastUpstream
		upMu.Unlock()
		wantProj := ""
		if tc.ExpectProject != nil {
			wantProj = *tc.ExpectProject
		}
		wantTeam := ""
		if tc.ExpectTeamID != nil {
			wantTeam = *tc.ExpectTeamID
		}
		if got := c.Headers.Get(AttributionProjectHeader); got != wantProj {
			t.Errorf("workspaceAttribution[send=%v]: project=%q, want %q", tc.SendWorkspaceAttribution, got, wantProj)
		}
		if got := c.Headers.Get(AttributionTeamHeader); got != wantTeam {
			t.Errorf("workspaceAttribution[send=%v]: team=%q, want %q", tc.SendWorkspaceAttribution, got, wantTeam)
		}
	}
}
