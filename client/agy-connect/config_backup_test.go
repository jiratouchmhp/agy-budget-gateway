package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

func TestConfigBackupApplyAndExactRevert(t *testing.T) {
	home := t.TempDir()
	zshrc := filepath.Join(home, ".zshrc")
	origProfile := "export PATH=\"$HOME/bin:$PATH\"\nalias ll='ls -la'\n"
	if err := os.WriteFile(zshrc, []byte(origProfile), 0o644); err != nil {
		t.Fatalf("write .zshrc: %v", err)
	}

	mgr := &ConfigManager{
		HomeDir:       home,
		ShellProfiles: []string{zshrc},
		GOOS:          "darwin",
	}

	// Seed pre-existing user config.json with custom settings.
	origConfig := `{
  "theme": "light-minimal",
  "mcpServers": {
    "filesystem": {
      "command": "npx"
    }
  }
}
`
	if err := writeFileAtomic(mgr.GeminiConfigPath(), []byte(origConfig), 0o600, 0o700); err != nil {
		t.Fatalf("seed config.json: %v", err)
	}

	// 1. First ApplyConfig should create backup, merge gateway+models, write gateway.env, and add marker.
	if err := mgr.ApplyConfig(ApplyConfigOptions{
		Port:        8787,
		LocalSecret: "secret-abc-123",
		NoOtel:      false,
	}); err != nil {
		t.Fatalf("ApplyConfig failed: %v", err)
	}

	// Backup exists with exact original bytes.
	backupBytes, err := os.ReadFile(mgr.BackupConfigPath())
	if err != nil {
		t.Fatalf("read backup config: %v", err)
	}
	if string(backupBytes) != origConfig {
		t.Fatalf("backup mismatch:\ngot:\n%s\nwant:\n%s", string(backupBytes), origConfig)
	}

	// Check merged config.json preserves original settings and writes expected gateway/models.
	cfgBytes, err := os.ReadFile(mgr.GeminiConfigPath())
	if err != nil {
		t.Fatalf("read merged config.json: %v", err)
	}
	if runtime.GOOS != "windows" {
		info, _ := os.Stat(mgr.GeminiConfigPath())
		if info.Mode().Perm() != 0o600 {
			t.Fatalf("expected config.json perm 0600, got %o", info.Mode().Perm())
		}
	}
	var merged map[string]any
	if err := json.Unmarshal(cfgBytes, &merged); err != nil {
		t.Fatalf("parse merged config.json: %v", err)
	}
	if merged["theme"] != "light-minimal" {
		t.Fatalf("lost user theme setting: %v", merged["theme"])
	}
	if merged["mcpServers"] == nil {
		t.Fatal("lost user mcpServers setting")
	}
	gw, ok := merged["gateway"].(map[string]any)
	if !ok {
		t.Fatalf("missing gateway section: %+v", merged)
	}
	if gw["enabled"] != true || gw["url"] != "http://127.0.0.1:8787" ||
		gw["apiKey"] != "local-broker-managed" || gw["wireProtocol"] != "genai" || gw["routeWebFetch"] != false {
		t.Fatalf("unexpected gateway config: %+v", gw)
	}
	customHdrs, _ := gw["customHeaders"].(map[string]any)
	if customHdrs["X-AGY-Local-Secret"] != "secret-abc-123" {
		t.Fatalf("unexpected customHeaders: %+v", customHdrs)
	}
	if merged["models"] == nil {
		t.Fatal("missing models section")
	}

	// Check gateway.env contents and permissions (ZERO real upstream tokens).
	envBytes, err := os.ReadFile(mgr.GatewayEnvPath())
	if err != nil {
		t.Fatalf("read gateway.env: %v", err)
	}
	envStr := string(envBytes)
	for _, want := range []string{
		`AGY_LLM_GATEWAY_URL='http://127.0.0.1:8787'`,
		`AGY_LLM_GATEWAY_API_KEY='local-broker-managed'`,
		`AGY_LLM_GATEWAY_WIRE_PROTOCOL='genai'`,
		`AGY_LLM_GATEWAY_HEADERS='X-AGY-Local-Secret:secret-abc-123'`,
		`ANTIGRAVITY_OTEL_EXPORTER_OTLP_ENDPOINT='http://127.0.0.1:8787/agy-otel'`,
		`ANTIGRAVITY_OTEL_EXPORTER_OTLP_PROTOCOL='http/protobuf'`,
		`ANTIGRAVITY_OTEL_EXPORTER_OTLP_HEADERS='X-AGY-Local-Secret=secret-abc-123'`,
	} {
		if !strings.Contains(envStr, want) {
			t.Fatalf("gateway.env missing %q:\n%s", want, envStr)
		}
	}
	if strings.Contains(envStr, "agy_bt_") || strings.Contains(envStr, "sk-") {
		t.Fatalf("gateway.env must never contain real upstream tokens:\n%s", envStr)
	}

	// 2. Second ApplyConfig (re-login) MUST NOT overwrite original backup or duplicate shell profile marker.
	if err := mgr.ApplyConfig(ApplyConfigOptions{
		Port:        8788,
		LocalSecret: "secret-second-run",
	}); err != nil {
		t.Fatalf("second ApplyConfig failed: %v", err)
	}
	backupBytes2, _ := os.ReadFile(mgr.BackupConfigPath())
	if string(backupBytes2) != origConfig {
		t.Fatal("second ApplyConfig overwrote original pre-install backup!")
	}
	rcAfterSecond, _ := os.ReadFile(zshrc)
	if strings.Count(string(rcAfterSecond), profileMarkerStart) != 1 {
		t.Fatalf("expected exactly 1 shell profile marker block, got:\n%s", string(rcAfterSecond))
	}

	// 3. Clean Revert restores exact original config.json, removes gateway.env, and cleans .zshrc.
	res, err := mgr.Revert()
	if err != nil {
		t.Fatalf("Revert failed: %v", err)
	}
	if !res.RemovedGatewayEnv {
		t.Fatal("expected gateway.env to be removed")
	}
	if len(res.CleanedProfiles) != 1 || res.CleanedProfiles[0] != zshrc {
		t.Fatalf("expected .zshrc to be cleaned, got %+v", res.CleanedProfiles)
	}

	restoredCfg, err := os.ReadFile(mgr.GeminiConfigPath())
	if err != nil {
		t.Fatalf("read restored config.json: %v", err)
	}
	if string(restoredCfg) != origConfig {
		t.Fatalf("restored config mismatch:\ngot:\n%s\nwant:\n%s", string(restoredCfg), origConfig)
	}
	if _, err := os.Stat(mgr.GatewayEnvPath()); !os.IsNotExist(err) {
		t.Fatal("gateway.env should have been deleted")
	}
	rcAfterRevert, _ := os.ReadFile(zshrc)
	if string(rcAfterRevert) != origProfile {
		t.Fatalf("reverted .zshrc mismatch:\ngot:\n%q\nwant:\n%q", string(rcAfterRevert), origProfile)
	}
}

