package main

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/sha256"
	"crypto/x509"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"encoding/pem"
	"errors"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func TestWave3VersionAndStaticHygiene(t *testing.T) {
	if Version != "2.0.0" {
		t.Fatalf("Version = %q, want 2.0.0", Version)
	}
	goMod, err := os.ReadFile("go.mod")
	if err != nil {
		t.Fatalf("read go.mod: %v", err)
	}
	if !strings.Contains(string(goMod), "go 1.25") {
		t.Fatalf("go.mod missing 'go 1.25':\n%s", string(goMod))
	}
	for _, line := range strings.Split(string(goMod), "\n") {
		trimmed := strings.TrimSpace(line)
		if strings.HasPrefix(trimmed, "require ") || trimmed == "require (" {
			t.Fatalf("go.mod must remain stdlib-only with zero external dependencies, found: %s", trimmed)
		}
	}

	entries, err := os.ReadDir(".")
	if err != nil {
		t.Fatalf("ReadDir: %v", err)
	}
	for _, ent := range entries {
		name := ent.Name()
		if !strings.HasSuffix(name, ".go") || strings.HasSuffix(name, "_test.go") {
			continue
		}
		raw, err := os.ReadFile(name)
		if err != nil {
			t.Fatalf("read %s: %v", name, err)
		}
		lower := strings.ToLower(string(raw))
		for _, forbidden := range []string{"add-type", "protecteddata", "windows.forms.messagebox", "findpowershell", "powershell.exe"} {
			if strings.Contains(lower, forbidden) {
				t.Errorf("production file %s still contains forbidden PowerShell/CLM snippet %q", name, forbidden)
			}
		}
		// Ensure PowerShell is never executed (claude_code.go retains only a static legacy string comparison for v1.9.0 uninstall/upgrade cleanup).
		for _, line := range strings.Split(lower, "\n") {
			if strings.Contains(line, "exec.command") && strings.Contains(line, "powershell") {
				t.Errorf("production file %s invokes PowerShell via exec.Command: %s", name, strings.TrimSpace(line))
			}
		}
	}
}

