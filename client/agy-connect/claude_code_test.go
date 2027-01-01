package main

import (
	"bufio"
	"bytes"
	"compress/gzip"
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

const (
	claudeTestSecret = "0123456789abcdef"
	claudeTestPort   = 8787
)

func newClaudeManager(t *testing.T, env map[string]string) *ConfigManager {
	t.Helper()
	return &ConfigManager{
		HomeDir:       t.TempDir(),
		ShellProfiles: []string{filepath.Join(t.TempDir(), ".bashrc")},
		GOOS:          "linux",
		EnvLookup:     func(name string) string { return env[name] },
	}
}

func defaultClaudeSettingsPath(m *ConfigManager) string {
	return filepath.Join(m.HomeDir, ".claude", "settings.json")
}

func TestClaudeCodeKeyDerivationParity(t *testing.T) {
	// HMAC-SHA256("0123456789abcdef", "claude-code") lowercase hex
	const want = "3a6ffb792e163650950b3adf9ab5f0f7bf022a34309fe2676f818607e9d6a712"
	if got := deriveClaudeCodeKey(claudeTestSecret); got != want {
		t.Fatalf("deriveClaudeCodeKey = %s, want %s", got, want)
	}
	if deriveClaudeCodeKey(claudeTestSecret) == deriveCopilotCLIKey(claudeTestSecret) {
		t.Fatal("claude-code and copilot-cli derived keys must differ")
	}
}

func TestClaudeCodeKeyCommandParity(t *testing.T) {
	cases := []struct{ path, goos, want string }{
		{
			"/home/me/claude-code.key",
			"linux",
			`sh -c 'printf "%s.%s\n" "$(cat "$1")" "$(printf "%s" "$(pwd)" | base64 | tr "+/" "-_" | tr -d "=\n")"' _ '/home/me/claude-code.key'`,
		},
		{
			"/Users/Ann O'Neil/claude-code.key",
			"darwin",
			`sh -c 'printf "%s.%s\n" "$(cat "$1")" "$(printf "%s" "$(pwd)" | base64 | tr "+/" "-_" | tr -d "=\n")"' _ '/Users/Ann O'\''Neil/claude-code.key'`,
		},
		{
			`C:\Users\Ann O'Neil\claude-code.key`,
			"windows",
			`powershell -NoProfile -NonInteractive -Command "$k=(Get-Content -LiteralPath 'C:\Users\Ann O''Neil\claude-code.key' -Raw).Trim(); $b=[Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes((Get-Location).Path)).TrimEnd('=').Replace('+','-').Replace('/','_'); Write-Output ($k+'.'+$b)"`,
		},
	}
	for _, tc := range cases {
		if got := claudeCodeKeyCommand(tc.path, tc.goos); got != tc.want {
			t.Errorf("claudeCodeKeyCommand(%q, %q) = %s, want %s", tc.path, tc.goos, got, tc.want)
		}
		if got := copilotKeyCommand(tc.goos, tc.path); got != claudeCodeKeyCommand(tc.path, tc.goos) {
			t.Errorf("claudeCodeKeyCommand drifted from copilotKeyCommand for %s", tc.goos)
		}
	}

	if runtime.GOOS == "windows" {
		t.Skip("sh is unavailable on windows")
	}
	m := newClaudeManager(t, nil)
	m.HomeDir = filepath.Join(m.HomeDir, "Ann O'Neil $HOME `x`")
	res, err := m.SyncClaudeCodeConfig(claudeTestPort, claudeTestSecret, &BrokerClaudeCodeSettings{Enabled: true})
	if err != nil || res.Status != ClaudeCodeStatusReady {
		t.Fatalf("SyncClaudeCodeConfig = %+v, %v", res, err)
	}
	workDir := filepath.Join(t.TempDir(), "my project + ไทย")
	if err := os.MkdirAll(workDir, 0o755); err != nil {
		t.Fatal(err)
	}
	command := claudeCodeKeyCommand(m.ClaudeCodeKeyPath(), m.GOOS)
	cmd := exec.Command("sh", "-c", command)
	cmd.Dir = workDir
	out, err := cmd.CombinedOutput()
	want := deriveClaudeCodeKey(claudeTestSecret) + "." + base64.RawURLEncoding.EncodeToString([]byte(workDir))
	if err != nil || strings.TrimSpace(string(out)) != want {
		t.Fatalf("helper printed %q, want %q, err=%v", strings.TrimSpace(string(out)), want, err)
	}
}

func TestClaudeCodeSettingsPathResolution(t *testing.T) {
	absDir := t.TempDir()
	base := newClaudeManager(t, nil)
	cases := map[string]struct {
		env  map[string]string
		want string
	}{
		"unset":         {nil, defaultClaudeSettingsPath(base)},
		"empty":         {map[string]string{"CLAUDE_CONFIG_DIR": ""}, defaultClaudeSettingsPath(base)},
		"whitespace":    {map[string]string{"CLAUDE_CONFIG_DIR": "   "}, defaultClaudeSettingsPath(base)},
		"relative":      {map[string]string{"CLAUDE_CONFIG_DIR": "./.claude-alt"}, defaultClaudeSettingsPath(base)},
		"relative bare": {map[string]string{"CLAUDE_CONFIG_DIR": "claude-alt"}, defaultClaudeSettingsPath(base)},
		"absolute":      {map[string]string{"CLAUDE_CONFIG_DIR": absDir}, filepath.Join(absDir, "settings.json")},
	}
	for name, tc := range cases {
		t.Run(name, func(t *testing.T) {
			m := &ConfigManager{HomeDir: base.HomeDir, EnvLookup: func(k string) string { return tc.env[k] }}
			if got := m.claudeCodeSettingsPath(); got != tc.want {
				t.Fatalf("claudeCodeSettingsPath = %q, want %q", got, tc.want)
			}
		})
	}
}

func TestClaudeCodeSyncEnvVarsAndOptionalClearing(t *testing.T) {
	m := newClaudeManager(t, nil)
	path := defaultClaudeSettingsPath(m)
	writeTestFile(t, path, `{"theme": "dark", "env": {"KEEP_ME": "yes", "ANTHROPIC_MODEL": "user-default-model"}}`)

	full := &BrokerClaudeCodeSettings{
		Enabled:                    true,
		DefaultModelID:             ptr("claude-sonnet-4"),
		SmallTaskModelID:           ptr("claude-haiku-4"),
		OpusModelID:                ptr("claude-opus-4"),
		SonnetModelID:              ptr("claude-sonnet-4-alt"),
		DisableNonessentialTraffic: true,
	}
	res, err := m.SyncClaudeCodeConfig(claudeTestPort, claudeTestSecret, full)
	if err != nil || !res.Changed || res.Status != ClaudeCodeStatusReady {
		t.Fatalf("SyncClaudeCodeConfig = %+v, %v", res, err)
	}

	var parsed struct {
		Theme        string            `json:"theme"`
		APIKeyHelper string            `json:"apiKeyHelper"`
		Env          map[string]string `json:"env"`
	}
	if err := json.Unmarshal([]byte(mustRead(t, path)), &parsed); err != nil {
		t.Fatal(err)
	}
	if parsed.Theme != "dark" {
		t.Fatalf("theme = %q, want dark", parsed.Theme)
	}
	if parsed.APIKeyHelper != claudeCodeKeyCommand(m.ClaudeCodeKeyPath(), "linux") {
		t.Fatalf("apiKeyHelper = %q", parsed.APIKeyHelper)
	}
	wantEnv := map[string]string{
		"KEEP_ME":                                  "yes",
		"ANTHROPIC_BASE_URL":                       "http://127.0.0.1:8787",
		"CLAUDE_CODE_API_KEY_HELPER_TTL_MS":        "60000",
		"ANTHROPIC_CUSTOM_HEADERS":                 "X-AGY-Client-Surface: claude-code",
		"ANTHROPIC_MODEL":                          "claude-sonnet-4",
		"ANTHROPIC_DEFAULT_HAIKU_MODEL":            "claude-haiku-4",
		"ANTHROPIC_DEFAULT_OPUS_MODEL":             "claude-opus-4",
		"ANTHROPIC_DEFAULT_SONNET_MODEL":           "claude-sonnet-4-alt",
		"CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC": "1",
	}
	if len(parsed.Env) != len(wantEnv) {
		t.Fatalf("env = %v, want %v", parsed.Env, wantEnv)
	}
	for k, v := range wantEnv {
		if parsed.Env[k] != v {
			t.Errorf("env[%s] = %q, want %q", k, parsed.Env[k], v)
		}
	}
	if got := mustRead(t, m.ClaudeCodeKeyPath()); got != deriveClaudeCodeKey(claudeTestSecret)+"\n" {
		t.Fatalf("key file = %q", got)
	}
	if strings.Contains(mustRead(t, path)+mustRead(t, m.ClaudeCodeStatePath()), claudeTestSecret) {
		t.Fatal("local secret leaked into settings or state file")
	}

	// Verify state JSON has exact required fields.
	var stateMap map[string]any
	if err := json.Unmarshal([]byte(mustRead(t, m.ClaudeCodeStatePath())), &stateMap); err != nil {
		t.Fatal(err)
	}
	for _, field := range []string{"settingsPath", "original", "managedEnvKeys", "managedTopKeys", "previousValues"} {
		if _, ok := stateMap[field]; !ok {
			t.Errorf("state JSON missing field %q: %v", field, stateMap)
		}
	}
	prevMap, _ := stateMap["previousValues"].(map[string]any)
	if len(prevMap) != 1 || prevMap["env.ANTHROPIC_MODEL"] != "user-default-model" {
		t.Fatalf("previousValues = %v, want {env.ANTHROPIC_MODEL: user-default-model}", prevMap)
	}

	// Re-sync with identical settings is a no-op.
	res, err = m.SyncClaudeCodeConfig(claudeTestPort, claudeTestSecret, full)
	if err != nil || res.Changed || res.Status != ClaudeCodeStatusReady {
		t.Fatalf("idempotent sync = %+v, %v", res, err)
	}

	// Update defaultModelId while keeping prior user value intact in previousValues, then clear all optionals.
	updated := cloneClaudeCodeSettings(full)
	updated.DefaultModelID = ptr("claude-sonnet-5")
	res, err = m.SyncClaudeCodeConfig(claudeTestPort, "rotated-secret", updated)
	if err != nil || !res.Changed {
		t.Fatalf("update sync = %+v, %v", res, err)
	}
	if got := mustRead(t, m.ClaudeCodeKeyPath()); got != deriveClaudeCodeKey("rotated-secret")+"\n" {
		t.Fatalf("rotated key mismatch")
	}

	minimal := &BrokerClaudeCodeSettings{
		Enabled:                    true,
		DefaultModelID:             ptr("   "),
		SmallTaskModelID:           nil,
		OpusModelID:                ptr(""),
		SonnetModelID:              nil,
		DisableNonessentialTraffic: false,
	}
	res, err = m.SyncClaudeCodeConfig(claudeTestPort, "rotated-secret", minimal)
	if err != nil || !res.Changed {
		t.Fatalf("clear optionals sync = %+v, %v", res, err)
	}
	parsed.Env = nil
	if err := json.Unmarshal([]byte(mustRead(t, path)), &parsed); err != nil {
		t.Fatal(err)
	}
	if parsed.Env["ANTHROPIC_MODEL"] != "user-default-model" {
		t.Fatalf("expected ANTHROPIC_MODEL restored to user-default-model, got %q", parsed.Env["ANTHROPIC_MODEL"])
	}
	for _, removedKey := range []string{
		"ANTHROPIC_DEFAULT_HAIKU_MODEL",
		"ANTHROPIC_DEFAULT_OPUS_MODEL",
		"ANTHROPIC_DEFAULT_SONNET_MODEL",
		"CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC",
	} {
		if _, exists := parsed.Env[removedKey]; exists {
			t.Errorf("expected %s removed when unset, still present: %v", removedKey, parsed.Env)
		}
	}
	if parsed.Env["KEEP_ME"] != "yes" {
		t.Fatalf("unrelated env key lost: %v", parsed.Env)
	}
}

func TestClaudeCodeConflictsAndInvalidJSON(t *testing.T) {
	conflictCases := map[string]string{
		"foreign apiKeyHelper":             `{"apiKeyHelper": "/usr/local/bin/vault-helper"}`,
		"non-string apiKeyHelper":          `{"apiKeyHelper": 123}`,
		"foreign ANTHROPIC_BASE_URL":       `{"env": {"ANTHROPIC_BASE_URL": "https://api.example.com"}}`,
		"loopback prefix spoof":            `{"env": {"ANTHROPIC_BASE_URL": "http://127.0.0.1:80.evil.example"}}`,
		"unmanaged loopback base URL":      `{"env": {"ANTHROPIC_BASE_URL": "http://127.0.0.1:4000"}}`,
		"empty helper unmanaged loopback":  `{"apiKeyHelper": "", "env": {"ANTHROPIC_BASE_URL": "http://127.0.0.1:4000"}}`,
		"non-string ANTHROPIC_BASE_URL":    `{"env": {"ANTHROPIC_BASE_URL": ["http://127.0.0.1:8787"]}}`,
		"foreign ANTHROPIC_CUSTOM_HEADERS": `{"env": {"ANTHROPIC_CUSTOM_HEADERS": "X-Other: 1"}}`,
	}
	for name, content := range conflictCases {
		t.Run("conflict/"+name, func(t *testing.T) {
			m := newClaudeManager(t, nil)
			path := defaultClaudeSettingsPath(m)
			writeTestFile(t, path, content)
			res, err := m.SyncClaudeCodeConfig(claudeTestPort, claudeTestSecret, &BrokerClaudeCodeSettings{Enabled: true})
			if err != nil || res.Changed || res.Status != ClaudeCodeStatusSkippedConflict {
				t.Fatalf("SyncClaudeCodeConfig = %+v, %v, want skipped_conflict", res, err)
			}
			if got := mustRead(t, path); got != content {
				t.Fatalf("file was modified: %q", got)
			}
			wantGone(t, m.ClaudeCodeKeyPath(), m.ClaudeCodeStatePath())
			if info := m.InspectClaudeCodeConfig(); info.Status != ClaudeCodeStatusSkippedConflict {
				t.Fatalf("Inspect = %+v, want skipped_conflict", info)
			}
		})
	}

	t.Run("empty or null apiKeyHelper is not a conflict", func(t *testing.T) {
		for _, content := range []string{`{"apiKeyHelper": ""}`, `{"apiKeyHelper": null}`} {
			m := newClaudeManager(t, nil)
			path := defaultClaudeSettingsPath(m)
			writeTestFile(t, path, content)
			res, err := m.SyncClaudeCodeConfig(claudeTestPort, claudeTestSecret, &BrokerClaudeCodeSettings{Enabled: true})
			if err != nil || res.Status != ClaudeCodeStatusReady {
				t.Fatalf("%s: SyncClaudeCodeConfig = %+v, %v", content, res, err)
			}
			var stateMap map[string]any
			if err := json.Unmarshal([]byte(mustRead(t, m.ClaudeCodeStatePath())), &stateMap); err != nil {
				t.Fatal(err)
			}
			prevMap, _ := stateMap["previousValues"].(map[string]any)
			if _, ok := prevMap["apiKeyHelper"]; !ok {
				t.Fatalf("%s: expected bare apiKeyHelper in previousValues, got %v", content, prevMap)
			}
			if _, err := m.RemoveClaudeCodeConfig(); err != nil {
				t.Fatal(err)
			}
			if got := mustRead(t, path); got != content {
				t.Fatalf("%s: got %q after remove", content, got)
			}
		}
	})

	t.Run("ANTHROPIC_CUSTOM_HEADERS matching saved previousValue is allowed", func(t *testing.T) {
		m := newClaudeManager(t, nil)
		path := defaultClaudeSettingsPath(m)
		writeTestFile(t, path, fmt.Sprintf(`{"apiKeyHelper":%q,"env":{"ANTHROPIC_BASE_URL":"http://127.0.0.1:8787","ANTHROPIC_CUSTOM_HEADERS":"X-Saved: 1"}}`, claudeCodeKeyCommand(m.ClaudeCodeKeyPath(), "linux")))
		state := fmt.Sprintf(`{"settingsPath":%q,"original":null,"managedEnvKeys":["ANTHROPIC_BASE_URL"],"managedTopKeys":["apiKeyHelper"],"previousValues":{"env.ANTHROPIC_CUSTOM_HEADERS":"X-Saved: 1"}}`, path)
		writeTestFile(t, m.ClaudeCodeStatePath(), state)
		if res, err := m.SyncClaudeCodeConfig(claudeTestPort, claudeTestSecret, &BrokerClaudeCodeSettings{Enabled: true}); err != nil || res.Status != ClaudeCodeStatusReady {
			t.Fatalf("expected ready when custom header matches saved previous, got %+v, %v", res, err)
		}
		writeTestFile(t, path, fmt.Sprintf(`{"apiKeyHelper":%q,"env":{"ANTHROPIC_BASE_URL":"http://127.0.0.1:8787","ANTHROPIC_CUSTOM_HEADERS":"X-Other: 2"}}`, claudeCodeKeyCommand(m.ClaudeCodeKeyPath(), "linux")))
		if res, err := m.SyncClaudeCodeConfig(claudeTestPort, claudeTestSecret, &BrokerClaudeCodeSettings{Enabled: true}); err != nil || res.Status != ClaudeCodeStatusSkippedConflict {
			t.Fatalf("expected skipped_conflict when custom header differs, got %+v, %v", res, err)
		}
	})

	invalidCases := map[string]string{
		"broken JSON":   `{"env": {`,
		"comment":       `{} // comment`,
		"broken UTF-8":  "{\"note\": \"\xff\"}",
		"array":         `[]`,
		"null":          `null`,
		"env is null":   `{"env": null}`,
		"env is array":  `{"env": []}`,
		"env is string": `{"env": "oops"}`,
		"env is number": `{"env": 42}`,
	}
	for name, content := range invalidCases {
		t.Run("invalid/"+name, func(t *testing.T) {
			m := newClaudeManager(t, nil)
			path := defaultClaudeSettingsPath(m)
			writeTestFile(t, path, content)
			res, err := m.SyncClaudeCodeConfig(claudeTestPort, claudeTestSecret, &BrokerClaudeCodeSettings{Enabled: true})
			if err != nil || res.Changed || res.Status != ClaudeCodeStatusSkippedInvalid {
				t.Fatalf("SyncClaudeCodeConfig = %+v, %v, want skipped_invalid", res, err)
			}
			if got := mustRead(t, path); got != content {
				t.Fatalf("file was modified: %q", got)
			}
			wantGone(t, m.ClaudeCodeKeyPath(), m.ClaudeCodeStatePath())
			if info := m.InspectClaudeCodeConfig(); info.Status != ClaudeCodeStatusSkippedInvalid {
				t.Fatalf("Inspect = %+v, want skipped_invalid", info)
			}
		})
	}
}

func TestClaudeCodeRestoreAndSelectiveEdits(t *testing.T) {
	originals := map[string]string{
		"empty":        "",
		"empty object": "{}",
		"empty env":    `{"env": {}}`,
		"formatted":    "{\r\n\t\"theme\" : \"dark\",\r\n\t\"env\": { \"ANTHROPIC_MODEL\": \"orig-model\", \"FOO\": \"\\u00e9 <&>\" }\r\n}",
	}
	for name, original := range originals {
		t.Run("byte-for-byte/"+name, func(t *testing.T) {
			m := newClaudeManager(t, nil)
			path := defaultClaudeSettingsPath(m)
			writeTestFile(t, path, original)
			if _, err := m.SyncClaudeCodeConfig(claudeTestPort, claudeTestSecret, &BrokerClaudeCodeSettings{
				Enabled:        true,
				DefaultModelID: ptr("corp-model"),
			}); err != nil {
				t.Fatal(err)
			}
			removed, err := m.RemoveClaudeCodeConfig()
			if err != nil || !removed {
				t.Fatalf("RemoveClaudeCodeConfig = %v, %v", removed, err)
			}
			if got := mustRead(t, path); got != original {
				t.Fatalf("got %q, want %q", got, original)
			}
			wantGone(t, m.ClaudeCodeKeyPath(), m.ClaudeCodeStatePath())
		})
	}

	t.Run("selective restore with concurrent user edits", func(t *testing.T) {
		m := newClaudeManager(t, nil)
		path := defaultClaudeSettingsPath(m)
		writeTestFile(t, path, `{"env": {"ANTHROPIC_MODEL": "user-model", "A": "1"}}`)
		if _, err := m.SyncClaudeCodeConfig(claudeTestPort, claudeTestSecret, &BrokerClaudeCodeSettings{
			Enabled:        true,
			DefaultModelID: ptr("corp-model"),
		}); err != nil {
			t.Fatal(err)
		}
		var raw map[string]any
		if err := json.Unmarshal([]byte(mustRead(t, path)), &raw); err != nil {
			t.Fatal(err)
		}
		raw["permissions"] = map[string]any{"allow": []string{"Read"}}
		raw["env"].(map[string]any)["ADDED_LATER"] = "2"
		encoded, _ := json.MarshalIndent(raw, "", "  ")
		writeTestFile(t, path, string(encoded)+"\n")

		removed, err := m.RemoveClaudeCodeConfig()
		if err != nil || !removed {
			t.Fatalf("RemoveClaudeCodeConfig = %v, %v", removed, err)
		}
		var after map[string]any
		if err := json.Unmarshal([]byte(mustRead(t, path)), &after); err != nil {
			t.Fatal(err)
		}
		if _, has := after["apiKeyHelper"]; has {
			t.Fatalf("apiKeyHelper not removed: %v", after)
		}
		if after["permissions"] == nil {
			t.Fatalf("concurrent permissions lost: %v", after)
		}
		envAfter := after["env"].(map[string]any)
		if envAfter["ANTHROPIC_MODEL"] != "user-model" || envAfter["A"] != "1" || envAfter["ADDED_LATER"] != "2" {
			t.Fatalf("unexpected env after restore: %v", envAfter)
		}
		for _, k := range []string{"ANTHROPIC_BASE_URL", "CLAUDE_CODE_API_KEY_HELPER_TTL_MS", "ANTHROPIC_CUSTOM_HEADERS"} {
			if _, exists := envAfter[k]; exists {
				t.Errorf("managed key %s still present", k)
			}
		}
	})

	t.Run("user replaced apiKeyHelper and base URL stays untouched on remove", func(t *testing.T) {
		m := newClaudeManager(t, nil)
		path := defaultClaudeSettingsPath(m)
		if _, err := m.SyncClaudeCodeConfig(claudeTestPort, claudeTestSecret, &BrokerClaudeCodeSettings{
			Enabled:        true,
			DefaultModelID: ptr("corp-model"),
		}); err != nil {
			t.Fatal(err)
		}
		var raw map[string]any
		_ = json.Unmarshal([]byte(mustRead(t, path)), &raw)
		raw["apiKeyHelper"] = "/custom/helper"
		raw["env"].(map[string]any)["ANTHROPIC_BASE_URL"] = "https://custom.example.com"
		encoded, _ := json.MarshalIndent(raw, "", "  ")
		writeTestFile(t, path, string(encoded)+"\n")

		if res, err := m.SyncClaudeCodeConfig(claudeTestPort, claudeTestSecret, &BrokerClaudeCodeSettings{Enabled: true}); err != nil || res.Status != ClaudeCodeStatusSkippedConflict {
			t.Fatalf("expected skipped_conflict after user override, got %+v, %v", res, err)
		}
		if _, err := m.RemoveClaudeCodeConfig(); err != nil {
			t.Fatal(err)
		}
		var after map[string]any
		_ = json.Unmarshal([]byte(mustRead(t, path)), &after)
		if after["apiKeyHelper"] != "/custom/helper" {
			t.Fatalf("user apiKeyHelper overwritten: %v", after)
		}
		envAfter := after["env"].(map[string]any)
		if envAfter["ANTHROPIC_BASE_URL"] != "https://custom.example.com" {
			t.Fatalf("user ANTHROPIC_BASE_URL overwritten: %v", after)
		}
		if envAfter["CLAUDE_CODE_API_KEY_HELPER_TTL_MS"] != "60000" || envAfter["ANTHROPIC_MODEL"] != "corp-model" {
			t.Fatalf("expected other managed keys preserved when stillOurs is false: %v", envAfter)
		}
		if _, exists := envAfter["ANTHROPIC_CUSTOM_HEADERS"]; exists {
			t.Fatalf("expected our ANTHROPIC_CUSTOM_HEADERS stripped even when stillOurs is false: %v", envAfter)
		}

		// When ANTHROPIC_CUSTOM_HEADERS is also replaced with a foreign header, leave it untouched.
		m2 := newClaudeManager(t, nil)
		path2 := defaultClaudeSettingsPath(m2)
		if _, err := m2.SyncClaudeCodeConfig(claudeTestPort, claudeTestSecret, &BrokerClaudeCodeSettings{Enabled: true}); err != nil {
			t.Fatal(err)
		}
		var raw2 map[string]any
		_ = json.Unmarshal([]byte(mustRead(t, path2)), &raw2)
		raw2["apiKeyHelper"] = "/custom/helper"
		raw2["env"].(map[string]any)["ANTHROPIC_CUSTOM_HEADERS"] = "X-User: 1"
		encoded2, _ := json.MarshalIndent(raw2, "", "  ")
		writeTestFile(t, path2, string(encoded2)+"\n")
		removed, err := m2.RemoveClaudeCodeConfig()
		if err != nil || removed {
			t.Fatalf("expected no-op remove when helper and custom headers are foreign, got %v, %v", removed, err)
		}
		if got := mustRead(t, path2); got != string(encoded2)+"\n" {
			t.Fatalf("file unexpectedly modified: %s", got)
		}
	})

	t.Run("missing state cleanup strips only when apiKeyHelper matches ours", func(t *testing.T) {
		m := newClaudeManager(t, nil)
		path := defaultClaudeSettingsPath(m)
		writeTestFile(t, path, `{"theme": "dark", "env": {"KEEP": "yes"}}`)
		if _, err := m.SyncClaudeCodeConfig(claudeTestPort, claudeTestSecret, &BrokerClaudeCodeSettings{
			Enabled:        true,
			DefaultModelID: ptr("corp-model"),
		}); err != nil {
			t.Fatal(err)
		}
		if err := os.Remove(m.ClaudeCodeStatePath()); err != nil {
			t.Fatal(err)
		}
		removed, err := m.RemoveClaudeCodeConfig()
		if err != nil || !removed {
			t.Fatalf("RemoveClaudeCodeConfig without state = %v, %v", removed, err)
		}
		var after map[string]any
		if err := json.Unmarshal([]byte(mustRead(t, path)), &after); err != nil {
			t.Fatal(err)
		}
		if _, has := after["apiKeyHelper"]; has {
			t.Fatalf("apiKeyHelper not stripped without state: %v", after)
		}
		if after["theme"] != "dark" || after["env"].(map[string]any)["KEEP"] != "yes" || len(after["env"].(map[string]any)) != 1 {
			t.Fatalf("unexpected settings after missing-state cleanup: %v", after)
		}

		// Deletes file and empty default ~/.claude when nothing remains.
		mEmpty := newClaudeManager(t, nil)
		if _, err := mEmpty.SyncClaudeCodeConfig(claudeTestPort, claudeTestSecret, &BrokerClaudeCodeSettings{Enabled: true}); err != nil {
			t.Fatal(err)
		}
		_ = os.Remove(mEmpty.ClaudeCodeStatePath())
		if removed, err := mEmpty.RemoveClaudeCodeConfig(); err != nil || !removed {
			t.Fatalf("RemoveClaudeCodeConfig empty without state = %v, %v", removed, err)
		}
		wantGone(t, filepath.Join(mEmpty.HomeDir, ".claude"), mEmpty.ClaudeCodeKeyPath())

		// Foreign apiKeyHelper is untouched when state is missing.
		mForeign := newClaudeManager(t, nil)
		foreignPath := defaultClaudeSettingsPath(mForeign)
		foreignContent := `{"apiKeyHelper":"/other/helper","env":{"ANTHROPIC_BASE_URL":"http://127.0.0.1:8787"}}`
		writeTestFile(t, foreignPath, foreignContent)
		if removed, err := mForeign.RemoveClaudeCodeConfig(); err != nil || removed {
			t.Fatalf("expected foreign file untouched, got %v, %v", removed, err)
		}
		if got := mustRead(t, foreignPath); got != foreignContent {
			t.Fatalf("foreign file modified: %s", got)
		}
	})

	t.Run("sync removes config when port <= 0 or localSecret is empty", func(t *testing.T) {
		for _, tc := range []struct {
			name   string
			port   int
			secret string
		}{
			{"zero port", 0, claudeTestSecret},
			{"negative port", -1, claudeTestSecret},
			{"empty secret", claudeTestPort, ""},
		} {
			t.Run(tc.name, func(t *testing.T) {
				m := newClaudeManager(t, nil)
				if _, err := m.SyncClaudeCodeConfig(claudeTestPort, claudeTestSecret, &BrokerClaudeCodeSettings{Enabled: true}); err != nil {
					t.Fatal(err)
				}
				res, err := m.SyncClaudeCodeConfig(tc.port, tc.secret, &BrokerClaudeCodeSettings{Enabled: true})
				if err != nil || res.Status != ClaudeCodeStatusNotConfigured || !res.Changed {
					t.Fatalf("SyncClaudeCodeConfig(%d, %q) = %+v, %v", tc.port, tc.secret, res, err)
				}
				wantGone(t, defaultClaudeSettingsPath(m), m.ClaudeCodeKeyPath(), m.ClaudeCodeStatePath())
			})
		}
	})

	t.Run("inspect uses state settingsPath when state file is present", func(t *testing.T) {
		customDir := filepath.Join(t.TempDir(), "custom-claude")
		customPath := filepath.Join(customDir, "settings.json")
		m := newClaudeManager(t, map[string]string{"CLAUDE_CONFIG_DIR": customDir})
		if _, err := m.SyncClaudeCodeConfig(claudeTestPort, claudeTestSecret, &BrokerClaudeCodeSettings{Enabled: true}); err != nil {
			t.Fatal(err)
		}
		m.EnvLookup = func(string) string { return "" }
		info := m.InspectClaudeCodeConfig()
		if info.Status != ClaudeCodeStatusReady || info.SettingsPath != customPath {
			t.Fatalf("InspectClaudeCodeConfig = %+v, want ready at %s", info, customPath)
		}
	})

	t.Run("deletes empty file and default dir only", func(t *testing.T) {
		m := newClaudeManager(t, nil)
		if _, err := m.SyncClaudeCodeConfig(claudeTestPort, claudeTestSecret, &BrokerClaudeCodeSettings{Enabled: true}); err != nil {
			t.Fatal(err)
		}
		// Disabling also removes the file and empty default ~/.claude directory.
		res, err := m.SyncClaudeCodeConfig(claudeTestPort, claudeTestSecret, &BrokerClaudeCodeSettings{Enabled: false})
		if err != nil || !res.Changed || res.Status != ClaudeCodeStatusNotConfigured {
			t.Fatalf("disable sync = %+v, %v", res, err)
		}
		wantGone(t, filepath.Join(m.HomeDir, ".claude"), m.ClaudeCodeKeyPath(), m.ClaudeCodeStatePath())

		// Custom CLAUDE_CONFIG_DIR stays even when empty, and removal still finds it when env is cleared.
		customDir := filepath.Join(t.TempDir(), "custom-claude")
		mc := newClaudeManager(t, map[string]string{"CLAUDE_CONFIG_DIR": customDir})
		if _, err := mc.SyncClaudeCodeConfig(claudeTestPort, claudeTestSecret, &BrokerClaudeCodeSettings{Enabled: true}); err != nil {
			t.Fatal(err)
		}
		mc.EnvLookup = func(string) string { return "" }
		if removed, err := mc.RemoveClaudeCodeConfig(); err != nil || !removed {
			t.Fatalf("RemoveClaudeCodeConfig = %v, %v", removed, err)
		}
		wantGone(t, filepath.Join(customDir, "settings.json"))
		if _, err := os.Stat(customDir); err != nil {
			t.Fatalf("custom CLAUDE_CONFIG_DIR should stay: %v", err)
		}
	})

	t.Run("keeps created file when user added unrelated key and drops empty env", func(t *testing.T) {
		m := newClaudeManager(t, nil)
		path := defaultClaudeSettingsPath(m)
		if _, err := m.SyncClaudeCodeConfig(claudeTestPort, claudeTestSecret, &BrokerClaudeCodeSettings{Enabled: true}); err != nil {
			t.Fatal(err)
		}
		edited := strings.Replace(mustRead(t, path), "{", `{"theme": "light",`, 1)
		writeTestFile(t, path, edited)
		if _, err := m.RemoveClaudeCodeConfig(); err != nil {
			t.Fatal(err)
		}
		if got := mustRead(t, path); got != "{\n  \"theme\": \"light\"\n}\n" {
			t.Fatalf("unexpected file:\n%s", got)
		}
	})

	t.Run("recovers when state file is deleted", func(t *testing.T) {
		m := newClaudeManager(t, nil)
		path := defaultClaudeSettingsPath(m)
		if _, err := m.SyncClaudeCodeConfig(claudeTestPort, claudeTestSecret, &BrokerClaudeCodeSettings{Enabled: true}); err != nil {
			t.Fatal(err)
		}
		writeTestFile(t, m.ClaudeCodeStatePath(), "{corrupt")
		if res, err := m.SyncClaudeCodeConfig(claudeTestPort, claudeTestSecret, &BrokerClaudeCodeSettings{Enabled: true}); err != nil || res.Status != ClaudeCodeStatusReady {
			t.Fatalf("recovery sync = %+v, %v", res, err)
		}
		if removed, err := m.RemoveClaudeCodeConfig(); err != nil || !removed {
			t.Fatalf("remove after recovery = %v, %v", removed, err)
		}
		wantGone(t, path, m.ClaudeCodeKeyPath(), m.ClaudeCodeStatePath())
	})

	t.Run("supports nested and flat previousValues formats", func(t *testing.T) {
		for _, prevJSON := range []string{
			`{"env":{"ANTHROPIC_MODEL":"nested-prev"}}`,
			`{"ANTHROPIC_MODEL":"flat-prev"}`,
		} {
			m := newClaudeManager(t, nil)
			path := defaultClaudeSettingsPath(m)
			writeTestFile(t, path, `{"env":{"ANTHROPIC_MODEL":"corp","ANTHROPIC_BASE_URL":"http://127.0.0.1:8787","EXTRA":"1"}}`)
			state := fmt.Sprintf(`{"settingsPath":%q,"original":null,"managedEnvKeys":["ANTHROPIC_MODEL","ANTHROPIC_BASE_URL"],"managedTopKeys":[],"previousValues":%s}`, path, prevJSON)
			writeTestFile(t, m.ClaudeCodeStatePath(), state)
			if _, err := m.RemoveClaudeCodeConfig(); err != nil {
				t.Fatal(err)
			}
			var after map[string]map[string]string
			if err := json.Unmarshal([]byte(mustRead(t, path)), &after); err != nil {
				t.Fatal(err)
			}
			if !strings.HasSuffix(after["env"]["ANTHROPIC_MODEL"], "-prev") || after["env"]["EXTRA"] != "1" {
				t.Fatalf("unexpected env for %s: %v", prevJSON, after)
			}
		}
	})
}

func TestClaudeCodePermissionsAndSymlinks(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX permissions and symlinks differ on windows")
	}
	modeOf := func(path string) os.FileMode {
		t.Helper()
		info, err := os.Stat(path)
		if err != nil {
			t.Fatal(err)
		}
		return info.Mode().Perm()
	}

	m := newClaudeManager(t, nil)
	if _, err := m.SyncClaudeCodeConfig(claudeTestPort, claudeTestSecret, &BrokerClaudeCodeSettings{Enabled: true}); err != nil {
		t.Fatal(err)
	}
	for path, want := range map[string]os.FileMode{
		defaultClaudeSettingsPath(m):               0o600,
		filepath.Dir(defaultClaudeSettingsPath(m)): 0o700,
		m.ClaudeCodeKeyPath():                      0o600,
		m.ClaudeCodeStatePath():                    0o600,
		m.AntigravityConfigDir():                   0o700,
	} {
		if got := modeOf(path); got != want {
			t.Errorf("%s mode = %04o, want %04o", path, got, want)
		}
	}

	for name, original := range map[string]*string{"existing": ptr(`{"theme": "dark"}`), "dangling": nil} {
		t.Run("symlink/"+name, func(t *testing.T) {
			ms := newClaudeManager(t, nil)
			link := defaultClaudeSettingsPath(ms)
			target := filepath.Join(ms.HomeDir, "dotfiles", "settings.json")
			if err := os.MkdirAll(filepath.Dir(target), 0o755); err != nil {
				t.Fatal(err)
			}
			if err := os.MkdirAll(filepath.Dir(link), 0o755); err != nil {
				t.Fatal(err)
			}
			if original != nil {
				writeTestFile(t, target, *original)
			}
			if err := os.Symlink(filepath.Join("..", "dotfiles", "settings.json"), link); err != nil {
				t.Fatal(err)
			}
			if _, err := ms.SyncClaudeCodeConfig(claudeTestPort, claudeTestSecret, &BrokerClaudeCodeSettings{Enabled: true}); err != nil {
				t.Fatal(err)
			}
			if info, err := os.Lstat(link); err != nil || info.Mode()&os.ModeSymlink == 0 {
				t.Fatalf("symlink replaced: %v, %v", info, err)
			}
			if !strings.Contains(mustRead(t, target), "ANTHROPIC_BASE_URL") {
				t.Fatal("symlink target was not updated")
			}
			if removed, err := ms.RemoveClaudeCodeConfig(); err != nil || !removed {
				t.Fatalf("RemoveClaudeCodeConfig = %v, %v", removed, err)
			}
			if info, err := os.Lstat(link); err != nil || info.Mode()&os.ModeSymlink == 0 {
				t.Fatalf("symlink lost after remove: %v, %v", info, err)
			}
			if original == nil {
				wantGone(t, target)
			} else if got := mustRead(t, target); got != *original {
				t.Fatalf("target = %q, want %q", got, *original)
			}
		})
	}

	t.Run("symlinked .claude dir is preserved", func(t *testing.T) {
		md := newClaudeManager(t, nil)
		linkDir := filepath.Join(md.HomeDir, ".claude")
		if err := os.Symlink(t.TempDir(), linkDir); err != nil {
			t.Fatal(err)
		}
		if _, err := md.SyncClaudeCodeConfig(claudeTestPort, claudeTestSecret, &BrokerClaudeCodeSettings{Enabled: true}); err != nil {
			t.Fatal(err)
		}
		if _, err := md.RemoveClaudeCodeConfig(); err != nil {
			t.Fatal(err)
		}
		if _, err := os.Lstat(linkDir); err != nil {
			t.Fatalf("symlinked dir was deleted: %v", err)
		}
	})
}