func TestConfigRevertDeletesConfigWhenExistedBeforeFalse(t *testing.T) {
	home := t.TempDir()
	mgr := &ConfigManager{
		HomeDir:       home,
		ShellProfiles: []string{filepath.Join(home, ".bashrc")},
		GOOS:          "linux",
	}

	if err := mgr.ApplyConfig(ApplyConfigOptions{
		Port:        8787,
		LocalSecret: "secret-fresh",
		NoOtel:      true,
	}); err != nil {
		t.Fatalf("ApplyConfig: %v", err)
	}

	// Verify --no-otel omits OTLP env vars.
	envBytes, _ := os.ReadFile(mgr.GatewayEnvPath())
	if strings.Contains(string(envBytes), "ANTIGRAVITY_OTEL_EXPORTER_OTLP_ENDPOINT") {
		t.Fatalf("expected OTLP env vars to be omitted when NoOtel=true:\n%s", string(envBytes))
	}

	status := mgr.GetBackupStatus()
	if !status.HasMetadata || status.ExistedBefore || status.OriginalFileExists {
		t.Fatalf("unexpected backup status for fresh install: %+v", status)
	}

	if _, err := mgr.Revert(); err != nil {
		t.Fatalf("Revert: %v", err)
	}

	if _, err := os.Stat(mgr.GeminiConfigPath()); !os.IsNotExist(err) {
		t.Fatal("expected config.json to be removed because existedBefore=false")
	}
}

