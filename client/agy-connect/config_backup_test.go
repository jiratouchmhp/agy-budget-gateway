package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"reflect"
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
		`ANTIGRAVITY_OTEL_EXPORTER_OTLP_HEADERS='X-AGY-Local-Secret=` + deriveOtlpKey("secret-abc-123") + `'`,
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

func TestConfigRevertKeepsPluginInstalledBeforeLastApply(t *testing.T) {
	original := "{ \"theme\":\"light\",\n \"plugins\": {} }"
	connect := func(mgr *ConfigManager, port int) {
		t.Helper()
		if err := mgr.ApplyConfig(ApplyConfigOptions{Port: port, LocalSecret: "sec"}); err != nil {
			t.Fatalf("ApplyConfig: %v", err)
		}
	}
	for name, installPlugin := range map[string]bool{"nothing changed": false, "plugin installed": true} {
		t.Run(name, func(t *testing.T) {
			mgr := &ConfigManager{HomeDir: t.TempDir(), GOOS: "linux"}
			if err := writeFileAtomic(mgr.GeminiConfigPath(), []byte(original), 0o600, 0o700); err != nil {
				t.Fatal(err)
			}
			connect(mgr, 8787)
			if installPlugin {
				current, err := os.ReadFile(mgr.GeminiConfigPath())
				if err != nil {
					t.Fatal(err)
				}
				var cfg map[string]any
				if err := json.Unmarshal(current, &cfg); err != nil {
					t.Fatal(err)
				}
				cfg["plugins"] = map[string]any{"reviewer": true}
				edited, _ := json.Marshal(cfg)
				if err := os.WriteFile(mgr.GeminiConfigPath(), edited, 0o600); err != nil {
					t.Fatal(err)
				}
			}
			connect(mgr, 8788)
			if _, err := mgr.Revert(); err != nil {
				t.Fatalf("Revert: %v", err)
			}

			got, err := os.ReadFile(mgr.GeminiConfigPath())
			if err != nil {
				t.Fatal(err)
			}
			if !installPlugin {
				if string(got) != original {
					t.Fatalf("config.json = %s, want the original", got)
				}
				return
			}
			var cfg map[string]any
			if err := json.Unmarshal(got, &cfg); err != nil {
				t.Fatal(err)
			}
			want := map[string]any{"theme": "light", "plugins": map[string]any{"reviewer": true}}
			if !reflect.DeepEqual(cfg, want) {
				t.Fatalf("config.json = %s, want %v", got, want)
			}
		})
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
  "gateway": { "enabled": true, "url": "http://127.0.0.1:8787", "apiKey": "local-broker-managed" },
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
		`OTEL_EXPORTER_OTLP_HEADERS='X-AGY-Local-Secret=` + deriveOtlpKey("sec-std-otel-123") + `'`,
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
		"ANTIGRAVITY_OTEL_EXPORTER_OTLP_HEADERS=X-AGY-Local-Secret=" + deriveOtlpKey("sec-std-otel-123"),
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
		!hasCall("setenv", "ANTIGRAVITY_OTEL_EXPORTER_OTLP_HEADERS", "X-AGY-Local-Secret="+deriveOtlpKey("mac-secret-99")) ||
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

func TestAdaptiveEffortHelpersParity(t *testing.T) {
	// 1. NormalizeEffortLevels distinguishes nil (Auto) vs [] (Off) and canonicalizes order.
	if got := NormalizeEffortLevels(nil); got != nil {
		t.Fatalf("expected nil for Auto, got %#v", got)
	}
	if got := NormalizeEffortLevels([]string{}); got == nil || len(got) != 0 {
		t.Fatalf("expected non-nil empty slice for Off, got %#v", got)
	}
	if got := NormalizeEffortLevels([]string{"MAX", " low ", "xhigh", "low", "bogus", "High", "medium"}); !reflect.DeepEqual(got, []string{"low", "medium", "high", "xhigh", "max"}) {
		t.Fatalf("unexpected canonical normalization: %v", got)
	}

	// 2. CleanBaseModelDisplayName strips descriptive and effort parentheticals.
	cleanCases := []struct {
		display string
		id      string
		want    string
	}{
		{"Gemini 4 Hydrogen (Workhorse)", "gemini-4-hydrogen", "Gemini 4 Hydrogen"},
		{"Gemini 4 Neon (Balanced Pro)", "gemini-4-neon", "Gemini 4 Neon"},
		{"Gemini 4 Carbon (Frontier Reasoning)", "gemini-4-carbon", "Gemini 4 Carbon"},
		{"Gemini 3.1 Pro (Preview)", "gemini-3.1-pro", "Gemini 3.1 Pro"},
		{"Gemini 4 Neon (Balanced Pro) (High)", "gemini-4-neon", "Gemini 4 Neon"},
		{"Claude Opus 5.5 (Max)", "claude-opus-5-5", "Claude Opus 5.5"},
		{"Custom Model (EU-West)", "custom-eu", "Custom Model (EU-West)"},
		{"   ", "gemini-4-neon", "gemini-4-neon"},
	}
	for _, tc := range cleanCases {
		if got := CleanBaseModelDisplayName(tc.display, tc.id); got != tc.want {
			t.Errorf("CleanBaseModelDisplayName(%q, %q) = %q, want %q", tc.display, tc.id, got, tc.want)
		}
	}

	// 3. ResolveModelEffortLevels mirrors packages/shared/src/modelEffort.ts rules.
	resolveCases := []struct {
		name  string
		model AllowedModelEntry
		want  []string
	}{
		{
			name:  "explicit off override",
			model: AllowedModelEntry{ModelID: "gemini-4-neon", Provider: "google", Tier: "pro", SupportsThinking: true, EffortLevels: []string{}},
			want:  []string{},
		},
		{
			name:  "explicit custom override beats flash_lite",
			model: AllowedModelEntry{ModelID: "claude-haiku-5-5", Provider: "anthropic", Tier: "flash_lite", SupportsThinking: false, EffortLevels: []string{"high", "low", "high"}},
			want:  []string{"low", "high"},
		},
		{
			name:  "never double-expand effort-suffixed ID",
			model: AllowedModelEntry{ModelID: "gemini-4-neon-xhigh", Provider: "google", Tier: "pro", SupportsThinking: true},
			want:  nil,
		},
		{
			name:  "non-thinking excluded",
			model: AllowedModelEntry{ModelID: "gemini-4-neon", Provider: "google", Tier: "pro", SupportsThinking: false},
			want:  nil,
		},
		{
			name:  "flash_lite excluded",
			model: AllowedModelEntry{ModelID: "custom-fast", Provider: "google", Tier: "flash_lite", SupportsThinking: true},
			want:  nil,
		},
		{
			name:  "utility haiku/flash-lite/mini/embed excluded",
			model: AllowedModelEntry{ModelID: "claude-haiku-5-5", Provider: "anthropic", Tier: "flash", SupportsThinking: true},
			want:  nil,
		},
		{
			name:  "anthropic reasoning -> low/medium/high/max",
			model: AllowedModelEntry{ModelID: "claude-opus-6", Provider: "anthropic", Tier: "frontier", SupportsThinking: true},
			want:  []string{"low", "medium", "high", "max"},
		},
		{
			name:  "google frontier non-helium/neon/hydrogen -> low/medium/high",
			model: AllowedModelEntry{ModelID: "gemini-4-carbon", Provider: "google", Tier: "frontier", SupportsThinking: true},
			want:  []string{"low", "medium", "high"},
		},
		{
			name:  "google flash/pro/helium/neon/hydrogen -> low/medium/high/xhigh",
			model: AllowedModelEntry{ModelID: "gemini-5-nova", Provider: "google", Tier: "pro", SupportsThinking: true},
			want:  []string{"low", "medium", "high", "xhigh"},
		},
		{
			name:  "openai/xai -> low/medium/high/xhigh",
			model: AllowedModelEntry{ModelID: "gpt-6.2-sol", Provider: "openai", Tier: "pro", SupportsThinking: true},
			want:  []string{"low", "medium", "high", "xhigh"},
		},
		{
			name:  "generic reasoning deepseek-r1 -> low/medium/high",
			model: AllowedModelEntry{ModelID: "deepseek-r1", Provider: "deepseek", Tier: "frontier", SupportsThinking: true},
			want:  []string{"low", "medium", "high"},
		},
	}
	for _, tc := range resolveCases {
		got := ResolveModelEffortLevels(tc.model)
		if len(tc.want) == 0 {
			if len(got) != 0 {
				t.Errorf("%s: got %v, want empty", tc.name, got)
			}
		} else if !reflect.DeepEqual(got, tc.want) {
			t.Errorf("%s: got %v, want %v", tc.name, got, tc.want)
		}
	}

	// 4. PickDefaultEffortVariant matches flash->medium, pro/frontier->high, fallback->first.
	if got := PickDefaultEffortVariant("gemini-4-hydrogen", []string{"low", "medium", "high", "xhigh"}, "flash"); got != "gemini-4-hydrogen-medium" {
		t.Fatalf("expected gemini-4-hydrogen-medium, got %q", got)
	}
	if got := PickDefaultEffortVariant("gemini-4-neon", []string{"low", "medium", "high", "xhigh"}, "pro"); got != "gemini-4-neon-high" {
		t.Fatalf("expected gemini-4-neon-high, got %q", got)
	}
	if got := PickDefaultEffortVariant("claude-sonnet-5-5", []string{"low", "max"}, "pro"); got != "claude-sonnet-5-5-low" {
		t.Fatalf("expected fallback to first level claude-sonnet-5-5-low, got %q", got)
	}
	if got := PickDefaultEffortVariant("claude-haiku-5-5", nil, "flash_lite"); got != "claude-haiku-5-5" {
		t.Fatalf("expected bare ID for non-effort model, got %q", got)
	}
}

func TestExpandModelsAndBuildAntigravityConfigNoBareDuplicates(t *testing.T) {
	trueVal := true
	models := []AllowedModelEntry{
		{
			ModelID:          "gemini-4-hydrogen",
			DisplayName:      "Gemini 4 Hydrogen (Workhorse)",
			Provider:         "google",
			Tier:             "flash",
			SupportsThinking: true,
		},
		{
			ModelID:          "gemini-4-neon",
			DisplayName:      "Gemini 4 Neon (Balanced Pro)",
			Provider:         "google",
			Tier:             "pro",
			SupportsThinking: true,
		},
		{
			ModelID:          "gemini-4-carbon",
			DisplayName:      "Gemini 4 Carbon (Frontier Reasoning)",
			Provider:         "google",
			Tier:             "frontier",
			SupportsThinking: true,
		},
		{
			ModelID:                    "claude-opus-5-5",
			DisplayName:                "Claude Opus 5.5",
			Provider:                   "anthropic",
			Tier:                       "frontier",
			SupportsThinking:           true,
			SupportsThoughtCirculation: &trueVal,
		},
		{
			ModelID:          "claude-haiku-5-5",
			DisplayName:      "Claude Haiku 5.5",
			Provider:         "anthropic",
			Tier:             "flash_lite",
			SupportsThinking: false,
		},
		{
			ModelID:          "gemini-4-argon",
			DisplayName:      "Gemini 4 Argon (Frontier Reasoning)",
			Provider:         "google",
			Tier:             "frontier",
			SupportsThinking: true,
			EffortLevels:     []string{}, // explicit Off
		},
	}

	expanded := ExpandModelsWithEffortVariants(models)
	gotIDs := make([]string, 0, len(expanded))
	nameByID := make(map[string]string, len(expanded))
	for _, v := range expanded {
		gotIDs = append(gotIDs, v.ModelID)
		nameByID[v.ModelID] = v.DisplayName
	}

	wantIDs := []string{
		"gemini-4-hydrogen-low",
		"gemini-4-hydrogen-medium",
		"gemini-4-hydrogen-high",
		"gemini-4-hydrogen-xhigh",
		"gemini-4-neon-low",
		"gemini-4-neon-medium",
		"gemini-4-neon-high",
		"gemini-4-neon-xhigh",
		"gemini-4-carbon-low",
		"gemini-4-carbon-medium",
		"gemini-4-carbon-high",
		"claude-opus-5-5-low",
		"claude-opus-5-5-medium",
		"claude-opus-5-5-high",
		"claude-opus-5-5-max",
		"claude-haiku-5-5",
		"gemini-4-argon",
	}
	if !reflect.DeepEqual(gotIDs, wantIDs) {
		t.Fatalf("expanded IDs mismatch:\ngot:  %v\nwant: %v", gotIDs, wantIDs)
	}

	// Clean display names with zero descriptive parenthetical leaks
	if nameByID["gemini-4-hydrogen-medium"] != "Gemini 4 Hydrogen (Medium)" {
		t.Fatalf("unexpected hydrogen displayName: %q", nameByID["gemini-4-hydrogen-medium"])
	}
	if nameByID["gemini-4-neon-xhigh"] != "Gemini 4 Neon (XHigh)" {
		t.Fatalf("unexpected neon displayName: %q", nameByID["gemini-4-neon-xhigh"])
	}
	if nameByID["claude-opus-5-5-max"] != "Claude Opus 5.5 (Max)" {
		t.Fatalf("unexpected opus displayName: %q", nameByID["claude-opus-5-5-max"])
	}
	if nameByID["gemini-4-argon"] != "Gemini 4 Argon" {
		t.Fatalf("unexpected flat argon displayName: %q", nameByID["gemini-4-argon"])
	}

	// Verify buildAntigravityModelsConfig produces valid expanded defaultModelId and tiers.
	cfg := buildAntigravityModelsConfig(models)
	rawList, ok := cfg["list"].([]map[string]any)
	if !ok || len(rawList) != len(wantIDs) {
		t.Fatalf("expected %d list entries, got %d", len(wantIDs), len(rawList))
	}
	idSet := make(map[string]bool, len(rawList))
	for _, item := range rawList {
		id := item["modelId"].(string)
		idSet[id] = true
		if id == "gemini-4-hydrogen" || id == "gemini-4-neon" || id == "gemini-4-carbon" || id == "claude-opus-5-5" {
			t.Fatalf("unexpected bare duplicate modelId %q in models.list", id)
		}
	}

	defID, _ := cfg["defaultModelId"].(string)
	if defID != "gemini-4-hydrogen-medium" || !idSet[defID] {
		t.Fatalf("expected defaultModelId gemini-4-hydrogen-medium in list, got %q", defID)
	}
	tiers, _ := cfg["tiers"].(map[string][]string)
	if !reflect.DeepEqual(tiers["flashLite"], []string{"claude-haiku-5-5"}) {
		t.Fatalf("expected flashLite tier [claude-haiku-5-5], got %v", tiers["flashLite"])
	}
	if !reflect.DeepEqual(tiers["flash"], []string{"gemini-4-hydrogen-medium"}) {
		t.Fatalf("expected flash tier [gemini-4-hydrogen-medium], got %v", tiers["flash"])
	}
	wantPro := []string{"gemini-4-neon-high", "gemini-4-carbon-high", "claude-opus-5-5-high", "gemini-4-argon"}
	if !reflect.DeepEqual(tiers["pro"], wantPro) {
		t.Fatalf("expected pro tier %v, got %v", wantPro, tiers["pro"])
	}
	for tierName, ids := range tiers {
		for _, id := range ids {
			if !idSet[id] {
				t.Fatalf("tier %s references non-existent modelId %q", tierName, id)
			}
		}
	}

	// Verify JSON round-trip preserves EffortLevels nil (Auto) vs [] (Off) vs custom levels.
	payload, err := json.Marshal(models)
	if err != nil {
		t.Fatalf("marshal models: %v", err)
	}
	var decoded []AllowedModelEntry
	if err := json.Unmarshal(payload, &decoded); err != nil {
		t.Fatalf("unmarshal models: %v", err)
	}
	if decoded[0].EffortLevels != nil {
		t.Fatalf("expected nil EffortLevels (Auto) after JSON round-trip, got %#v", decoded[0].EffortLevels)
	}
	if decoded[5].EffortLevels == nil || len(decoded[5].EffortLevels) != 0 {
		t.Fatalf("expected non-nil empty EffortLevels (Off) after JSON round-trip, got %#v", decoded[5].EffortLevels)
	}
}

func TestSyncAllowedModelsUpgradesLegacyBareDefaultToExpandedVariant(t *testing.T) {
	home := t.TempDir()
	mgr := &ConfigManager{
		HomeDir:       home,
		ShellProfiles: []string{filepath.Join(home, ".bashrc")},
		GOOS:          "linux",
	}

	// Seed an existing config.json that had a legacy bare defaultModelId ("gemini-4-neon").
	legacyCfg := `{
  "gateway": { "enabled": true, "url": "http://127.0.0.1:8787" },
  "models": { "defaultModelId": "gemini-4-neon", "list": [] }
}
`
	if err := writeFileAtomic(mgr.GeminiConfigPath(), []byte(legacyCfg), 0o600, 0o700); err != nil {
		t.Fatalf("seed legacy config: %v", err)
	}

	changed, err := mgr.SyncAllowedModels([]AllowedModelEntry{
		{ModelID: "gemini-4-hydrogen", DisplayName: "Gemini 4 Hydrogen", Provider: "google", Tier: "flash", SupportsThinking: true},
		{ModelID: "gemini-4-neon", DisplayName: "Gemini 4 Neon", Provider: "google", Tier: "pro", SupportsThinking: true},
	})
	if err != nil || !changed {
		t.Fatalf("SyncAllowedModels failed: changed=%v err=%v", changed, err)
	}

	raw, err := os.ReadFile(mgr.GeminiConfigPath())
	if err != nil {
		t.Fatalf("read synced config: %v", err)
	}
	var parsed map[string]any
	if err := json.Unmarshal(raw, &parsed); err != nil {
		t.Fatalf("parse synced config: %v", err)
	}
	modelsObj := parsed["models"].(map[string]any)
	if modelsObj["defaultModelId"] != "gemini-4-neon-high" {
		t.Fatalf("expected legacy bare defaultModelId gemini-4-neon to upgrade to gemini-4-neon-high, got %v", modelsObj["defaultModelId"])
	}
}