func TestClaudeCodeRevertAndSessionLeaseTakeover(t *testing.T) {
	m := newClaudeManager(t, nil)
	if err := m.ApplyConfig(ApplyConfigOptions{Port: claudeTestPort, LocalSecret: claudeTestSecret}); err != nil {
		t.Fatal(err)
	}
	if _, err := m.SyncClaudeCodeConfig(claudeTestPort, claudeTestSecret, &BrokerClaudeCodeSettings{Enabled: true}); err != nil {
		t.Fatal(err)
	}
	res, err := m.Revert()
	if err != nil || !res.RemovedClaudeCode {
		t.Fatalf("Revert = %+v, %v", res, err)
	}
	wantGone(t, defaultClaudeSettingsPath(m), m.ClaudeCodeKeyPath(), m.ClaudeCodeStatePath())

	// Verify TokenManager /token refresh and UsageTracker /me/usage propagate ClaudeCodeSettings,
	// and verify takeover via vscode-routing.json stops daemon sync and logout from touching files.
	modelToken := "claude-sonnet-4"
	modelUsage := "claude-opus-4"
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/agy-broker/token":
			_ = json.NewEncoder(w).Encode(TokenRefreshResponse{
				DeviceID:     "dev-cc-1",
				AccessToken:  makeFakeBrokerJWT(time.Now().Add(time.Hour), 1),
				RefreshToken: "rt-next",
				ExpiresIn:    3600,
				ClaudeCodeSettings: &BrokerClaudeCodeSettings{
					Enabled:        true,
					DefaultModelID: &modelToken,
				},
			})
		case "/agy-broker/me/usage":
			resp := sampleBrokerPersonalUsage()
			resp.SyncedAt = time.Now().UTC().Format(time.RFC3339)
			resp.ClaudeCodeSettings = &BrokerClaudeCodeSettings{
				Enabled:        true,
				DefaultModelID: &modelUsage,
			}
			_ = json.NewEncoder(w).Encode(resp)
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	creds := makeTestStoredCreds(t, srv.URL, srv.URL+"/agy-broker")
	creds.DeviceID = "dev-cc-1"
	creds.LocalSecret = claudeTestSecret
	store := NewMemorySecretStore(creds)
	tm, err := NewTokenManager(store, creds, srv.Client())
	if err != nil {
		t.Fatal(err)
	}
	mc := newClaudeManager(t, nil)
	if err := mc.ApplyConfig(ApplyConfigOptions{Port: claudeTestPort, LocalSecret: claudeTestSecret}); err != nil {
		t.Fatal(err)
	}
	var logBuf bytes.Buffer
	ccSync := newClaudeCodeSync(mc, tm, claudeTestPort, &logBuf)
	tm.SetClaudeCodeSettingsHandler(ccSync.sync)

	if _, err := tm.GetToken(context.Background()); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(mustRead(t, defaultClaudeSettingsPath(mc)), `"ANTHROPIC_MODEL": "claude-sonnet-4"`) {
		t.Fatalf("expected /token model synced:\n%s", mustRead(t, defaultClaudeSettingsPath(mc)))
	}
	saved, _ := store.Load()
	if saved.ClaudeCodeSettings == nil || !saved.ClaudeCodeSettings.Enabled {
		t.Fatalf("expected ClaudeCodeSettings persisted on credentials: %+v", saved.ClaudeCodeSettings)
	}

	proxy := NewLoopbackProxy(tm, srv.Client())
	if err := proxy.Usage().RefreshNow(context.Background()); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(mustRead(t, defaultClaudeSettingsPath(mc)), `"ANTHROPIC_MODEL": "claude-opus-4"`) {
		t.Fatalf("expected /me/usage model synced:\n%s", mustRead(t, defaultClaudeSettingsPath(mc)))
	}

	// Simulate IDE extension session-lease takeover via vscode-routing.json.
	writeTestFile(t, filepath.Join(mc.AntigravityConfigDir(), "vscode-routing.json"), `{"changedAt":1}`)
	if !isClaudeCodeOwnedByAnotherSession(mc, creds) {
		t.Fatal("expected takeover detected via vscode-routing.json")
	}
	tm.SetClaudeCodeSettings(&BrokerClaudeCodeSettings{Enabled: false})
	if !strings.Contains(mustRead(t, defaultClaudeSettingsPath(mc)), `"ANTHROPIC_MODEL": "claude-opus-4"`) {
		t.Fatal("daemon overwrote Claude Code config after extension takeover")
	}

	// Simulate takeover via rotated localSecret in config.json.
	_ = os.Remove(filepath.Join(mc.AntigravityConfigDir(), "vscode-routing.json"))
	if err := mc.ApplyConfig(ApplyConfigOptions{Port: 8788, LocalSecret: "other-session-secret"}); err != nil {
		t.Fatal(err)
	}
	if !isClaudeCodeOwnedByAnotherSession(mc, creds) {
		t.Fatal("expected takeover detected via localSecret mismatch")
	}
	ccSync.sync(&BrokerClaudeCodeSettings{Enabled: false})
	if _, err := os.Stat(defaultClaudeSettingsPath(mc)); err != nil {
		t.Fatal("daemon removed Claude Code config owned by another session")
	}
}