func TestConfigRevertPreservesUserEditsMadeAfterLogin(t *testing.T) {
	home := t.TempDir()
	mgr := &ConfigManager{
		HomeDir:       home,
		ShellProfiles: []string{filepath.Join(home, ".zshrc")},
		GOOS:          "darwin",
	}

	origConfig := "{\n  \"theme\": \"light\"\n}\n"
	if err := writeFileAtomic(mgr.GeminiConfigPath(), []byte(origConfig), 0o600, 0o700); err != nil {
		t.Fatalf("seed config.json: %v", err)
	}

	if err := mgr.ApplyConfig(ApplyConfigOptions{
		Port:        8787,
		LocalSecret: "secret-edit-test",
	}); err != nil {
		t.Fatalf("ApplyConfig: %v", err)
	}

	// Simulate the user adding a new setting in ~/.gemini/config/config.json AFTER login.
	raw, _ := os.ReadFile(mgr.GeminiConfigPath())
	var obj map[string]any
	_ = json.Unmarshal(raw, &obj)
	obj["editor"] = "neovim"
	obj["theme"] = "dark"
	editedBytes, _ := json.MarshalIndent(obj, "", "  ")
	editedBytes = append(editedBytes, '\n')
	if err := writeFileAtomic(mgr.GeminiConfigPath(), editedBytes, 0o600, 0o700); err != nil {
		t.Fatalf("write user edit: %v", err)
	}

	res, err := mgr.Revert()
	if err != nil {
		t.Fatalf("Revert: %v", err)
	}
	if !strings.Contains(res.ConfigAction, "preserving user edits") {
		t.Fatalf("expected preserving user edits action, got %q", res.ConfigAction)
	}

	afterBytes, err := os.ReadFile(mgr.GeminiConfigPath())
	if err != nil {
		t.Fatalf("read config.json after revert: %v", err)
	}
	var after map[string]any
	if err := json.Unmarshal(afterBytes, &after); err != nil {
		t.Fatalf("parse config.json after revert: %v", err)
	}
	if _, hasGw := after["gateway"]; hasGw {
		t.Fatal("gateway key should have been removed")
	}
	if _, hasModels := after["models"]; hasModels {
		t.Fatal("models key should have been removed")
	}
	if after["editor"] != "neovim" || after["theme"] != "dark" {
		t.Fatalf("user post-login edits were not preserved: %+v", after)
	}
}

func TestConfigRevertWithoutBackupStripsOnlyGatewayAndModels(t *testing.T) {
	home := t.TempDir()
	mgr := &ConfigManager{
		HomeDir:       home,
		ShellProfiles: []string{filepath.Join(home, ".bashrc")},
		GOOS:          "linux",
	}

	manualCfg := `{
  "keepMe": true,
  "gateway": { "enabled": true, "url": "http://127.0.0.1:8787" },
  "models": { "defaultModelId": "gemini-4-hydrogen" }
}
`
	if err := writeFileAtomic(mgr.GeminiConfigPath(), []byte(manualCfg), 0o600, 0o700); err != nil {
		t.Fatalf("seed manual config.json: %v", err)
	}

	if _, err := mgr.Revert(); err != nil {
		t.Fatalf("Revert without backup: %v", err)
	}

	afterBytes, err := os.ReadFile(mgr.GeminiConfigPath())
	if err != nil {
		t.Fatalf("read config.json: %v", err)
	}
	var after map[string]any
	if err := json.Unmarshal(afterBytes, &after); err != nil {
		t.Fatalf("parse config.json: %v", err)
	}
	if after["keepMe"] != true {
		t.Fatalf("expected keepMe=true preserved, got %+v", after)
	}
	if _, hasGw := after["gateway"]; hasGw {
		t.Fatal("expected gateway removed")
	}
	if _, hasModels := after["models"]; hasModels {
		t.Fatal("expected models removed")
	}
}

func TestRenderOSServiceManifests(t *testing.T) {
	plist := RenderLaunchAgentPlist("/usr/local/bin/agy-connect", 8787, "/Users/alice")
	if !strings.Contains(plist, "<string>com.antigravity.connect</string>") ||
		!strings.Contains(plist, "<string>/usr/local/bin/agy-connect</string>") ||
		!strings.Contains(plist, "<string>8787</string>") {
		t.Fatalf("unexpected LaunchAgent plist:\n%s", plist)
	}

	unit := RenderSystemdUnit("/home/alice/.local/bin/agy-connect", 8787)
	if !strings.Contains(unit, `ExecStart="/home/alice/.local/bin/agy-connect" serve --port 8787`) ||
		!strings.Contains(unit, "Restart=on-failure") {
		t.Fatalf("unexpected systemd unit:\n%s", unit)
	}

	winXML := RenderWindowsTaskXML(`C:\Users\alice\bin\agy-connect.exe`, 8787)
	if !strings.Contains(winXML, `<Command>C:\Users\alice\bin\agy-connect.exe</Command>`) ||
		!strings.Contains(winXML, `<Arguments>serve --port 8787</Arguments>`) ||
		!strings.Contains(winXML, `<ExecutionTimeLimit>PT0S</ExecutionTimeLimit>`) {
		t.Fatalf("unexpected Windows Task XML:\n%s", winXML)
	}
}