func TestWave3Ed25519UpdateVerificationAndHardening(t *testing.T) {
	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatalf("GenerateKey: %v", err)
	}
	_, otherPriv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatalf("GenerateKey other: %v", err)
	}
	rawPubB64 := base64.StdEncoding.EncodeToString(pub)
	spkiDER, err := x509.MarshalPKIXPublicKey(pub)
	if err != nil {
		t.Fatalf("MarshalPKIXPublicKey: %v", err)
	}
	spkiPubB64 := base64.StdEncoding.EncodeToString(spkiDER)

	if _, err := parsePinnedEd25519PublicKey(""); err == nil {
		t.Fatal("expected error for empty Ed25519 public key")
	}
	if _, err := parsePinnedEd25519PublicKey("not-base64!!!"); err == nil {
		t.Fatal("expected error for malformed Ed25519 public key")
	}
	if _, err := parsePinnedEd25519PublicKey(rawPubB64); err != nil {
		t.Fatalf("parsePinnedEd25519PublicKey(raw): %v", err)
	}
	if _, err := parsePinnedEd25519PublicKey(spkiPubB64); err != nil {
		t.Fatalf("parsePinnedEd25519PublicKey(spki): %v", err)
	}

	binName, err := ExpectedBinaryFilename(runtime.GOOS, runtime.GOARCH)
	if err != nil {
		t.Fatalf("ExpectedBinaryFilename: %v", err)
	}
	newBin := []byte("#!/bin/sh\necho agy-connect-2.1.0\n")
	sum := sha256.Sum256(newBin)
	sumHex := hex.EncodeToString(sum[:])
	sumsBody := []byte(sumHex + "  " + binName + "\n")
	validSig := ed25519.Sign(priv, sumsBody)
	wrongSig := ed25519.Sign(otherPriv, sumsBody)

	var (
		serveSig        = base64.StdEncoding.EncodeToString(validSig) + "\n"
		serveEd25519    = ""
		serveSums       = string(sumsBody)
		latestVer       = "2.1.0"
		minVer          = "1.9.0"
		overrideDLURL   = ""
		overrideSumsURL = ""
	)
	var srv *httptest.Server
	srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/v1/setup/manifest":
			dl := srv.URL + "/api/v1/setup/download/" + binName
			if overrideDLURL != "" {
				dl = overrideDLURL
			}
			m := SetupManifest{
				LatestVersion:       latestVer,
				MinSupportedVersion: minVer,
				ChecksumsURL:        overrideSumsURL,
				Artifacts: []SetupManifestArtifact{{
					ID:          "cli",
					Kind:        "cli",
					OS:          runtime.GOOS,
					Arch:        runtime.GOARCH,
					Filename:    binName,
					Available:   true,
					SizeBytes:   int64(len(newBin)),
					SHA256:      sumHex,
					DownloadURL: dl,
				}},
			}
			_ = json.NewEncoder(w).Encode(m)
		case "/api/v1/setup/checksums.txt":
			_, _ = w.Write([]byte(serveSums))
		case "/api/v1/setup/checksums.txt.sig":
			if serveSig == "" {
				http.NotFound(w, r)
				return
			}
			_, _ = w.Write([]byte(serveSig))
		case "/api/v1/setup/checksums.txt.ed25519":
			if serveEd25519 == "" {
				http.NotFound(w, r)
				return
			}
			_, _ = w.Write([]byte(serveEd25519))
		case "/api/v1/setup/download/" + binName:
			_, _ = w.Write(newBin)
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	makeTarget := func(t *testing.T) string {
		t.Helper()
		p := filepath.Join(t.TempDir(), "agy-connect")
		if err := os.WriteFile(p, []byte("old-2.0.0"), 0o755); err != nil {
			t.Fatal(err)
		}
		return p
	}
	noManaged := []string{filepath.Join(t.TempDir(), "missing.json")}

	// Empty key fails closed on apply, while CheckOnly still works.
	if _, err := RunSelfUpdate(context.Background(), UpdateOptions{
		GatewayURL:             srv.URL,
		ExecutablePath:         makeTarget(t),
		HTTPClient:             srv.Client(),
		AllowInsecureLocalhost: true,
		ManagedSettingsPaths:   noManaged,
	}); err == nil {
		t.Fatal("expected fail-closed error when UpdateSigningPublicKeyB64 is empty")
	}
	if res, err := RunSelfUpdate(context.Background(), UpdateOptions{
		GatewayURL:             srv.URL,
		CheckOnly:              true,
		ExecutablePath:         makeTarget(t),
		HTTPClient:             srv.Client(),
		AllowInsecureLocalhost: true,
		ManagedSettingsPaths:   noManaged,
	}); err != nil || !res.UpdateAvailable {
		t.Fatalf("CheckOnly without pinned key should still succeed: res=%+v err=%v", res, err)
	}

	// Non-loopback http:// rejected even with AllowInsecureLocalhost.
	if _, err := RunSelfUpdate(context.Background(), UpdateOptions{
		GatewayURL:                "http://updates.example.com",
		ExecutablePath:            makeTarget(t),
		HTTPClient:                srv.Client(),
		UpdateSigningPublicKeyB64: rawPubB64,
		AllowInsecureLocalhost:    true,
		ManagedSettingsPaths:      noManaged,
	}); err == nil {
		t.Fatal("expected non-loopback http:// update URL to be rejected")
	}

	// Wrong signing key fails closed.
	serveSig = base64.StdEncoding.EncodeToString(wrongSig)
	if _, err := RunSelfUpdate(context.Background(), UpdateOptions{
		GatewayURL:                srv.URL,
		ExecutablePath:            makeTarget(t),
		HTTPClient:                srv.Client(),
		UpdateSigningPublicKeyB64: rawPubB64,
		AllowInsecureLocalhost:    true,
		ManagedSettingsPaths:      noManaged,
	}); err == nil {
		t.Fatal("expected wrong Ed25519 signature to fail closed")
	}

	// Tampered SHA256SUMS fails closed.
	serveSig = base64.StdEncoding.EncodeToString(validSig)
	serveSums = sumHex + "  " + binName + "\n# tampered\n"
	if _, err := RunSelfUpdate(context.Background(), UpdateOptions{
		GatewayURL:                srv.URL,
		ExecutablePath:            makeTarget(t),
		HTTPClient:                srv.Client(),
		UpdateSigningPublicKeyB64: rawPubB64,
		AllowInsecureLocalhost:    true,
		ManagedSettingsPaths:      noManaged,
	}); err == nil {
		t.Fatal("expected tampered checksums.txt to fail closed")
	}
	serveSums = string(sumsBody)

	// Missing signature fails closed.
	serveSig = ""
	if _, err := RunSelfUpdate(context.Background(), UpdateOptions{
		GatewayURL:                srv.URL,
		ExecutablePath:            makeTarget(t),
		HTTPClient:                srv.Client(),
		UpdateSigningPublicKeyB64: rawPubB64,
		AllowInsecureLocalhost:    true,
		ManagedSettingsPaths:      noManaged,
	}); err == nil {
		t.Fatal("expected missing signature to fail closed")
	}

	// Invalid/cosign-shaped .sig skipped when .ed25519 carries a valid signature; SPKI DER key accepted.
	serveSig = "not-a-64-byte-ed25519-sig"
	serveEd25519 = base64.StdEncoding.EncodeToString(validSig)
	target := makeTarget(t)
	res, err := RunSelfUpdate(context.Background(), UpdateOptions{
		GatewayURL:                srv.URL,
		ExecutablePath:            target,
		HTTPClient:                srv.Client(),
		UpdateSigningPublicKeyB64: spkiPubB64,
		AllowInsecureLocalhost:    true,
		ManagedSettingsPaths:      noManaged,
		Stdout:                    io.Discard,
	})
	if err != nil || !res.Updated || !res.SignatureVerified {
		t.Fatalf("expected signed update via .ed25519 + SPKI key to succeed: res=%+v err=%v", res, err)
	}
	gotBin, _ := os.ReadFile(target)
	if !bytes.Equal(gotBin, newBin) {
		t.Fatalf("updated binary mismatch: got %q", gotBin)
	}

	// Cross-origin downloadUrl rejected when unpinned.
	serveEd25519 = ""
	serveSig = base64.StdEncoding.EncodeToString(validSig)
	overrideDLURL = "https://evil.example.com/" + binName
	if _, err := RunSelfUpdate(context.Background(), UpdateOptions{
		GatewayURL:                srv.URL,
		ExecutablePath:            makeTarget(t),
		HTTPClient:                srv.Client(),
		UpdateSigningPublicKeyB64: rawPubB64,
		AllowInsecureLocalhost:    true,
		ManagedSettingsPaths:      noManaged,
	}); err == nil {
		t.Fatal("expected cross-origin downloadUrl to be rejected when unpinned")
	}
	overrideDLURL = ""

	// serverBehindMinVersion guard refuses update when manifest latest < minSupportedVersion.
	latestVer = "2.0.0"
	minVer = "2.1.0"
	res, err = RunSelfUpdate(context.Background(), UpdateOptions{
		GatewayURL:                srv.URL,
		CheckOnly:                 true,
		ExecutablePath:            makeTarget(t),
		HTTPClient:                srv.Client(),
		UpdateSigningPublicKeyB64: rawPubB64,
		AllowInsecureLocalhost:    true,
		ManagedSettingsPaths:      noManaged,
	})
	if err != nil || !res.ServerBehindMinVersion {
		t.Fatalf("expected ServerBehindMinVersion=true, got res=%+v err=%v", res, err)
	}
	if _, err := RunSelfUpdate(context.Background(), UpdateOptions{
		GatewayURL:                srv.URL,
		Force:                     false,
		ExecutablePath:            makeTarget(t),
		HTTPClient:                srv.Client(),
		UpdateSigningPublicKeyB64: rawPubB64,
		AllowInsecureLocalhost:    true,
		ManagedSettingsPaths:      noManaged,
	}); err == nil {
		t.Fatal("expected apply to fail closed when serverBehindMinVersion is true")
	}

	// cleanupStaleUpdateBinary deletes <exe>.old.
	exeDir := t.TempDir()
	exePath := filepath.Join(exeDir, "agy-connect.exe")
	oldPath := exePath + ".old"
	_ = os.WriteFile(exePath, []byte("new"), 0o755)
	_ = os.WriteFile(oldPath, []byte("old"), 0o755)
	cleanupStaleUpdateBinary(exePath)
	if _, err := os.Stat(oldPath); !os.IsNotExist(err) {
		t.Fatalf("expected %s to be deleted, stat err=%v", oldPath, err)
	}
}

