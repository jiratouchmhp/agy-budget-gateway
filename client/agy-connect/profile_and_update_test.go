package main

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"
)

func TestProfileNameValidationAndPathMapping(t *testing.T) {
	validNames := []string{"default", "staging", "prod-us", "agency_b_01", "a", strings.Repeat("a", 32)}
	for _, name := range validNames {
		got, err := ValidateProfileName(name)
		if err != nil {
			t.Fatalf("expected valid profile name %q, got error: %v", name, err)
		}
		if got != name {
			t.Fatalf("expected %q, got %q", name, got)
		}
	}

	invalidNames := []string{
		"",
		"   ",
		"Prod",
		"my.profile",
		"../escape",
		"foo/bar",
		"has space",
		"name@domain",
		strings.Repeat("a", 33),
	}
	for _, name := range invalidNames {
		if _, err := ValidateProfileName(name); err == nil {
			t.Fatalf("expected invalid profile name %q to fail validation", name)
		}
	}

	home := t.TempDir()

	// "default" keeps 100% legacy service name and file path (zero breaking migration).
	defSvc, err := ProfileKeychainServiceName("default")
	if err != nil || defSvc != "com.antigravity.connect" {
		t.Fatalf("expected default service com.antigravity.connect, got %q (err=%v)", defSvc, err)
	}
	defPath, err := ProfileCredentialsFilePath(home, "default")
	expectedDefPath := filepath.Join(home, ".config", "antigravity", "credentials.enc")
	if err != nil || defPath != expectedDefPath {
		t.Fatalf("expected default path %q, got %q (err=%v)", expectedDefPath, defPath, err)
	}

	// Named profiles map to com.antigravity.connect.<profile> and credentials.<profile>.enc.
	stgSvc, err := ProfileKeychainServiceName("staging-eu")
	if err != nil || stgSvc != "com.antigravity.connect.staging-eu" {
		t.Fatalf("expected com.antigravity.connect.staging-eu, got %q (err=%v)", stgSvc, err)
	}
	stgPath, err := ProfileCredentialsFilePath(home, "staging-eu")
	expectedStgPath := filepath.Join(home, ".config", "antigravity", "credentials.staging-eu.enc")
	if err != nil || stgPath != expectedStgPath {
		t.Fatalf("expected staging path %q, got %q (err=%v)", expectedStgPath, stgPath, err)
	}
}

func TestActiveProfilePersistenceAndResolutionPrecedence(t *testing.T) {
	home := t.TempDir()
	t.Cleanup(func() { _ = SetActiveProfileOverride("") })
	t.Setenv(ProfileEnvVar, "")

	// 1. Default when nothing persisted.
	if got, err := ResolveActiveProfile(home); err != nil || got != DefaultProfileName {
		t.Fatalf("expected default profile, got %q (err=%v)", got, err)
	}

	// 2. Persisted ~/.config/antigravity/active_profile.
	if err := WriteActiveProfile(home, "staging"); err != nil {
		t.Fatalf("WriteActiveProfile: %v", err)
	}
	if got := ReadActiveProfile(home); got != "staging" {
		t.Fatalf("ReadActiveProfile expected staging, got %q", got)
	}
	if got, err := ResolveActiveProfile(home); err != nil || got != "staging" {
		t.Fatalf("ResolveActiveProfile expected staging, got %q (err=%v)", got, err)
	}

	// 3. AGY_CONNECT_PROFILE env var overrides active_profile file.
	t.Setenv(ProfileEnvVar, "agency_a")
	if got, err := ResolveActiveProfile(home); err != nil || got != "agency_a" {
		t.Fatalf("ResolveActiveProfile expected env agency_a, got %q (err=%v)", got, err)
	}

	// 4. Global --profile CLI flag override takes highest precedence over env and file.
	if err := SetActiveProfileOverride("prod-flag"); err != nil {
		t.Fatalf("SetActiveProfileOverride: %v", err)
	}
	if got, err := ResolveActiveProfile(home); err != nil || got != "prod-flag" {
		t.Fatalf("ResolveActiveProfile expected flag prod-flag, got %q (err=%v)", got, err)
	}

	// 5. extractGlobalProfileFlag supports both leading and subcommand placement, without eating wrap child args.
	p1, rem1, err := extractGlobalProfileFlag([]string{"--profile", "staging", "status", "--json"})
	if err != nil || p1 != "staging" || strings.Join(rem1, " ") != "status --json" {
		t.Fatalf("unexpected leading parse: profile=%q rem=%v err=%v", p1, rem1, err)
	}
	p2, rem2, err := extractGlobalProfileFlag([]string{"status", "--profile=agency-2"})
	if err != nil || p2 != "agency-2" || strings.Join(rem2, " ") != "status" {
		t.Fatalf("unexpected trailing parse: profile=%q rem=%v err=%v", p2, rem2, err)
	}
	p3, rem3, err := extractGlobalProfileFlag([]string{"--profile", "prod", "wrap", "--", "--profile", "child-arg"})
	if err != nil || p3 != "prod" || strings.Join(rem3, " ") != "wrap -- --profile child-arg" {
		t.Fatalf("wrap child --profile must not be consumed: profile=%q rem=%v err=%v", p3, rem3, err)
	}
	if _, _, err := extractGlobalProfileFlag([]string{"--profile", "INVALID.NAME", "status"}); err == nil {
		t.Fatal("expected error for invalid --profile name")
	}
}