func TestConfigExportStandardOtelLinuxEnvDFishAndBashProfile(t *testing.T) {
	home := t.TempDir()
	// Pre-create .bash_profile and ~/.config/fish so Linux/shell detection hooks them.
	bashProfile := filepath.Join(home, ".bash_profile")
	if err := os.WriteFile(bashProfile, []byte("# existing bash_profile\n"), 0o644); err != nil {
		t.Fatalf("seed .bash_profile: %v", err)
	}
	if err := os.MkdirAll(filepath.Join(home, ".config", "fish"), 0o755); err != nil {
		t.Fatalf("mkdir .config/fish: %v", err)
	}

	mgr := &ConfigManager{
		HomeDir:  home,
		GOOS:     "linux",
		ShellEnv: "/bin/bash",
	}

	if err := mgr.ApplyConfig(ApplyConfigOptions{
		Port:               8787,
		LocalSecret:        "sec-std-otel-123",
		NoOtel:             false,
		ExportStandardOtel: true,
	}); err != nil {
		t.Fatalf("ApplyConfig: %v", err)
	}

	// 1. gateway.env has BOTH ANTIGRAVITY_OTEL_EXPORTER_OTLP_* and OTEL_EXPORTER_OTLP_*.
	envBytes, err := os.ReadFile(mgr.GatewayEnvPath())
	if err != nil {
		t.Fatalf("read gateway.env: %v", err)
	}
	envStr := string(envBytes)
	for _, want := range []string{
		`ANTIGRAVITY_OTEL_EXPORTER_OTLP_ENDPOINT='http://127.0.0.1:8787/agy-otel'`,
		`OTEL_EXPORTER_OTLP_ENDPOINT='http://127.0.0.1:8787/agy-otel'`,
		`OTEL_EXPORTER_OTLP_PROTOCOL='http/protobuf'`,
		`OTEL_EXPORTER_OTLP_HEADERS='X-AGY-Local-Secret=sec-std-otel-123'`,
	} {
		if !strings.Contains(envStr, want) {
			t.Fatalf("gateway.env missing %q:\n%s", want, envStr)
		}
	}

	// 2. Linux ~/.config/environment.d/60-antigravity-gateway.conf written with 0600 perms.
	envDPath := mgr.LinuxEnvironmentDPath()
	envDBytes, err := os.ReadFile(envDPath)
	if err != nil {
		t.Fatalf("read environment.d file: %v", err)
	}
	if runtime.GOOS != "windows" {
		info, _ := os.Stat(envDPath)
		if info.Mode().Perm() != 0o600 {
			t.Fatalf("expected environment.d perm 0600, got %o", info.Mode().Perm())
		}
	}
	for _, want := range []string{
		"ANTIGRAVITY_OTEL_EXPORTER_OTLP_ENDPOINT=http://127.0.0.1:8787/agy-otel",
		"ANTIGRAVITY_OTEL_EXPORTER_OTLP_PROTOCOL=http/protobuf",
		"ANTIGRAVITY_OTEL_EXPORTER_OTLP_HEADERS=X-AGY-Local-Secret=sec-std-otel-123",
		"OTEL_EXPORTER_OTLP_ENDPOINT=http://127.0.0.1:8787/agy-otel",
	} {
		if !strings.Contains(string(envDBytes), want) {
			t.Fatalf("60-antigravity-gateway.conf missing %q:\n%s", want, string(envDBytes))
		}
	}

	// 3. ~/.bash_profile hooked alongside ~/.bashrc.
	bpRaw, _ := os.ReadFile(bashProfile)
	if !strings.Contains(string(bpRaw), profileMarkerStart) {
		t.Fatalf("expected .bash_profile to be hooked:\n%s", string(bpRaw))
	}
	bashrcRaw, _ := os.ReadFile(filepath.Join(home, ".bashrc"))
	if !strings.Contains(string(bashrcRaw), profileMarkerStart) {
		t.Fatalf("expected .bashrc to be hooked:\n%s", string(bashrcRaw))
	}

	// 4. ~/.config/fish/conf.d/antigravity-gateway.fish written with 0600 perms and Fish syntax.
	fishPath := mgr.FishConfigPath()
	fishRaw, err := os.ReadFile(fishPath)
	if err != nil {
		t.Fatalf("read fish config: %v", err)
	}
	if runtime.GOOS != "windows" {
		info, _ := os.Stat(fishPath)
		if info.Mode().Perm() != 0o600 {
			t.Fatalf("expected fish config perm 0600, got %o", info.Mode().Perm())
		}
	}
	for _, want := range []string{
		"set -gx ANTIGRAVITY_OTEL_EXPORTER_OTLP_ENDPOINT 'http://127.0.0.1:8787/agy-otel'",
		"set -gx OTEL_EXPORTER_OTLP_ENDPOINT 'http://127.0.0.1:8787/agy-otel'",
	} {
		if !strings.Contains(string(fishRaw), want) {
			t.Fatalf("antigravity-gateway.fish missing %q:\n%s", want, string(fishRaw))
		}
	}

	// 5. RevertConfig removes 60-antigravity-gateway.conf, fish conf.d, and .bash_profile marker.
	res, err := mgr.RevertConfig()
	if err != nil {
		t.Fatalf("RevertConfig: %v", err)
	}
	if !res.RemovedLinuxEnvD || !res.RemovedFishConfig || !res.RemovedGatewayEnv {
		t.Fatalf("expected RemovedLinuxEnvD/RemovedFishConfig/RemovedGatewayEnv all true, got %+v", res)
	}
	if _, err := os.Stat(envDPath); !os.IsNotExist(err) {
		t.Fatal("60-antigravity-gateway.conf should have been removed on Revert")
	}
	if _, err := os.Stat(fishPath); !os.IsNotExist(err) {
		t.Fatal("antigravity-gateway.fish should have been removed on Revert")
	}
	bpAfter, _ := os.ReadFile(bashProfile)
	if strings.Contains(string(bpAfter), profileMarkerStart) {
		t.Fatalf("expected .bash_profile marker removed, got:\n%s", string(bpAfter))
	}
}