func TestWave3ManagedSettingsAndHostIntersection(t *testing.T) {
	dir := t.TempDir()
	cfgPath := filepath.Join(dir, "managed_extension_settings.json")
	payload := `{"agyConnect.trustedBrokerHosts":["gateway.corp.example","*.eu.corp.example"],"agyConnect.requirePinnedHost":true,"agyConnect.autoUpdate":"notify"}`
	if err := os.WriteFile(cfgPath, []byte(payload), 0o644); err != nil {
		t.Fatal(err)
	}

	// Real OS owner check rejects non-root owner when running unprivileged on Unix.
	if runtime.GOOS != "windows" && os.Geteuid() != 0 {
		if _, err := loadManagedExtensionSettings([]string{cfgPath}); err == nil {
			t.Fatal("expected real verifyManagedSettingsOwnerOS to reject non-root managed settings file")
		}
	}

	// Symlinked file and symlinked parent dir are rejected before owner check.
	if runtime.GOOS != "windows" {
		origVerify := managedSettingsVerifyOwnerFn
		managedSettingsVerifyOwnerFn = func(string, os.FileInfo) error { return nil }
		t.Cleanup(func() { managedSettingsVerifyOwnerFn = origVerify })

		symFile := filepath.Join(dir, "link.json")
		if err := os.Symlink(cfgPath, symFile); err != nil {
			t.Fatal(err)
		}
		if _, err := loadManagedExtensionSettings([]string{symFile}); err == nil {
			t.Fatal("expected symlinked managed settings file to be rejected")
		}

		symDir := filepath.Join(t.TempDir(), "linkdir")
		if err := os.Symlink(dir, symDir); err != nil {
			t.Fatal(err)
		}
		if _, err := loadManagedExtensionSettings([]string{filepath.Join(symDir, "managed_extension_settings.json")}); err == nil {
			t.Fatal("expected symlinked managed settings parent dir to be rejected")
		}

		loaded, err := loadManagedExtensionSettings([]string{cfgPath})
		if err != nil || loaded == nil {
			t.Fatalf("loadManagedExtensionSettings: %+v err=%v", loaded, err)
		}

		// Intersect rather than widen.
		pol, err := resolveEffectiveHostPolicy("gateway.corp.example,evil.example", nil, loaded)
		if err != nil {
			t.Fatalf("resolveEffectiveHostPolicy intersect: %v", err)
		}
		if !pol.RequirePinned || pol.checkHost("gateway", "gateway.corp.example") != nil {
			t.Fatalf("expected gateway.corp.example permitted: %+v", pol)
		}
		if pol.checkHost("gateway", "evil.example") == nil {
			t.Fatalf("expected evil.example rejected after intersection: %+v", pol)
		}

		// Empty intersection fails closed on every host.
		emptyPol, err := resolveEffectiveHostPolicy("evil.example", nil, loaded)
		if err != nil {
			t.Fatalf("resolveEffectiveHostPolicy empty intersection: %v", err)
		}
		if !emptyPol.RequirePinned || len(emptyPol.Patterns) != 0 ||
			emptyPol.checkHost("gateway", "gateway.corp.example") == nil ||
			emptyPol.checkHost("gateway", "evil.example") == nil {
			t.Fatalf("expected empty host intersection to fail closed on all hosts: %+v", emptyPol)
		}

		// requirePinnedHost=true with empty trustedBrokerHosts fails closed on every host.
		reqTrue := true
		emptyManaged := &ManagedExtensionSettings{RequirePinnedHost: &reqTrue}
		reqPol, err := resolveEffectiveHostPolicy("", nil, emptyManaged)
		if err != nil {
			t.Fatalf("resolveEffectiveHostPolicy empty managed: %v", err)
		}
		if !reqPol.RequirePinned || len(reqPol.Patterns) != 0 || reqPol.checkHost("gateway", "gateway.corp.example") == nil {
			t.Fatalf("expected requirePinnedHost=true with empty hosts to fail closed: %+v", reqPol)
		}
	}
}