func TestMultiProfileCredentialIsolationAndSubcommands(t *testing.T) {
	home := t.TempDir()
	t.Cleanup(func() { _ = SetActiveProfileOverride("") })
	t.Setenv(ProfileEnvVar, "")

	priv1, _ := GenerateP256KeyPair()
	pkcs8_1, _ := EncodePrivateKeyPKCS8Base64(priv1)
	priv2, _ := GenerateP256KeyPair()
	pkcs8_2, _ := EncodePrivateKeyPKCS8Base64(priv2)

	makeIsolatedStore := func(homeDir, profile string) (SecretStore, error) {
		enc, err := NewEncryptedFileStoreForProfile(homeDir, profile)
		if err != nil {
			return nil, err
		}
		enc.MachineID = "deterministic-test-machine-id"
		return enc, nil
	}

	defStore, err := makeIsolatedStore(home, "default")
	if err != nil {
		t.Fatalf("default store: %v", err)
	}
	stgStore, err := makeIsolatedStore(home, "staging")
	if err != nil {
		t.Fatalf("staging store: %v", err)
	}

	defCreds := &StoredCredentials{
		DevicePrivateKeyPKCS8: pkcs8_1,
		DeviceID:              "dev-default-1",
		RefreshToken:          "rt-default-secret",
		BrokerURL:             "https://prod.example.com/agy-broker",
		GatewayURL:            "https://prod.example.com",
		UserEmail:             "alice@prod.example.com",
		LocalSecret:           "local-secret-default",
		Port:                  8787,
	}
	stgCreds := &StoredCredentials{
		DevicePrivateKeyPKCS8: pkcs8_2,
		DeviceID:              "dev-staging-2",
		RefreshToken:          "rt-staging-secret",
		BrokerURL:             "https://staging.example.com/agy-broker",
		GatewayURL:            "https://staging.example.com",
		UserEmail:             "alice@staging.example.com",
		LocalSecret:           "local-secret-staging",
		Port:                  8788,
	}

	if err := defStore.Save(defCreds); err != nil {
		t.Fatalf("save default creds: %v", err)
	}
	if err := RecordProfileMetadata(home, "default", defCreds); err != nil {
		t.Fatalf("record default metadata: %v", err)
	}
	if err := stgStore.Save(stgCreds); err != nil {
		t.Fatalf("save staging creds: %v", err)
	}
	if err := RecordProfileMetadata(home, "staging", stgCreds); err != nil {
		t.Fatalf("record staging metadata: %v", err)
	}

	// Verify credentials are completely isolated across files.
	gotDef, err := defStore.Load()
	if err != nil || gotDef.DeviceID != "dev-default-1" || gotDef.GatewayURL != "https://prod.example.com" {
		t.Fatalf("default creds corrupted: %+v (err=%v)", gotDef, err)
	}
	gotStg, err := stgStore.Load()
	if err != nil || gotStg.DeviceID != "dev-staging-2" || gotStg.GatewayURL != "https://staging.example.com" {
		t.Fatalf("staging creds corrupted: %+v (err=%v)", gotStg, err)
	}

	// `profile use staging` persists active_profile and updates local gateway config.
	var out bytes.Buffer
	if err := runProfileCommand([]string{"use", "staging"}, home, &out, makeIsolatedStore); err != nil {
		t.Fatalf("profile use staging: %v", err)
	}
	if ReadActiveProfile(home) != "staging" {
		t.Fatalf("expected active profile staging, got %q", ReadActiveProfile(home))
	}

	// `profile list --json` returns both profiles with staging active.
	out.Reset()
	if err := runProfileCommand([]string{"list", "--json"}, home, &out, makeIsolatedStore); err != nil {
		t.Fatalf("profile list --json: %v", err)
	}
	var listed []ProfileInfo
	if err := json.Unmarshal(out.Bytes(), &listed); err != nil {
		t.Fatalf("unmarshal profile list: %v", err)
	}
	if len(listed) != 2 {
		t.Fatalf("expected 2 profiles, got %d (%+v)", len(listed), listed)
	}
	if listed[0].Name != "default" || listed[0].Active || listed[0].Service != "com.antigravity.connect" {
		t.Fatalf("unexpected default entry: %+v", listed[0])
	}
	if listed[1].Name != "staging" || !listed[1].Active || listed[1].Service != "com.antigravity.connect.staging" {
		t.Fatalf("unexpected staging entry: %+v", listed[1])
	}

	// `profile delete staging` revokes staging best-effort, deletes staging credentials, resets active profile to default,
	// and leaves default credentials untouched!
	origRevoke := profileRevokeDeviceFn
	var revokedDeviceID string
	profileRevokeDeviceFn = func(c *StoredCredentials) error {
		if c != nil {
			revokedDeviceID = c.DeviceID
		}
		return nil
	}
	t.Cleanup(func() { profileRevokeDeviceFn = origRevoke })

	out.Reset()
	if err := runProfileCommand([]string{"delete", "staging"}, home, &out, makeIsolatedStore); err != nil {
		t.Fatalf("profile delete staging: %v", err)
	}
	if revokedDeviceID != "dev-staging-2" {
		t.Fatalf("expected profile delete to invoke best-effort revoke for dev-staging-2, got %q", revokedDeviceID)
	}
	if ReadActiveProfile(home) != DefaultProfileName {
		t.Fatalf("expected active profile reset to default, got %q", ReadActiveProfile(home))
	}
	if _, err := stgStore.Load(); err != ErrCredentialsNotFound {
		t.Fatalf("expected staging credentials deleted, got err=%v", err)
	}
	if stillDef, err := defStore.Load(); err != nil || stillDef.DeviceID != "dev-default-1" {
		t.Fatalf("default credentials should remain intact after deleting staging: %+v (err=%v)", stillDef, err)
	}
}