func TestConfigMacOSLaunchctlSetenvAndUnsetenv(t *testing.T) {
	home := t.TempDir()
	var calls [][]string
	mgr := &ConfigManager{
		HomeDir:       home,
		ShellProfiles: []string{filepath.Join(home, ".zshrc")},
		GOOS:          "darwin",
		LaunchctlFn: func(args ...string) error {
			calls = append(calls, append([]string(nil), args...))
			return nil
		},
	}

	if err := mgr.ApplyConfig(ApplyConfigOptions{
		Port:               8787,
		LocalSecret:        "mac-secret-99",
		NoOtel:             false,
		ExportStandardOtel: true,
	}); err != nil {
		t.Fatalf("ApplyConfig darwin: %v", err)
	}

	hasCall := func(want ...string) bool {
		wantJoined := strings.Join(want, " ")
		for _, c := range calls {
			if strings.Join(c, " ") == wantJoined {
				return true
			}
		}
		return false
	}

	if !hasCall("setenv", "ANTIGRAVITY_OTEL_EXPORTER_OTLP_ENDPOINT", "http://127.0.0.1:8787/agy-otel") ||
		!hasCall("setenv", "ANTIGRAVITY_OTEL_EXPORTER_OTLP_PROTOCOL", "http/protobuf") ||
		!hasCall("setenv", "ANTIGRAVITY_OTEL_EXPORTER_OTLP_HEADERS", "X-AGY-Local-Secret=mac-secret-99") ||
		!hasCall("setenv", "OTEL_EXPORTER_OTLP_ENDPOINT", "http://127.0.0.1:8787/agy-otel") {
		t.Fatalf("expected launchctl setenv calls for OTLP vars, got: %v", calls)
	}

	calls = nil
	if _, err := mgr.Revert(); err != nil {
		t.Fatalf("Revert darwin: %v", err)
	}
	if !hasCall("unsetenv", "ANTIGRAVITY_OTEL_EXPORTER_OTLP_ENDPOINT") ||
		!hasCall("unsetenv", "ANTIGRAVITY_OTEL_EXPORTER_OTLP_PROTOCOL") ||
		!hasCall("unsetenv", "ANTIGRAVITY_OTEL_EXPORTER_OTLP_HEADERS") ||
		!hasCall("unsetenv", "OTEL_EXPORTER_OTLP_ENDPOINT") {
		t.Fatalf("expected launchctl unsetenv calls on Revert, got: %v", calls)
	}
}