func setupClaudeProxyFixture(t *testing.T, upstreamHandler http.HandlerFunc) (*httptest.Server, string) {
	t.Helper()
	upstreamSrv := httptest.NewServer(upstreamHandler)
	t.Cleanup(upstreamSrv.Close)
	var tokenSeq atomic.Int32
	brokerSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		seq := int(tokenSeq.Add(1))
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(TokenRefreshResponse{
			DeviceID:     "dev-cc-proxy",
			AccessToken:  makeFakeBrokerJWT(time.Now().Add(15*time.Minute), seq),
			RefreshToken: fmt.Sprintf("rt-%d", seq),
			ExpiresIn:    900,
		})
	}))
	t.Cleanup(brokerSrv.Close)
	creds := makeTestStoredCreds(t, upstreamSrv.URL, brokerSrv.URL)
	creds.ControlPlaneURL = ""
	tm, err := NewTokenManager(NewMemorySecretStore(creds), creds, brokerSrv.Client())
	if err != nil {
		t.Fatal(err)
	}
	// Match cmdServe's newUpstreamHTTPClient() which disables automatic gzip injection/decompression.
	proxy := NewLoopbackProxy(tm, newUpstreamHTTPClient())
	proxySrv := httptest.NewServer(proxy)
	t.Cleanup(proxySrv.Close)
	return proxySrv, creds.LocalSecret
}