func TestCompareSemver(t *testing.T) {
	cases := []struct {
		a, b string
		want int
	}{
		{"1.1.0", "1.1.0", 0},
		{"v1.1.0", "1.1.0", 0},
		{"1.1.0+build.42", "1.1.0+build.99", 0},
		{"1.1.0", "1.2.0", -1},
		{"1.10.0", "1.2.0", 1},
		{"2.0.0", "1.99.99", 1},
		{"1.2.0-rc.1", "1.2.0", -1},
		{"1.2.0", "1.2.0-beta.1", 1},
		{"1.2.0-alpha.1", "1.2.0-alpha.2", -1},
		{"1.2.0-alpha.2", "1.2.0-alpha.10", -1},
		{"1.2.0-alpha.1", "1.2.0-beta.1", -1},
		{"1.2", "1.2.0", 0},
	}
	for _, tc := range cases {
		if got := compareSemver(tc.a, tc.b); got != tc.want {
			t.Errorf("compareSemver(%q, %q) = %d, want %d", tc.a, tc.b, got, tc.want)
		}
	}
}

func TestSelfUpdateCheckVerifiedInstallAndFailClosedOnSHA256Mismatch(t *testing.T) {
	binFilename, err := ExpectedBinaryFilename(runtime.GOOS, runtime.GOARCH)
	if err != nil {
		t.Skipf("platform not in binary allowlist: %v", err)
	}

	newBinaryPayload := []byte("#!/bin/sh\necho agy-connect-v2.1.0\n")
	sum := sha256.Sum256(newBinaryPayload)
	validSHA := hex.EncodeToString(sum[:])
	checksumsBody := []byte(validSHA + "  " + binFilename + "\n")
	missingChecksumsBody := []byte("aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa  other-file.bin\n")
	pubKey, privKey, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatalf("generate ed25519 key: %v", err)
	}
	pubKeyB64 := base64.StdEncoding.EncodeToString(pubKey)

	var serveCorruptBinary bool
	var serveMissingChecksum bool
	var useAPIFallback bool

	var srv *httptest.Server
	srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/agy-broker/setup/manifest":
			if useAPIFallback {
				http.NotFound(w, r)
				return
			}
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(SetupManifest{
				LatestVersion:       "2.1.0",
				MinSupportedVersion: "2.0.5",
				ChecksumsURL:        srv.URL + "/agy-broker/setup/checksums.txt",
				ChecksumsEd25519URL: srv.URL + "/agy-broker/setup/SHA256SUMS.ed25519",
				Artifacts: []SetupManifestArtifact{
					{
						ID:          "binary-current",
						Kind:        "binary",
						OS:          runtime.GOOS,
						Arch:        runtime.GOARCH,
						Filename:    binFilename,
						Available:   true,
						SizeBytes:   int64(len(newBinaryPayload)),
						SHA256:      validSHA,
						DownloadURL: srv.URL + "/agy-broker/setup/binary/" + runtime.GOOS + "/" + runtime.GOARCH,
					},
				},
			})
		case "/api/v1/setup/manifest":
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(SetupManifest{
				LatestVersion:       "2.1.0",
				MinSupportedVersion: "2.0.5",
				ChecksumsURL:        srv.URL + "/api/v1/setup/checksums.txt",
			})
		case "/agy-broker/setup/checksums.txt", "/api/v1/setup/checksums.txt":
			w.Header().Set("Content-Type", "text/plain")
			if serveMissingChecksum {
				_, _ = w.Write(missingChecksumsBody)
				return
			}
			_, _ = w.Write(checksumsBody)
		case "/agy-broker/setup/SHA256SUMS.ed25519":
			payload := checksumsBody
			if serveMissingChecksum {
				payload = missingChecksumsBody
			}
			sig := ed25519.Sign(privKey, payload)
			_, _ = w.Write([]byte(base64.StdEncoding.EncodeToString(sig) + "\n"))
		case "/agy-broker/setup/binary/" + runtime.GOOS + "/" + runtime.GOARCH:
			w.Header().Set("Content-Type", "application/octet-stream")
			if serveCorruptBinary {
				_, _ = w.Write([]byte("TAMPERED_BINARY_PAYLOAD"))
				return
			}
			_, _ = w.Write(newBinaryPayload)
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(srv.Close)

	tmpDir := t.TempDir()
	targetBin := filepath.Join(tmpDir, "agy-connect")
	origContent := []byte("original-v2.0.0-binary")
	if err := os.WriteFile(targetBin, origContent, 0o755); err != nil {
		t.Fatalf("write original binary: %v", err)
	}

	// 1. --check mode reports updateAvailable + belowMinimum without replacing binary (even without pinned key).
	checkRes, err := RunSelfUpdate(context.Background(), UpdateOptions{
		GatewayURL:             srv.URL,
		CheckOnly:              true,
		CurrentVersion:         "2.0.0",
		ExecutablePath:         targetBin,
		HTTPClient:             srv.Client(),
		AllowInsecureLocalhost: true,
	})
	if err != nil {
		t.Fatalf("RunSelfUpdate --check: %v", err)
	}
	if !checkRes.UpdateAvailable || !checkRes.BelowMinimum || checkRes.Updated {
		t.Fatalf("unexpected check result: %+v", checkRes)
	}
	if checkRes.LatestVersion != "2.1.0" || checkRes.MinSupportedVersion != "2.0.5" {
		t.Fatalf("unexpected manifest versions: %+v", checkRes)
	}
	if got, _ := os.ReadFile(targetBin); !bytes.Equal(got, origContent) {
		t.Fatal("--check must not modify target binary")
	}

	// 2. Fallback to /api/v1/setup/manifest when /agy-broker/setup/manifest returns 404.
	useAPIFallback = true
	fbRes, err := RunSelfUpdate(context.Background(), UpdateOptions{
		GatewayURL:             srv.URL,
		CheckOnly:              true,
		CurrentVersion:         "2.1.0",
		ExecutablePath:         targetBin,
		HTTPClient:             srv.Client(),
		AllowInsecureLocalhost: true,
	})
	useAPIFallback = false
	if err != nil {
		t.Fatalf("RunSelfUpdate fallback: %v", err)
	}
	if !strings.HasSuffix(fbRes.ManifestURL, "/api/v1/setup/manifest") || fbRes.UpdateAvailable || fbRes.BelowMinimum {
		t.Fatalf("unexpected fallback result: %+v", fbRes)
	}

	// 3. Fail closed on SHA-256 mismatch — original binary MUST remain untouched!
	serveCorruptBinary = true
	_, err = RunSelfUpdate(context.Background(), UpdateOptions{
		GatewayURL:                srv.URL,
		CheckOnly:                 false,
		CurrentVersion:            "2.0.0",
		ExecutablePath:            targetBin,
		HTTPClient:                srv.Client(),
		UpdateSigningPublicKeyB64: pubKeyB64,
		AllowInsecureLocalhost:    true,
	})
	serveCorruptBinary = false
	if err == nil || !strings.Contains(err.Error(), "SHA-256") {
		t.Fatalf("expected SHA-256 verification error, got: %v", err)
	}
	if got, _ := os.ReadFile(targetBin); !bytes.Equal(got, origContent) {
		t.Fatal("target binary was modified despite SHA-256 mismatch!")
	}

	// 4. Fail closed when checksums.txt does not list the binary.
	serveMissingChecksum = true
	_, err = RunSelfUpdate(context.Background(), UpdateOptions{
		GatewayURL:                srv.URL,
		CheckOnly:                 false,
		CurrentVersion:            "2.0.0",
		ExecutablePath:            targetBin,
		HTTPClient:                srv.Client(),
		UpdateSigningPublicKeyB64: pubKeyB64,
		AllowInsecureLocalhost:    true,
	})
	serveMissingChecksum = false
	if err == nil || !strings.Contains(err.Error(), "failing closed") {
		t.Fatalf("expected fail-closed missing checksum error, got: %v", err)
	}

	// 5. Verified Ed25519 + SHA-256 download atomically replaces target binary and preserves executable permissions.
	updRes, err := RunSelfUpdate(context.Background(), UpdateOptions{
		GatewayURL:                srv.URL,
		CheckOnly:                 false,
		CurrentVersion:            "2.0.0",
		ExecutablePath:            targetBin,
		HTTPClient:                srv.Client(),
		UpdateSigningPublicKeyB64: pubKeyB64,
		AllowInsecureLocalhost:    true,
	})
	if err != nil {
		t.Fatalf("verified RunSelfUpdate failed: %v", err)
	}
	if !updRes.Updated || updRes.SHA256 != validSHA {
		t.Fatalf("unexpected update result: %+v", updRes)
	}
	gotNew, err := os.ReadFile(targetBin)
	if err != nil || !bytes.Equal(gotNew, newBinaryPayload) {
		t.Fatalf("target binary was not atomically replaced: got %q (err=%v)", string(gotNew), err)
	}
	if runtime.GOOS != "windows" {
		info, _ := os.Stat(targetBin)
		if info.Mode().Perm()&0o100 == 0 {
			t.Fatalf("updated binary is not executable: mode=%o", info.Mode().Perm())
		}
	}
}