func TestWave3HealthChallengeAndSecretProtection(t *testing.T) {
	secret := "wave3-local-secret-abcdef0123456789"
	var sawSecretHeader atomic.Bool

	rogue := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.TrimSpace(r.Header.Get(LocalSecretHeaderName)) != "" {
			sawSecretHeader.Store(true)
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"ok":true,"deviceId":"spoofed"}`))
	}))
	defer rogue.Close()

	ok, health := verifyLocalHealthOwnership(context.Background(), rogue.Client(), rogue.URL, secret)
	if ok {
		t.Fatalf("rogue listener without proof must fail verification: ok=%v health=%+v", ok, health)
	}
	if health != nil && (health.DeviceID != "" || health.UserEmail != "" || health.GatewayURL != "") {
		t.Fatalf("rogue listener metadata must be scrubbed when unverified: %+v", health)
	}
	if sawSecretHeader.Load() {
		t.Fatal("verifyLocalHealthOwnership MUST NOT transmit X-AGY-Local-Secret to a rogue listener")
	}

	// Nonces shorter than 16 chars (including all derived-key surface labels) are rejected.
	for _, bad := range []string{"", "copilot-cli", "claude-code", "codex", "otlp", "too-short-15chr", "has space 0123456789"} {
		if isValidHealthNonce(bad) {
			t.Errorf("isValidHealthNonce(%q) = true, want false", bad)
		}
	}
}

func TestWave3ServiceCommandAndTemplates(t *testing.T) {
	home := t.TempDir()
	plist := RenderLaunchAgentPlistWithEnv("/usr/local/bin/agy-connect", 8787, home, map[string]string{})
	if !strings.Contains(plist, "<key>KeepAlive</key>") || !strings.Contains(plist, "<key>PathState</key>") {
		t.Fatalf("macOS plist missing KeepAlive.PathState:\n%s", plist)
	}

	unit := RenderSystemdUnitWithEnvFile("/usr/bin/agy-connect", 8787, linuxServiceEnvPath(home))
	for _, want := range []string{"MemoryMax=512M", "StartLimitIntervalSec=60", "StartLimitBurst=5", "EnvironmentFile=-", "service.env"} {
		if !strings.Contains(unit, want) {
			t.Errorf("systemd unit missing %q:\n%s", want, unit)
		}
	}

	xml := RenderWindowsTaskXMLWithUser(defaultWindowsAgyExePath, 8787, "S-1-5-21-100-200-300-1001")
	for _, want := range []string{"<UserId>S-1-5-21-100-200-300-1001</UserId>", "<LogonType>InteractiveToken</LogonType>", "<RunLevel>LeastPrivilege</RunLevel>"} {
		if !strings.Contains(xml, want) {
			t.Errorf("Windows Task XML missing %q:\n%s", want, xml)
		}
	}

	// Subcommand dispatch: install, status --json, uninstall.
	var installed, uninstalled bool
	var out bytes.Buffer
	deps := serviceCommandDeps{
		HomeDir: home,
		GOOS:    "linux",
		Stdout:  &out,
		Stderr:  io.Discard,
		InstallFn: func(binaryPath string, port int, homeDir string) (*ServiceInstallResult, error) {
			installed = true
			return &ServiceInstallResult{Manager: "systemd-user", Target: "/tmp/unit", Started: true}, nil
		},
		UninstallFn: func(homeDir string) ([]string, error) {
			uninstalled = true
			return []string{"/tmp/unit"}, nil
		},
		StatusFn: func(goos string, port int, homeDir string, localSecret string) ServiceStatusResult {
			return ServiceStatusResult{Installed: true, Running: true, Manager: "systemd-user", Port: port}
		},
		ResolvePortFn: func(homeDir string) (int, string) { return 8787, "sec" },
	}
	if err := runServiceCommand([]string{"install"}, deps); err != nil || !installed {
		t.Fatalf("service install failed: err=%v installed=%v", err, installed)
	}
	out.Reset()
	if err := runServiceCommand([]string{"status", "--json"}, deps); err != nil {
		t.Fatalf("service status --json failed: %v", err)
	}
	var st ServiceStatusResult
	if err := json.Unmarshal(out.Bytes(), &st); err != nil || !st.Installed || !st.Running {
		t.Fatalf("unexpected service status JSON: %s (%v)", out.String(), err)
	}
	if err := runServiceCommand([]string{"uninstall"}, deps); err != nil || !uninstalled {
		t.Fatalf("service uninstall failed: err=%v uninstalled=%v", err, uninstalled)
	}

	// Language-neutral Windows MDM fallback on non-English localized error when existing task is SYSTEM/Admin.
	origRun := serviceRunCmd
	t.Cleanup(func() { serviceRunCmd = origRun })
	var startedTask atomic.Bool
	serviceRunCmd = func(name string, args ...string) ([]byte, error) {
		joined := strings.Join(args, " ")
		switch {
		case strings.Contains(joined, "/Create"):
			return []byte("FEHLER: Zugriff verweigert."), errors.New("exit status 1")
		case strings.Contains(joined, "/Query"):
			return []byte("<Task><Principals><Principal><UserId>S-1-5-18</UserId></Principal></Principals></Task>"), nil
		case strings.Contains(joined, "/Run"):
			startedTask.Store(true)
			return []byte("OK"), nil
		}
		return nil, nil
	}
	if res, err := installWindowsScheduledTask(defaultWindowsAgyExePath, 8787); err != nil || res == nil || !startedTask.Load() {
		t.Fatalf("expected localized MDM fallback to succeed: res=%+v err=%v started=%v", res, err, startedTask.Load())
	}

	// SUDO_USER UID resolution when running as root is exercised via resolveServiceTargetUser.
	t.Setenv("SUDO_USER", "")
	t.Setenv("SUDO_UID", "")
	uid, _, _, _ := resolveServiceTargetUser(home)
	if uid != os.Getuid() {
		t.Errorf("resolveServiceTargetUser uid = %d, want %d", uid, os.Getuid())
	}
}

func TestWave3WriteFileAtomicPreservesHomeModeAndFileStoreGate(t *testing.T) {
	if runtime.GOOS != "windows" {
		fakeHome := t.TempDir()
		if err := os.Chmod(fakeHome, 0o700); err != nil {
			t.Fatal(err)
		}
		t.Setenv("HOME", fakeHome)
		t.Setenv("USERPROFILE", fakeHome)
		target := filepath.Join(fakeHome, ".bashrc")
		if err := writeFileAtomic(target, []byte("# hi\n"), 0o644, 0o755); err != nil {
			t.Fatalf("writeFileAtomic: %v", err)
		}
		info, err := os.Stat(fakeHome)
		if err != nil {
			t.Fatal(err)
		}
		if info.Mode().Perm() != 0o700 {
			t.Fatalf("writeFileAtomic altered $HOME permissions: got %04o, want 0700", info.Mode().Perm())
		}

		// Non-HOME pre-existing 0700 dir must also never be loosened to 0755.
		sub := filepath.Join(fakeHome, "tight")
		if err := os.Mkdir(sub, 0o700); err != nil {
			t.Fatal(err)
		}
		if err := writeFileAtomic(filepath.Join(sub, "f.txt"), []byte("x"), 0o600, 0o755); err != nil {
			t.Fatalf("writeFileAtomic sub: %v", err)
		}
		subInfo, _ := os.Stat(sub)
		if subInfo.Mode().Perm() != 0o700 {
			t.Fatalf("writeFileAtomic loosened pre-existing dir: got %04o, want 0700", subInfo.Mode().Perm())
		}

		// writeConfigFileAtomic refuses symlinked target.
		realCfg := filepath.Join(sub, "real.json")
		symCfg := filepath.Join(sub, "config.json")
		_ = os.WriteFile(realCfg, []byte("{}"), 0o600)
		if err := os.Symlink(realCfg, symCfg); err != nil {
			t.Fatal(err)
		}
		if err := writeConfigFileAtomic(symCfg, []byte(`{"a":1}`), 0o600, 0o700); err == nil {
			t.Fatal("expected writeConfigFileAtomic to refuse symlinked config.json")
		}
	}

	// EncryptedFileStore gate & PBKDF2 iteration cap & AccessToken stripping.
	t.Setenv(AllowFileStoreEnvVar, "")
	SetAllowFileStoreOverride(false)
	t.Cleanup(func() { SetAllowFileStoreOverride(false) })
	if isEncryptedFileStoreAllowed() {
		t.Fatal("EncryptedFileStore must be disabled by default")
	}

	home := t.TempDir()
	ef := NewEncryptedFileStore(home)
	badEnv, _ := json.Marshal(encryptedEnvelope{
		Version:    1,
		KDF:        "pbkdf2-hmac-sha256",
		Iterations: maxEncFilePBKDF2Iter + 1,
		Salt:       base64.StdEncoding.EncodeToString(make([]byte, 16)),
	})
	_ = os.MkdirAll(filepath.Dir(ef.FilePath), 0o700)
	_ = os.WriteFile(ef.FilePath, badEnv, 0o600)
	if _, err := ef.Load(); err == nil {
		t.Fatal("expected EncryptedFileStore.Load to reject Iterations > 1,000,000")
	}

	rawCreds, err := marshalCredentials(&StoredCredentials{
		DeviceID:             "dev-1",
		RefreshToken:         "rt-1",
		AccessToken:          "agy_bt_should_not_be_persisted",
		AccessTokenExpiresAt: time.Now().Add(time.Hour).UTC().Format(time.RFC3339),
	})
	if err != nil {
		t.Fatalf("marshalCredentials: %v", err)
	}
	if strings.Contains(string(rawCreds), "agy_bt_should_not_be_persisted") {
		t.Fatalf("marshalCredentials must strip AccessToken: %s", rawCreds)
	}

	// TokenManager returns store.Save error instead of swallowing it.
	priv, _ := GenerateP256KeyPair()
	pkcs8, _ := EncodePrivateKeyPKCS8Base64(priv)
	broker := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_ = json.NewEncoder(w).Encode(map[string]any{
			"accessToken":  BrokerTokenPrefix + "new-tok",
			"expiresInSec": 900,
			"refreshToken": "rt-2",
		})
	}))
	defer broker.Close()
	baseCreds := &StoredCredentials{
		DeviceID:              "dev-save-err",
		BrokerURL:             broker.URL,
		GatewayURL:            broker.URL,
		RefreshToken:          "rt-1",
		LocalSecret:           "sec-1",
		DevicePrivateKeyPKCS8: pkcs8,
	}
	failStore := &failingSaveSecretStore{creds: baseCreds, saveErr: errors.New("disk full")}
	tm, err := NewTokenManager(failStore, baseCreds, broker.Client())
	if err != nil {
		t.Fatal(err)
	}
	tm.useFileLock = false
	if _, err := tm.GetToken(context.Background()); err == nil {
		t.Fatal("expected TokenManager.GetToken to return store.Save error")
	}
}

type failingSaveSecretStore struct {
	creds   *StoredCredentials
	saveErr error
}

func (f *failingSaveSecretStore) Load() (*StoredCredentials, error) { return f.creds.Clone(), nil }
func (f *failingSaveSecretStore) Save(*StoredCredentials) error     { return f.saveErr }
func (f *failingSaveSecretStore) Delete() error                     { return nil }
func (f *failingSaveSecretStore) BackendName() string               { return "failing-save" }

func TestWave3PrintKeyAndWindowsSIDACLsAndEnv(t *testing.T) {
	home := t.TempDir()
	mgr := NewConfigManager(home)
	secret := "wave3-print-key-secret-0123456789"
	if err := mgr.ApplyConfig(ApplyConfigOptions{Port: 8787, LocalSecret: secret, NoOtel: true}); err != nil {
		t.Fatal(err)
	}
	_ = os.MkdirAll(filepath.Dir(mgr.CopilotCLIKeyPath()), 0o700)
	cpKey := deriveCopilotCLIKey(secret)
	_ = os.WriteFile(mgr.CopilotCLIKeyPath(), []byte(cpKey+"\n"), 0o600)

	var out bytes.Buffer
	err := runPrintKey([]string{"--surface", "copilot-cli"}, printKeyDeps{
		HomeDir: home,
		Getwd:   func() (string, error) { return "/work/demo", nil },
		Stdout:  &out,
		Stderr:  io.Discard,
	})
	wantSuffix := base64.RawURLEncoding.EncodeToString([]byte("/work/demo"))
	if err != nil || strings.TrimSpace(out.String()) != cpKey+"."+wantSuffix {
		t.Fatalf("print-key copilot-cli = %q err=%v, want %q", out.String(), err, cpKey+"."+wantSuffix)
	}

	// --no-cwd and --key-file inside ~/.config/antigravity/*.key
	out.Reset()
	err = runPrintKey([]string{"--surface", "copilot-cli", "--no-cwd", "--key-file", mgr.CopilotCLIKeyPath()}, printKeyDeps{
		HomeDir: home,
		Stdout:  &out,
		Stderr:  io.Discard,
	})
	if err != nil || strings.TrimSpace(out.String()) != cpKey {
		t.Fatalf("print-key --key-file --no-cwd = %q err=%v, want %q", out.String(), err, cpKey)
	}

	// --key-file outside ~/.config/antigravity is rejected.
	outside := filepath.Join(home, "outside.key")
	_ = os.WriteFile(outside, []byte(cpKey), 0o600)
	if err := runPrintKey([]string{"--key-file", outside}, printKeyDeps{HomeDir: home, Stdout: io.Discard, Stderr: io.Discard}); err == nil {
		t.Fatal("expected --key-file outside ~/.config/antigravity to be rejected")
	}

	// --surface otlp
	out.Reset()
	if err := runPrintKey([]string{"--surface", "otlp"}, printKeyDeps{HomeDir: home, Stdout: &out, Stderr: io.Discard}); err != nil || strings.TrimSpace(out.String()) != deriveOtlpKey(secret) {
		t.Fatalf("print-key otlp = %q err=%v, want %q", out.String(), err, deriveOtlpKey(secret))
	}

	// Symlinked key file rejected.
	if runtime.GOOS != "windows" {
		sym := mgr.ClaudeCodeKeyPath()
		_ = os.Symlink(mgr.CopilotCLIKeyPath(), sym)
		if err := runPrintKey([]string{"--surface", "claude-code"}, printKeyDeps{HomeDir: home, Stdout: io.Discard, Stderr: io.Discard}); err == nil {
			t.Fatal("expected symlinked key file to be rejected")
		}
	}

	// Windows SID ACL args use language-neutral SIDs only.
	args, err := buildWindowsOwnerACLArgs(`C:\Users\dev\.config\antigravity\copilot-cli.key`, "S-1-5-21-1-2-3-1001")
	if err != nil {
		t.Fatalf("buildWindowsOwnerACLArgs: %v", err)
	}
	joined := strings.Join(args, " ")
	for _, want := range []string{"*S-1-5-18:(F)", "*S-1-5-32-544:(F)", "*S-1-5-21-1-2-3-1001:(F)"} {
		if !strings.Contains(joined, want) {
			t.Errorf("icacls args missing %q: %s", want, joined)
		}
	}
	for _, english := range []string{"SYSTEM", "Administrators", "Everyone", "Users:"} {
		if strings.Contains(joined, english) {
			t.Errorf("icacls args must not contain English account name %q: %s", english, joined)
		}
	}
	if _, err := buildWindowsOwnerACLArgs(`C:\x`, "SYSTEM"); err == nil {
		t.Fatal("expected non-SID userSID to be rejected")
	}

	// Windows user env changes omit AGY_LLM_GATEWAY_HEADERS, use deriveOtlpKey, drop Unicode-quote model IDs.
	setVars, delKeys := buildWindowsUserEnvChanges(ApplyConfigOptions{
		Port:          8787,
		LocalSecret:   secret,
		AllowedModels: []AllowedModelEntry{{ModelID: "bad\u2019model"}},
	})
	if _, exists := setVars["AGY_LLM_GATEWAY_HEADERS"]; exists {
		t.Fatalf("AGY_LLM_GATEWAY_HEADERS must not be written to HKCU\\Environment: %+v", setVars)
	}
	if got := setVars["ANTIGRAVITY_OTEL_EXPORTER_OTLP_HEADERS"]; got != LocalSecretHeaderName+"="+deriveOtlpKey(secret) {
		t.Fatalf("ANTIGRAVITY_OTEL_EXPORTER_OTLP_HEADERS = %q, want derived OTLP key", got)
	}
	foundDel := false
	for _, k := range delKeys {
		if k == "AGY_LLM_GATEWAY_HEADERS" {
			foundDel = true
		}
	}
	if !foundDel {
		t.Fatalf("expected AGY_LLM_GATEWAY_HEADERS in deleteKeys, got %v", delKeys)
	}
	if isSafeEnvModelID("bad\u2019model") || !isSafeEnvModelID("gemini-4-neon") {
		t.Fatal("isSafeEnvModelID validation failed")
	}
}

func TestWave3RedirectsClockSkewRefreshLockAndListeners(t *testing.T) {
	// Redirect guard.
	httpsReq, _ := http.NewRequest(http.MethodGet, "https://gw.example.com/a", nil)
	httpDowngrade, _ := http.NewRequest(http.MethodGet, "http://gw.example.com/b", nil)
	if err := restrictedUpstreamRedirect(httpDowngrade, []*http.Request{httpsReq}); err == nil {
		t.Fatal("expected https->http redirect to be rejected")
	}
	crossHost, _ := http.NewRequest(http.MethodGet, "https://evil.example.com/b", nil)
	if err := restrictedUpstreamRedirect(crossHost, []*http.Request{httpsReq}); err == nil {
		t.Fatal("expected unpinned cross-host redirect to be rejected")
	}
	if err := restrictedUpstreamRedirect(httpsReq, []*http.Request{httpsReq, httpsReq, httpsReq}); err == nil {
		t.Fatal("expected >2 redirects to be rejected")
	}

	// TokenManager rejects untrusted resp.GatewayURL from /token.
	priv, _ := GenerateP256KeyPair()
	pkcs8, _ := EncodePrivateKeyPKCS8Base64(priv)
	broker := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_ = json.NewEncoder(w).Encode(map[string]any{
			"accessToken":  BrokerTokenPrefix + "tok",
			"expiresInSec": 900,
			"refreshToken": "rt-2",
			"gatewayUrl":   "http://evil.example.com",
		})
	}))
	defer broker.Close()
	urlCreds := &StoredCredentials{
		DeviceID:              "dev-url",
		BrokerURL:             broker.URL,
		GatewayURL:            broker.URL,
		RefreshToken:          "rt-1",
		LocalSecret:           "sec",
		DevicePrivateKeyPKCS8: pkcs8,
	}
	urlStore := NewMemorySecretStore(urlCreds)
	tm, err := NewTokenManager(urlStore, urlCreds, broker.Client())
	if err != nil {
		t.Fatal(err)
	}
	if _, err := tm.GetToken(context.Background()); err != nil {
		t.Fatalf("GetToken should ignore untrusted resp.GatewayURL rather than crashing: %v", err)
	}
	if _, _, gotGW, _, _ := tm.SnapshotMetadata(); gotGW != broker.URL {
		t.Fatalf("untrusted http:// resp.GatewayURL overwrote GatewayURL: got %q, want %q", gotGW, broker.URL)
	}
	if saved, _ := urlStore.Load(); saved == nil || saved.GatewayURL != broker.URL {
		t.Fatalf("untrusted http:// resp.GatewayURL persisted to store: %+v", saved)
	}

	// CLI-23: Clock skew adjustment clamped to ±3600s; ignores plaintext http:// Date.
	fixedNow := time.Date(2027, 1, 2, 12, 0, 0, 0, time.UTC)
	tm.nowFn = func() time.Time { return fixedNow }
	httpReq, _ := http.NewRequest(http.MethodGet, "http://127.0.0.1:8787/token", nil)
	tm.RecordServerDateFromResponse(&http.Response{
		Request: httpReq,
		Header:  http.Header{"Date": []string{fixedNow.Add(10 * time.Minute).Format(http.TimeFormat)}},
	})
	if tm.SnapshotHealth().ClockSkewSec != 0 {
		t.Fatalf("expected plaintext http:// Date to be ignored, got %d", tm.SnapshotHealth().ClockSkewSec)
	}
	httpsURLReq, _ := http.NewRequest(http.MethodGet, "https://broker.example.com/token", nil)
	tm.RecordServerDateFromResponse(&http.Response{
		Request: httpsURLReq,
		Header:  http.Header{"Date": []string{fixedNow.Add(-5 * time.Hour).Format(http.TimeFormat)}},
	})
	if got := tm.SnapshotHealth().ClockSkewSec; got != 3600 {
		t.Fatalf("expected ClockSkewSec clamped to 3600, got %d", got)
	}
	if got := tm.dpopNow(); !got.Equal(fixedNow.Add(-time.Hour)) {
		t.Fatalf("dpopNow = %v, want %v", got, fixedNow.Add(-time.Hour))
	}

	// CLI-22: cmdLogin rejects --oidc-token without --allow-insecure-cli-token.
	if err := cmdLogin([]string{"--control-plane", "https://cp.example.com", "--oidc-token", "secret-jwt"}); err == nil {
		t.Fatal("expected cmdLogin to reject --oidc-token without --allow-insecure-cli-token")
	}

	// CLI-22: refresh.lock never falls back to /tmp and rejects symlinks.
	t.Setenv("HOME", "")
	t.Setenv("USERPROFILE", "")
	if got := DefaultRefreshLockPath(""); got != "" {
		t.Fatalf("DefaultRefreshLockPath with empty home = %q, want empty (no /tmp fallback)", got)
	}
	if _, err := AcquireRefreshFileLock(context.Background(), ""); err == nil {
		t.Fatal("expected AcquireRefreshFileLock(\"\") to fail closed")
	}
	if runtime.GOOS != "windows" {
		d := t.TempDir()
		real := filepath.Join(d, "real")
		_ = os.WriteFile(real, nil, 0o600)
		sym := filepath.Join(d, "refresh.lock")
		_ = os.Symlink(real, sym)
		if _, err := AcquireRefreshFileLock(context.Background(), sym); err == nil {
			t.Fatal("expected AcquireRefreshFileLock to reject symlinked refresh.lock")
		}
	}

	// CLI-20: limitListener caps concurrency at 1 and releases on Close.
	rawLn, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	lim := limitListener(rawLn, 1)
	defer lim.Close()
	accepted := make(chan net.Conn, 2)
	go func() {
		for {
			c, aErr := lim.Accept()
			if aErr != nil {
				return
			}
			accepted <- c
		}
	}()
	c1, err := net.Dial("tcp", rawLn.Addr().String())
	if err != nil {
		t.Fatal(err)
	}
	defer c1.Close()
	s1 := <-accepted
	c2, err := net.Dial("tcp", rawLn.Addr().String())
	if err != nil {
		t.Fatal(err)
	}
	defer c2.Close()
	select {
	case <-accepted:
		t.Fatal("limitListener(1) accepted 2nd connection while 1st was still open")
	case <-time.After(80 * time.Millisecond):
	}
	_ = s1.Close()
	select {
	case s2 := <-accepted:
		_ = s2.Close()
	case <-time.After(2 * time.Second):
		t.Fatal("limitListener(1) did not release slot after 1st connection closed")
	}
}

func TestWave3CAReloadAndRevocationAndConformanceHelpers(t *testing.T) {
	// CLI-18: service proxy env vars & loadServiceEnvIntoProcess.
	t.Setenv("ALL_PROXY", "socks5://127.0.0.1:1080")
	t.Setenv("SSL_CERT_FILE", "/etc/ssl/corp.pem")
	t.Setenv("NODE_EXTRA_CA_CERTS", "/etc/ssl/node.pem")
	collected := collectServiceProxyEnvVars()
	if collected["ALL_PROXY"] != "socks5://127.0.0.1:1080" || collected["SSL_CERT_FILE"] != "/etc/ssl/corp.pem" || collected["NODE_EXTRA_CA_CERTS"] != "/etc/ssl/node.pem" {
		t.Fatalf("collectServiceProxyEnvVars missing expected keys: %+v", collected)
	}
	home := t.TempDir()
	envPath := linuxServiceEnvPath(home)
	_ = os.MkdirAll(filepath.Dir(envPath), 0o700)
	_ = os.WriteFile(envPath, []byte(RenderSystemdEnvFile(map[string]string{
		"HTTPS_PROXY": "http://proxy.corp:8080",
		"ALL_PROXY":   "socks5://override.corp:1080",
	})), 0o600)
	t.Setenv("HTTPS_PROXY", "")
	loadServiceEnvIntoProcess(home)
	if os.Getenv("HTTPS_PROXY") != "http://proxy.corp:8080" {
		t.Fatalf("loadServiceEnvIntoProcess did not populate unset HTTPS_PROXY: %q", os.Getenv("HTTPS_PROXY"))
	}
	if os.Getenv("ALL_PROXY") != "socks5://127.0.0.1:1080" {
		t.Fatalf("loadServiceEnvIntoProcess must not override existing ALL_PROXY: %q", os.Getenv("ALL_PROXY"))
	}

	// CLI-18: reloadingCATransport rebuilds pool on TriggerCAReload / mtime change.
	srv1 := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { _, _ = w.Write([]byte("1")) }))
	defer srv1.Close()
	srv2 := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { _, _ = w.Write([]byte("2")) }))
	defer srv2.Close()
	caFile := filepath.Join(t.TempDir(), "ca.pem")
	writeCert := func(s *httptest.Server) {
		pemBytes := pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: s.Certificate().Raw})
		if err := os.WriteFile(caFile, pemBytes, 0o600); err != nil {
			t.Fatal(err)
		}
	}
	writeCert(srv1)
	rt := newReloadingCATransport(5*time.Second, 0)
	rt.envBundleFn = func() string { return caFile }
	rt.adminPathsFn = func() []string { return nil }
	cl := &http.Client{Transport: rt}
	resp1, err := cl.Get(srv1.URL)
	if err != nil {
		t.Fatalf("expected srv1 trusted with initial CA bundle: %v", err)
	}
	resp1.Body.Close()
	writeCert(srv2)
	future := time.Now().Add(2 * time.Second)
	_ = os.Chtimes(caFile, future, future)
	TriggerCAReload()
	resp2, err := cl.Get(srv2.URL)
	if err != nil {
		t.Fatalf("expected srv2 trusted after CA reload: %v", err)
	}
	resp2.Body.Close()

	// CLI-19: RemoveCopilotCLI strips our provider even when copilot-cli.json is absent.
	cpHome := t.TempDir()
	cpMgr := NewConfigManager(cpHome)
	if _, err := cpMgr.addCopilotCLI(8787, "sec-cp", []copilotModel{{ID: "gemini-4", Name: "Gemini 4"}}, "", false); err != nil {
		t.Fatalf("addCopilotCLI: %v", err)
	}
	if err := os.Remove(cpMgr.CopilotCLIStatePath()); err != nil {
		t.Fatalf("remove copilot-cli.json: %v", err)
	}
	if _, err := cpMgr.RemoveCopilotCLI(); err != nil {
		t.Fatalf("RemoveCopilotCLI without state file: %v", err)
	}
	after, err := os.ReadFile(cpMgr.copilotProvidersPath())
	if err == nil && strings.Contains(string(after), copilotProviderName) {
		t.Fatalf("expected fallback strip to remove our provider %q, got: %s", copilotProviderName, after)
	}

	// CLI-24: sanitizeSafeHTTPURL rejects non-loopback http:// and unpinned hosts.
	if got := sanitizeSafeHTTPURL("http://evil.example.com/topup"); got != "" {
		t.Fatalf("sanitizeSafeHTTPURL allowed non-loopback http://: %q", got)
	}
	if got := sanitizeSafeHTTPURL("http://127.0.0.1:3000/topup/"); got != "http://127.0.0.1:3000/topup" {
		t.Fatalf("sanitizeSafeHTTPURL rejected loopback http://: %q", got)
	}

	// CLI-24: empty ANTHROPIC_BASE_URL is not treated as skipped_conflict.
	ccHome := t.TempDir()
	ccMgr := NewConfigManager(ccHome)
	_ = os.MkdirAll(filepath.Dir(ccMgr.claudeCodeSettingsPath()), 0o700)
	_ = os.WriteFile(ccMgr.claudeCodeSettingsPath(), []byte(`{"env":{"ANTHROPIC_BASE_URL":"   "}}`), 0o600)
	if ccRes, err := ccMgr.SyncClaudeCodeConfig(8787, "sec-cc", &BrokerClaudeCodeSettings{Enabled: true}); err != nil || ccRes.Status == ClaudeCodeStatusSkippedConflict {
		t.Fatalf("empty ANTHROPIC_BASE_URL must not be skipped_conflict: res=%+v err=%v", ccRes, err)
	}

	// CLI-24: body-less GET retries once on upstream 401.
	var upCalls, tokCalls atomic.Int32
	up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/token" {
			n := tokCalls.Add(1)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"accessToken":  BrokerTokenPrefix + "tok-" + string(rune('0'+n)),
				"expiresInSec": 900,
				"refreshToken": "rt-" + string(rune('0'+n)),
			})
			return
		}
		if upCalls.Add(1) == 1 {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		_, _ = w.Write([]byte(`{"data":[]}`))
	}))
	defer up.Close()
	priv, _ := GenerateP256KeyPair()
	pkcs8, _ := EncodePrivateKeyPKCS8Base64(priv)
	retryCreds := &StoredCredentials{
		DeviceID:              "dev-retry",
		BrokerURL:             up.URL,
		GatewayURL:            up.URL,
		RefreshToken:          "rt-0",
		LocalSecret:           "sec-retry",
		DevicePrivateKeyPKCS8: pkcs8,
	}
	tm, _ := NewTokenManager(NewMemorySecretStore(retryCreds), retryCreds, up.Client())
	ps := httptest.NewServer(NewLoopbackProxy(tm, up.Client()))
	defer ps.Close()
	req, _ := http.NewRequest(http.MethodGet, ps.URL+"/v1/models", nil)
	req.Header.Set(LocalSecretHeaderName, "sec-retry")
	r, err := ps.Client().Do(req)
	if err != nil {
		t.Fatal(err)
	}
	r.Body.Close()
	if r.StatusCode != http.StatusOK || upCalls.Load() != 2 {
		t.Fatalf("expected GET /v1/models 401 retry to succeed (status=%d upCalls=%d)", r.StatusCode, upCalls.Load())
	}
}