func TestProxyClaudeCodeAuthRoutesAndAttribution(t *testing.T) {
	var seen []*http.Request
	proxySrv, localSecret := setupClaudeProxyFixture(t, func(w http.ResponseWriter, r *http.Request) {
		seen = append(seen, r)
		_, _ = w.Write([]byte(`{"ok":true}`))
	})
	claudeKey := deriveClaudeCodeKey(localSecret)
	copilotKey := deriveCopilotCLIKey(localSecret)

	// Allowed routes via both X-Api-Key and Authorization: Bearer.
	authModes := map[string]map[string]string{
		"x-api-key": {"X-Api-Key": claudeKey},
		"bearer":    {"Authorization": "Bearer " + claudeKey},
	}
	for mode, authHdr := range authModes {
		for _, route := range []string{"POST /v1/messages", "POST /v1/messages/count_tokens", "GET /v1/models"} {
			method, path, _ := strings.Cut(route, " ")
			seen = nil
			hdrs := map[string]string{
				"X-AGY-Client-Surface": "spoofed-surface",
				"Accept-Encoding":      "gzip, br",
				"Api-Key":              "leak-azure-key",
				"X-LiteLLM-API-Key":    "leak-litellm-key",
				"X-Client-Session-Id":  "cc-sess-123",
				"User-Agent":           "claude-code/1.2.3",
			}
			for k, v := range authHdr {
				hdrs[k] = v
			}
			resp, body := callProxy(t, method, proxySrv.URL+path, `{}`, hdrs)
			if resp.StatusCode != http.StatusOK || len(seen) != 1 {
				t.Fatalf("%s %s: HTTP %d %s (seen=%d)", mode, route, resp.StatusCode, body, len(seen))
			}
			sent := seen[0].Header
			if got := sent.Values("X-AGY-Client-Surface"); !slices.Equal(got, []string{"claude-code"}) {
				t.Errorf("%s %s: surface = %v", mode, route, got)
			}
			if got := sent.Get("X-AGY-Conversation-Id"); got != "cc-sess-123" {
				t.Errorf("%s %s: X-AGY-Conversation-Id = %q, want cc-sess-123", mode, route, got)
			}
			for _, stripped := range []string{"X-Api-Key", "Api-Key", "X-LiteLLM-API-Key", "Accept-Encoding"} {
				if sent.Get(stripped) != "" {
					t.Errorf("%s %s: %s leaked upstream: %q", mode, route, stripped, sent.Get(stripped))
				}
			}
			if got := sent.Get("Authorization"); !strings.HasPrefix(got, "Bearer "+BrokerTokenPrefix) || strings.Contains(got, claudeKey) {
				t.Errorf("%s %s: unexpected upstream Authorization %q", mode, route, got)
			}
			if sent.Get("DPoP") == "" {
				t.Errorf("%s %s: missing DPoP header", mode, route)
			}
		}
	}

	// Disallowed routes must return 403 and never reach upstream.
	disallowed := []string{
		"GET /healthz",
		"GET /_agy_connect/health",
		"GET /_agy_connect/usage",
		"POST /_agy_connect/topup",
		"GET /_agy_connect/verify-route",
		"POST /agy-otel/v1/logs",
		"POST /v1/chat/completions",
		"POST /v1/responses",
		"GET /v1/messages",
		"POST /v1/messages/",
		"GET /v1/messages/count_tokens",
		"POST /v1/models",
		"GET /v1/models/claude-sonnet-4",
		"POST /v1internal:loadCodeAssist",
		"POST /messages",
	}
	seen = nil
	for _, route := range disallowed {
		method, path, _ := strings.Cut(route, " ")
		resp, body := callProxy(t, method, proxySrv.URL+path, `{}`, map[string]string{"X-Api-Key": claudeKey})
		if resp.StatusCode != http.StatusForbidden {
			t.Errorf("disallowed %s: HTTP %d %s, want 403", route, resp.StatusCode, body)
		}
	}
	if len(seen) != 0 {
		t.Fatalf("%d disallowed calls reached upstream", len(seen))
	}

	// Invalid auth and X-AGY-Local-Secret presence.
	unauthorized := map[string]map[string]string{
		"wrong x-api-key":         {"X-Api-Key": strings.Repeat("a", 64)},
		"wrong bearer":            {"Authorization": "Bearer " + strings.Repeat("a", 64)},
		"local secret as key":     {"X-Api-Key": localSecret},
		"copilot key on messages": {"Authorization": "Bearer " + copilotKey},
		"with wrong local secret": {"X-Api-Key": claudeKey, LocalSecretHeaderName: "wrong"},
		"with empty local secret": {"X-Api-Key": claudeKey, LocalSecretHeaderName: ""},
		"bearer wrong secret":     {"Authorization": "Bearer " + claudeKey, LocalSecretHeaderName: "wrong"},
	}
	for name, hdrs := range unauthorized {
		resp, body := callProxy(t, "POST", proxySrv.URL+"/v1/messages", `{}`, hdrs)
		if resp.StatusCode != http.StatusUnauthorized {
			t.Errorf("%s: HTTP %d %s, want 401", name, resp.StatusCode, body)
		}
	}

	// parseDerivedToolRequest rejects whenever X-AGY-Local-Secret is present (even if valid) or secret is empty.
	reqWithSecret := httptest.NewRequest(http.MethodPost, "http://127.0.0.1:8787/v1/messages", nil)
	reqWithSecret.Header.Set("X-Api-Key", claudeKey)
	reqWithSecret.Header.Set(LocalSecretHeaderName, localSecret)
	if auth := parseDerivedToolRequest(reqWithSecret, localSecret); auth.surface != "" {
		t.Fatalf("expected empty derived auth when X-AGY-Local-Secret is present, got %+v", auth)
	}
	reqEmpty := httptest.NewRequest(http.MethodPost, "http://127.0.0.1:8787/v1/messages", nil)
	reqEmpty.Header.Set("X-Api-Key", deriveClaudeCodeKey(""))
	if auth := parseDerivedToolRequest(reqEmpty, ""); auth.surface != "" {
		t.Fatalf("expected empty derived auth for empty localSecret, got %+v", auth)
	}

	// CWD attribution via .<base64url(cwd)> suffix.
	repoDir := t.TempDir()
	writeTestFile(t, filepath.Join(repoDir, ".agy-project"), "project=platform-eng\nteam=core-ai\n")
	encodedCWD := base64.RawURLEncoding.EncodeToString([]byte(repoDir))
	seen = nil
	resp, body := callProxy(t, "POST", proxySrv.URL+"/v1/messages", `{}`, map[string]string{
		"X-Api-Key": claudeKey + "." + encodedCWD,
	})
	if resp.StatusCode != http.StatusOK || len(seen) != 1 {
		t.Fatalf("cwd request: HTTP %d %s", resp.StatusCode, body)
	}
	if got := seen[0].Header.Get("X-AGY-Project"); got != "platform-eng" {
		t.Fatalf("expected X-AGY-Project=platform-eng, got %q (headers=%v)", got, seen[0].Header)
	}
	if got := seen[0].Header.Get("X-AGY-Team-Id"); got != "core-ai" {
		t.Fatalf("expected X-AGY-Team-Id=core-ai, got %q (headers=%v)", got, seen[0].Header)
	}

	// Without CWD suffix, daemon's startup cwd attribution must NOT be applied.
	seen = nil
	resp, body = callProxy(t, "POST", proxySrv.URL+"/v1/messages", `{}`, map[string]string{
		"X-Api-Key": claudeKey,
	})
	if resp.StatusCode != http.StatusOK || len(seen) != 1 {
		t.Fatalf("no-cwd request: HTTP %d %s", resp.StatusCode, body)
	}
	if got := seen[0].Header.Get("X-AGY-Team-Id"); got != "" {
		t.Fatalf("unexpected team header without cwd suffix: %q", got)
	}
	if got := seen[0].Header.Get("X-AGY-Project"); got != "" {
		t.Fatalf("unexpected project header without cwd suffix: %q", got)
	}

	// With the valid X-AGY-Local-Secret header, the request is treated as a standard caller, not claude-code.
	seen = nil
	resp, _ = callProxy(t, "POST", proxySrv.URL+"/v1/messages", `{}`, map[string]string{
		"X-Api-Key":           claudeKey,
		LocalSecretHeaderName: localSecret,
	})
	if resp.StatusCode != http.StatusOK || len(seen) != 1 {
		t.Fatalf("with valid local secret: HTTP %d, seen=%d", resp.StatusCode, len(seen))
	}
	if seen[0].Header.Get("X-AGY-Client-Surface") == "claude-code" {
		t.Fatalf("with valid local secret: unexpected surface %q", seen[0].Header.Get("X-AGY-Client-Surface"))
	}
}