func TestProxyMinClientVersionHeaderAndHTTP426UpgradeHint(t *testing.T) {
	priv, _ := GenerateP256KeyPair()
	pkcs8, _ := EncodePrivateKeyPKCS8Base64(priv)
	localSecret := "upgrade-hint-local-secret"

	var return426 bool
	brokerSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/agy-broker/token" {
			http.NotFound(w, r)
			return
		}
		if return426 {
			w.Header().Set(MinClientVersionHeader, "2.2.0")
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusUpgradeRequired)
			_ = json.NewEncoder(w).Encode(map[string]string{
				"code":                "CLIENT_UPGRADE_REQUIRED",
				"error":               "Client version is unsupported",
				"minSupportedVersion": "2.2.0",
			})
			return
		}
		w.Header().Set(MinClientVersionHeader, "2.1.0")
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(TokenRefreshResponse{
			DeviceID:     "dev-upg-1",
			AccessToken:  makeFakeBrokerJWT(time.Now().Add(15*time.Minute), 1),
			RefreshToken: "rt-upg-rotated",
			ExpiresIn:    900,
			GatewayURL:   "https://gw.example.com",
		})
	}))
	t.Cleanup(brokerSrv.Close)

	creds := &StoredCredentials{
		DevicePrivateKeyPKCS8: pkcs8,
		DeviceID:              "dev-upg-1",
		RefreshToken:          "rt-upg-initial",
		BrokerURL:             brokerSrv.URL + "/agy-broker",
		GatewayURL:            brokerSrv.URL,
		UserEmail:             "dev@example.com",
		LocalSecret:           localSecret,
		Port:                  8787,
	}

	// Case 1: HTTP 200 with X-AGY-Min-Client-Version > Version surfaces upgrade hint in /_agy_connect/health.
	tm1, err := NewTokenManager(NewMemorySecretStore(creds), creds, brokerSrv.Client())
	if err != nil {
		t.Fatalf("NewTokenManager: %v", err)
	}
	if _, err := tm1.GetToken(context.Background()); err != nil {
		t.Fatalf("GetToken soft-warn failed: %v", err)
	}
	health1 := tm1.SnapshotHealth()
	if !health1.UpgradeRequired || health1.MinClientVersion != "2.1.0" || !strings.Contains(health1.UpgradeHint, "agy-connect update") {
		t.Fatalf("expected upgrade hint in health snapshot, got: %+v", health1)
	}

	// Case 2: HTTP 426 Upgrade Required returns 426 Google API error + surfaces upgrade hint in health.
	return426 = true
	tm2, err := NewTokenManager(NewMemorySecretStore(creds), creds, brokerSrv.Client())
	if err != nil {
		t.Fatalf("NewTokenManager 426: %v", err)
	}
	proxy := NewLoopbackProxy(tm2, brokerSrv.Client())
	proxySrv := httptest.NewServer(proxy)
	t.Cleanup(proxySrv.Close)

	req, _ := http.NewRequest(http.MethodGet, proxySrv.URL+"/v1/models", nil)
	req.Header.Set(LocalSecretHeaderName, localSecret)
	resp, err := proxySrv.Client().Do(req)
	if err != nil {
		t.Fatalf("proxy request: %v", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusUpgradeRequired {
		t.Fatalf("expected HTTP 426 Upgrade Required, got %d", resp.StatusCode)
	}

	healthReq, _ := http.NewRequest(http.MethodGet, proxySrv.URL+"/_agy_connect/health", nil)
	healthReq.Header.Set(LocalSecretHeaderName, localSecret)
	healthResp, err := proxySrv.Client().Do(healthReq)
	if err != nil {
		t.Fatalf("health request: %v", err)
	}
	defer healthResp.Body.Close()
	var h HealthResponse
	_ = json.NewDecoder(healthResp.Body).Decode(&h)
	if !h.UpgradeRequired || h.MinClientVersion != "2.2.0" || !strings.Contains(h.UpgradeHint, "agy-connect update") {
		t.Fatalf("expected 426 upgrade hint in /_agy_connect/health, got: %+v", h)
	}
}

func TestHeadlessCICDWorkloadExchangeLogin(t *testing.T) {
	home := t.TempDir()
	// Pre-populate an existing config.json to verify preservation of non-gateway keys + backup!
	cfgMgr := NewConfigManager(home)
	if err := os.MkdirAll(cfgMgr.GeminiConfigDir(), 0o700); err != nil {
		t.Fatalf("mkdir config dir: %v", err)
	}
	if err := os.WriteFile(cfgMgr.GeminiConfigPath(), []byte(`{"theme":"minimal"}`+"\n"), 0o600); err != nil {
		t.Fatalf("seed config.json: %v", err)
	}

	expectedOIDC := "eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJyZXBvOm9yZy9hcHAifQ.c2ln"
	issuedWorkloadToken := makeFakeBrokerJWT(time.Now().Add(30*time.Minute), 77)

	var seenBody workloadExchangeRequest
	var returnBadToken bool
	gwSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/agy-broker/workload-exchange" || r.Method != http.MethodPost {
			http.NotFound(w, r)
			return
		}
		if err := json.NewDecoder(r.Body).Decode(&seenBody); err != nil {
			http.Error(w, "bad json", http.StatusBadRequest)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		if returnBadToken {
			_ = json.NewEncoder(w).Encode(map[string]any{"accessToken": "not-a-broker-token"})
			return
		}
		_ = json.NewEncoder(w).Encode(workloadExchangeResponse{
			AccessToken:      issuedWorkloadToken,
			ExpiresIn:        1800,
			ServiceAccountID: seenBody.SAID,
			Principal:        "ci-bot@example.com",
			TeamName:         "Release Engineering",
			AllowedModels: []AllowedModelEntry{
				{ModelID: "gemini-4-hydrogen", DisplayName: "Gemini 4 Hydrogen", Provider: "google", SupportsThinking: true},
			},
		})
	}))
	t.Cleanup(gwSrv.Close)

	// 1. Direct --oidc-token + --sa-id + --gateway.
	var stdout bytes.Buffer
	res, err := runWorkloadLogin(context.Background(), workloadLoginOptions{
		GatewayURL:             gwSrv.URL,
		OIDCToken:              expectedOIDC,
		SAID:                   "sa-github-ci-01",
		HomeDir:                home,
		HTTPClient:             gwSrv.Client(),
		Stdout:                 &stdout,
		AllowInsecureLocalhost: true,
	})
	if err != nil {
		t.Fatalf("runWorkloadLogin direct failed: %v", err)
	}
	if seenBody.OIDCToken != expectedOIDC || seenBody.SAID != "sa-github-ci-01" || seenBody.ServiceAccountID != "sa-github-ci-01" {
		t.Fatalf("unexpected workload-exchange request body: %+v", seenBody)
	}
	if res.GatewayURL != gwSrv.URL || res.ServiceAccountID != "sa-github-ci-01" || res.ExpiresIn != 1800 {
		t.Fatalf("unexpected workload login result: %+v", res)
	}
	// Never echo raw tokens to stdout!
	if strings.Contains(stdout.String(), issuedWorkloadToken) || strings.Contains(stdout.String(), expectedOIDC) {
		t.Fatalf("workload login leaked secret token to stdout: %s", stdout.String())
	}

	// Verify headless ~/.gemini/config/config.json was written with 0600 perms and preserved existing keys.
	cfgBytes, err := os.ReadFile(cfgMgr.GeminiConfigPath())
	if err != nil {
		t.Fatalf("read written config.json: %v", err)
	}
	if runtime.GOOS != "windows" {
		info, _ := os.Stat(cfgMgr.GeminiConfigPath())
		if info.Mode().Perm() != 0o600 {
			t.Fatalf("expected 0600 permissions on headless config.json, got %o", info.Mode().Perm())
		}
	}
	var parsedCfg map[string]any
	if err := json.Unmarshal(cfgBytes, &parsedCfg); err != nil {
		t.Fatalf("parse headless config.json: %v", err)
	}
	if parsedCfg["theme"] != "minimal" {
		t.Fatalf("expected existing theme key preserved, got %v", parsedCfg["theme"])
	}
	gwSection, _ := parsedCfg["gateway"].(map[string]any)
	if gwSection["enabled"] != true || gwSection["url"] != gwSrv.URL || gwSection["apiKey"] != issuedWorkloadToken {
		t.Fatalf("unexpected gateway config section: %+v", gwSection)
	}

	// 2. --oidc-token-env with GitHub Actions ACTIONS_ID_TOKEN_REQUEST_TOKEN + ACTIONS_ID_TOKEN_REQUEST_URL exchange.
	ghOIDCSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer gh-request-token-opaque" {
			http.Error(w, "unauthorized", http.StatusUnauthorized)
			return
		}
		if r.URL.Query().Get("audience") != gwSrv.URL {
			http.Error(w, "bad audience", http.StatusBadRequest)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]string{"value": expectedOIDC})
	}))
	t.Cleanup(ghOIDCSrv.Close)

	seenBody = workloadExchangeRequest{}
	_, err = runWorkloadLogin(context.Background(), workloadLoginOptions{
		GatewayURL:             gwSrv.URL,
		OIDCTokenEnv:           "ACTIONS_ID_TOKEN_REQUEST_TOKEN",
		SAID:                   "sa-gh-actions",
		HomeDir:                home,
		HTTPClient:             gwSrv.Client(),
		Stdout:                 &bytes.Buffer{},
		AllowInsecureLocalhost: true,
		EnvLookup: func(key string) string {
			switch key {
			case "ACTIONS_ID_TOKEN_REQUEST_TOKEN":
				return "gh-request-token-opaque"
			case "ACTIONS_ID_TOKEN_REQUEST_URL":
				return ghOIDCSrv.URL + "/token?api-version=2.0"
			default:
				return ""
			}
		},
	})
	if err != nil {
		t.Fatalf("GitHub Actions OIDC env workload login failed: %v", err)
	}
	if seenBody.OIDCToken != expectedOIDC {
		t.Fatalf("expected exchanged GitHub Actions JWT, got %q", seenBody.OIDCToken)
	}

	// 3. Reject missing --sa-id before hitting the network.
	_, err = runWorkloadLogin(context.Background(), workloadLoginOptions{
		GatewayURL:             gwSrv.URL,
		OIDCToken:              expectedOIDC,
		HomeDir:                home,
		HTTPClient:             gwSrv.Client(),
		Stdout:                 &bytes.Buffer{},
		AllowInsecureLocalhost: true,
	})
	if err == nil || !strings.Contains(err.Error(), "--sa-id") {
		t.Fatalf("expected --sa-id validation error before network call, got: %v", err)
	}

	// 4. Reject non-agy_bt_ token returned by workload-exchange.
	returnBadToken = true
	_, err = runWorkloadLogin(context.Background(), workloadLoginOptions{
		GatewayURL:             gwSrv.URL,
		OIDCToken:              expectedOIDC,
		SAID:                   "sa-github-ci-01",
		HomeDir:                home,
		HTTPClient:             gwSrv.Client(),
		Stdout:                 &bytes.Buffer{},
		AllowInsecureLocalhost: true,
	})
	if err == nil || !strings.Contains(err.Error(), "agy_bt_") {
		t.Fatalf("expected agy_bt_ prefix validation failure, got: %v", err)
	}
}