func TestProxyClaudeCodeRefusalsAndStreaming(t *testing.T) {
	var gzBuf bytes.Buffer
	gzw := gzip.NewWriter(&gzBuf)
	_, _ = gzw.Write([]byte(`{"error":{"message":"Bad field."}}`))
	_ = gzw.Close()
	oversized := `{"error":{"message":"Bad field."}}` + strings.Repeat(" ", maxRefusalBodySize+64)

	cases := map[string]struct {
		status     int
		headers    map[string]string
		body       string
		wantStatus int
		wantType   string
		wantMsg    string // empty means pass-through unchanged
	}{
		"budget": {
			429,
			map[string]string{"X-AGY-Block-Category": "budget", "X-AGY-Error-Code": "BUDGET_EXCEEDED"},
			`{"error":{"message":"You have used your daily budget."}}`,
			402, "rate_limit_error", "You have used your daily budget. " + problemAskForMore,
		},
		"claude code disabled": {
			403,
			nil,
			`{"error":{"message":"CLAUDE_CODE_DISABLED: Your admin has turned off Claude Code for company models."}}`,
			400, "invalid_request_error", "Your admin has turned off Claude Code for company models.",
		},
		"nested detail error": {
			403,
			nil,
			`{"detail":{"type":"error","error":{"message":"CLAUDE_CODE_DISABLED: off"}}}`,
			400, "invalid_request_error", problemClaudeCodeOff,
		},
		"nested detail message": {
			400,
			nil,
			`{"detail":{"message":"Unsupported parameter."}}`,
			400, "invalid_request_error", problemBadRequest + ": Unsupported parameter.",
		},
		"not approved tool": {
			403,
			nil,
			`{"error":{"message":"NON_ANTIGRAVITY_CLIENT_BLOCKED: no"}}`,
			400, "invalid_request_error", "Your company only allows approved tools for its models. Ask your admin about Claude Code.",
		},
		"too many tools": {
			400,
			nil,
			`{"error":{"code":"TOOL_SCHEMA_LIMIT_EXCEEDED"}}`,
			400, "invalid_request_error", "Claude Code has more tools switched on than your company allows. Turn some of them off in the chat.",
		},
		"blocked tool": {
			403,
			map[string]string{"X-AGY-Block-Category": "tool_policy"},
			`{"error":{"message":"TOOL_BLOCKED: bash"}}`,
			400, "invalid_request_error", "Your company has blocked a tool that Claude Code wants to use. Ask your admin about it.",
		},
		"SSE error pass-through": {
			400,
			map[string]string{"Content-Type": "text/event-stream; charset=utf-8"},
			"data: {\"error\":{\"message\":\"CLAUDE_CODE_DISABLED: off\"}}\n\n",
			400, "", "",
		},
		"guardrail block": {
			400,
			map[string]string{"X-AGY-Block-Category": "guardrail"},
			`{"error":{"message":"blocked"}}`,
			400, "invalid_request_error", problemPromptStopped,
		},
		"401 pass-through": {
			401, nil, `{"error":"stale token"}`, 401, "", "",
		},
		"retryable 429 pass-through": {
			429,
			map[string]string{"X-AGY-Block-Category": "rate_limit", "Retry-After": "3"},
			`{"error":{"message":"RATE_LIMIT_RPM: slow down"}}`,
			429, "", "",
		},
		"503 pass-through": {
			503, nil, `{"detail":"temporarily unavailable"}`, 503, "", "",
		},
		"oversized >64KiB pass-through": {
			400, nil, oversized, 400, "", "",
		},
		"compressed pass-through": {
			400, map[string]string{"Content-Encoding": "gzip"}, gzBuf.String(), 400, "", "",
		},
	}

	for name, tc := range cases {
		t.Run(name, func(t *testing.T) {
			tokens := map[string]bool{}
			proxySrv, localSecret := setupClaudeProxyFixture(t, func(w http.ResponseWriter, r *http.Request) {
				tokens[r.Header.Get("Authorization")] = true
				for k, v := range tc.headers {
					w.Header().Set(k, v)
				}
				w.WriteHeader(tc.status)
				_, _ = io.WriteString(w, tc.body)
			})
			req, err := http.NewRequest(http.MethodPost, proxySrv.URL+"/v1/messages", strings.NewReader(`{}`))
			if err != nil {
				t.Fatal(err)
			}
			req.Header.Set("X-Api-Key", deriveClaudeCodeKey(localSecret))
			client := &http.Client{Transport: &http.Transport{DisableCompression: true}}
			resp, err := client.Do(req)
			if err != nil {
				t.Fatal(err)
			}
			rawBody, err := io.ReadAll(resp.Body)
			_ = resp.Body.Close()
			if err != nil {
				t.Fatal(err)
			}
			body := string(rawBody)

			if resp.StatusCode != tc.wantStatus {
				t.Fatalf("HTTP %d %.200s, want %d", resp.StatusCode, body, tc.wantStatus)
			}
			if tc.wantMsg == "" {
				if body != tc.body {
					t.Fatalf("body modified (len %d vs %d)", len(body), len(tc.body))
				}
				if tc.headers["Retry-After"] != "" && resp.Header.Get("Retry-After") != tc.headers["Retry-After"] {
					t.Fatalf("Retry-After lost: %q", resp.Header.Get("Retry-After"))
				}
			} else {
				var env struct {
					Type  string `json:"type"`
					Error struct {
						Type    string `json:"type"`
						Message string `json:"message"`
					} `json:"error"`
				}
				if err := json.Unmarshal(rawBody, &env); err != nil {
					t.Fatalf("unmarshal %s: %v", body, err)
				}
				if env.Type != "error" || env.Error.Type != tc.wantType || env.Error.Message != tc.wantMsg {
					t.Fatalf("got %+v, want type=error errType=%q msg=%q", env, tc.wantType, tc.wantMsg)
				}
			}
			if tc.status == http.StatusUnauthorized {
				req2, _ := http.NewRequest(http.MethodPost, proxySrv.URL+"/v1/messages", strings.NewReader(`{}`))
				req2.Header.Set("X-Api-Key", deriveClaudeCodeKey(localSecret))
				resp2, err := client.Do(req2)
				if err != nil {
					t.Fatal(err)
				}
				_, _ = io.ReadAll(resp2.Body)
				_ = resp2.Body.Close()
				if len(tokens) != 2 {
					t.Fatalf("expected token refresh after 401, saw %d unique tokens", len(tokens))
				}
			}
		})
	}

	// Permanent broker refresh failure maps to HTTP 400 Anthropic error envelope.
	t.Run("permanent broker failure", func(t *testing.T) {
		broker := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.WriteHeader(http.StatusUnauthorized)
			_ = json.NewEncoder(w).Encode(map[string]string{"error": "revoked", "code": "DEVICE_REVOKED"})
		}))
		defer broker.Close()
		creds := makeTestStoredCreds(t, "http://127.0.0.1:1", broker.URL)
		tm, err := NewTokenManager(NewMemorySecretStore(creds), creds, broker.Client())
		if err != nil {
			t.Fatal(err)
		}
		proxySrv := httptest.NewServer(NewLoopbackProxy(tm, newUpstreamHTTPClient()))
		defer proxySrv.Close()
		resp, body := callProxy(t, "POST", proxySrv.URL+"/v1/messages", `{}`, map[string]string{
			"X-Api-Key": deriveClaudeCodeKey(creds.LocalSecret),
		})
		if resp.StatusCode != http.StatusBadRequest || !strings.Contains(body, `"type":"error"`) || !strings.Contains(body, `"invalid_request_error"`) || !strings.Contains(body, problemSignedOut) {
			t.Fatalf("HTTP %d %s", resp.StatusCode, body)
		}
	})

	// Verify SSE streams incrementally on POST /v1/messages.
	t.Run("SSE streaming", func(t *testing.T) {
		gotFirst := make(chan struct{})
		proxySrv, _, _, _, _, localSecret := setupTestProxyFixture(t, func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "text/event-stream")
			_, _ = io.WriteString(w, "event: content_block_delta\n")
			w.(http.Flusher).Flush()
			select {
			case <-gotFirst:
				_, _ = io.WriteString(w, "data: {\"text\":\"hi\"}\n")
			case <-time.After(5 * time.Second):
			}
		})
		req, _ := http.NewRequest(http.MethodPost, proxySrv.URL+"/v1/messages", strings.NewReader(`{}`))
		req.Header.Set("X-Api-Key", deriveClaudeCodeKey(localSecret))
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		reader := bufio.NewReader(resp.Body)
		if line, err := reader.ReadString('\n'); err != nil || line != "event: content_block_delta\n" {
			t.Fatalf("first line = %q, %v", line, err)
		}
		close(gotFirst)
		if line, err := reader.ReadString('\n'); err != nil || line != "data: {\"text\":\"hi\"}\n" {
			t.Fatalf("second line = %q, %v", line, err)
		}
	})
}

func TestClaudeCodeServiceEnvAndDoctorCheck(t *testing.T) {
	if !slices.Contains(serviceProxyEnvKeys, "CLAUDE_CONFIG_DIR") {
		t.Fatalf("serviceProxyEnvKeys missing CLAUDE_CONFIG_DIR: %v", serviceProxyEnvKeys)
	}
	prevGetenv := serviceGetenv
	defer func() { serviceGetenv = prevGetenv }()
	serviceGetenv = func(k string) string {
		if k == "CLAUDE_CONFIG_DIR" {
			return "/work/claude-cfg"
		}
		return ""
	}
	if got := collectServiceProxyEnvVars(); got["CLAUDE_CONFIG_DIR"] != "/work/claude-cfg" {
		t.Fatalf("collectServiceProxyEnvVars = %v", got)
	}

	m := newClaudeManager(t, nil)
	derivedKey := deriveClaudeCodeKey(claudeTestSecret)
	check := func(wantStatus, wantSub string) {
		t.Helper()
		got := doctorCheckClaudeCode(m)
		if got.ID != "claude_code" || got.Name != "Claude Code" {
			t.Fatalf("unexpected metadata: %+v", got)
		}
		if got.Status != wantStatus || !strings.Contains(got.Message, wantSub) {
			t.Fatalf("doctorCheckClaudeCode = %+v, want status=%s containing %q", got, wantStatus, wantSub)
		}
		if strings.Contains(got.Message, claudeTestSecret) || strings.Contains(got.Message, derivedKey) {
			t.Fatalf("doctorCheckClaudeCode leaked secret material: %+v", got)
		}
	}

	check(DoctorStatusPass, "Not configured")

	if _, err := m.SyncClaudeCodeConfig(claudeTestPort, claudeTestSecret, &BrokerClaudeCodeSettings{Enabled: true}); err != nil {
		t.Fatal(err)
	}
	check(DoctorStatusPass, "Ready")

	writeTestFile(t, defaultClaudeSettingsPath(m), `{"apiKeyHelper": "/other/helper"}`)
	check(DoctorStatusWarn, "Config skipped")

	writeTestFile(t, defaultClaudeSettingsPath(m), `{broken`)
	check(DoctorStatusWarn, "Config skipped")
}

func TestGatewayProblemClaudeCodeDisabled(t *testing.T) {
	refusal := readGatewayRefusal(http.StatusForbidden, http.Header{}, []byte(`{"error":{"message":"CLAUDE_CODE_DISABLED: Your admin has turned off Claude Code for company models."}}`))
	if got := refusal.finalReason(); got != "Your admin has turned off Claude Code for company models." {
		t.Fatalf("finalReason = %q", got)
	}
	nested := readGatewayRefusal(http.StatusForbidden, http.Header{}, []byte(`{"detail":{"type":"error","error":{"message":"CLAUDE_CODE_DISABLED: off"}}}`))
	if got := nested.finalReason(); got != problemClaudeCodeOff {
		t.Fatalf("nested detail finalReason = %q", got)
	}
	detailMsg := readGatewayRefusal(http.StatusBadRequest, http.Header{}, []byte(`{"detail":{"message":"Plain detail message"}}`))
	if got := detailMsg.finalReason(); got != problemBadRequest+": Plain detail message" {
		t.Fatalf("detail.message finalReason = %q", got)
	}
}