func TestProfileUsePreservesFlagsAndAllowedModels(t *testing.T) {
	home := t.TempDir()
	t.Cleanup(func() { _ = SetActiveProfileOverride("") })
	t.Setenv(ProfileEnvVar, "")

	priv1, _ := GenerateP256KeyPair()
	pkcs8_1, _ := EncodePrivateKeyPKCS8Base64(priv1)
	priv2, _ := GenerateP256KeyPair()
	pkcs8_2, _ := EncodePrivateKeyPKCS8Base64(priv2)

	makeIsolatedStore := func(homeDir, profile string) (SecretStore, error) {
		enc, err := NewEncryptedFileStoreForProfile(homeDir, profile)
		if err != nil {
			return nil, err
		}
		enc.MachineID = "deterministic-profile-flags-test"
		return enc, nil
	}

	// Profile A: ExportStandardOtel=true, NoAttribution=true, custom AllowedModels.
	profACreds := &StoredCredentials{
		DevicePrivateKeyPKCS8: pkcs8_1,
		DeviceID:              "dev-prof-a",
		RefreshToken:          "rt-prof-a",
		BrokerURL:             "https://a.example.com/agy-broker",
		GatewayURL:            "https://a.example.com",
		UserEmail:             "alice@a.example.com",
		LocalSecret:           "sec-prof-a",
		Port:                  18801,
		NoOtel:                false,
		ExportStandardOtel:    true,
		NoAttribution:         true,
		AllowedModels: []AllowedModelEntry{
			{ModelID: "gemini-4-carbon", DisplayName: "Carbon Only", Provider: "google", SupportsThinking: true},
		},
	}
	// Profile B: NoOtel=true, custom AllowedModels.
	profBCreds := &StoredCredentials{
		DevicePrivateKeyPKCS8: pkcs8_2,
		DeviceID:              "dev-prof-b",
		RefreshToken:          "rt-prof-b",
		BrokerURL:             "https://b.example.com/agy-broker",
		GatewayURL:            "https://b.example.com",
		UserEmail:             "alice@b.example.com",
		LocalSecret:           "sec-prof-b",
		Port:                  18802,
		NoOtel:                true,
		ExportStandardOtel:    false,
		NoAttribution:         false,
		AllowedModels: []AllowedModelEntry{
			{ModelID: "gemini-4-hydrogen", DisplayName: "Hydrogen Only", Provider: "google", SupportsThinking: true},
		},
	}

	sA, _ := makeIsolatedStore(home, "alpha")
	sB, _ := makeIsolatedStore(home, "beta")
	if err := sA.Save(profACreds); err != nil {
		t.Fatalf("save alpha: %v", err)
	}
	if err := RecordProfileMetadata(home, "alpha", profACreds); err != nil {
		t.Fatalf("record alpha meta: %v", err)
	}
	if err := sB.Save(profBCreds); err != nil {
		t.Fatalf("save beta: %v", err)
	}
	if err := RecordProfileMetadata(home, "beta", profBCreds); err != nil {
		t.Fatalf("record beta meta: %v", err)
	}

	cfgMgr := NewConfigManager(home)

	// Switch to beta -> NoOtel=true, AllowedModels=[gemini-4-hydrogen].
	var out bytes.Buffer
	if err := runProfileCommand([]string{"use", "beta"}, home, &out, makeIsolatedStore); err != nil {
		t.Fatalf("profile use beta: %v", err)
	}
	envBeta, _ := os.ReadFile(cfgMgr.GatewayEnvPath())
	if strings.Contains(string(envBeta), "ANTIGRAVITY_OTEL_EXPORTER_OTLP_ENDPOINT") {
		t.Fatalf("expected NoOtel=true preserved for beta:\n%s", string(envBeta))
	}
	cfgBetaRaw, _ := os.ReadFile(cfgMgr.GeminiConfigPath())
	if !strings.Contains(string(cfgBetaRaw), "Hydrogen Only") || strings.Contains(string(cfgBetaRaw), "Carbon Only") {
		t.Fatalf("expected AllowedModels preserved for beta:\n%s", string(cfgBetaRaw))
	}

	// Switch to alpha -> ExportStandardOtel=true, NoAttribution=true, AllowedModels=[gemini-4-carbon].
	out.Reset()
	if err := runProfileCommand([]string{"use", "alpha"}, home, &out, makeIsolatedStore); err != nil {
		t.Fatalf("profile use alpha: %v", err)
	}
	envAlpha, _ := os.ReadFile(cfgMgr.GatewayEnvPath())
	if !strings.Contains(string(envAlpha), "OTEL_EXPORTER_OTLP_ENDPOINT='http://127.0.0.1:18801/agy-otel'") {
		t.Fatalf("expected ExportStandardOtel=true preserved for alpha:\n%s", string(envAlpha))
	}
	cfgAlphaRaw, _ := os.ReadFile(cfgMgr.GeminiConfigPath())
	if !strings.Contains(string(cfgAlphaRaw), "Carbon Only") {
		t.Fatalf("expected AllowedModels preserved for alpha:\n%s", string(cfgAlphaRaw))
	}
	metaAlpha, ok := GetProfileMetadata(home, "alpha")
	if !ok || !metaAlpha.ExportStandardOtel || !metaAlpha.NoAttribution || metaAlpha.NoOtel || len(metaAlpha.AllowedModels) != 1 || metaAlpha.AllowedModels[0].ModelID != "gemini-4-carbon" {
		t.Fatalf("expected profile metadata preserved for alpha, got: %+v (ok=%v)", metaAlpha, ok)
	}
}
