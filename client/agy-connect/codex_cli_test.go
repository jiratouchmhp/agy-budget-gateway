package main

import (
	"bufio"
	"bytes"
	"compress/gzip"
	"context"
	"encoding/base64"
	"encoding/json"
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
	codexTestSecret = "0123456789abcdef"
	codexTestPort   = 8787
)

func newCodexManager(t *testing.T, env map[string]string) *ConfigManager {
	t.Helper()
	return &ConfigManager{
		HomeDir:       t.TempDir(),
		ShellProfiles: []string{filepath.Join(t.TempDir(), ".bashrc")},
		GOOS:          "linux",
		EnvLookup:     func(name string) string { return env[name] },
	}
}

func defaultCodexConfigPath(m *ConfigManager) string {
	return filepath.Join(m.HomeDir, ".codex", "config.toml")
}

func TestCodexKeyDerivationParity(t *testing.T) {
	// HMAC-SHA256("0123456789abcdef", "codex") lowercase hex
	const want = "15c62bc0f069680b41279638d28d710cc3871d221722e008d22c2b13f391d477"
	if got := deriveCodexKey(codexTestSecret); got != want {
		t.Fatalf("deriveCodexKey = %s, want %s", got, want)
	}
	if deriveCodexKey(codexTestSecret) == deriveClaudeCodeKey(codexTestSecret) {
		t.Fatal("codex and claude-code derived keys must differ")
	}
	if deriveCodexKey(codexTestSecret) == deriveCopilotCLIKey(codexTestSecret) {
		t.Fatal("codex and copilot-cli derived keys must differ")
	}
}

func TestCodexConfigPathResolution(t *testing.T) {
	absDir := t.TempDir()
	base := newCodexManager(t, nil)
	cases := map[string]struct {
		env  map[string]string
		want string
	}{
		"unset":         {nil, defaultCodexConfigPath(base)},
		"empty":         {map[string]string{"CODEX_HOME": ""}, defaultCodexConfigPath(base)},
		"whitespace":    {map[string]string{"CODEX_HOME": "   "}, defaultCodexConfigPath(base)},
		"relative":      {map[string]string{"CODEX_HOME": "./.codex-alt"}, defaultCodexConfigPath(base)},
		"relative bare": {map[string]string{"CODEX_HOME": "codex-alt"}, defaultCodexConfigPath(base)},
		"nul byte":      {map[string]string{"CODEX_HOME": absDir + "\x00bad"}, defaultCodexConfigPath(base)},
		"absolute":      {map[string]string{"CODEX_HOME": absDir}, filepath.Join(absDir, "config.toml")},
	}
	for name, tc := range cases {
		t.Run(name, func(t *testing.T) {
			m := &ConfigManager{HomeDir: base.HomeDir, EnvLookup: func(k string) string { return tc.env[k] }}
			if got := m.codexConfigPath(); got != tc.want {
				t.Fatalf("codexConfigPath = %q, want %q", got, tc.want)
			}
		})
	}
}

func TestCodexAuthCommandParityAndExecution(t *testing.T) {
	posixCmd, posixArgs, err := codexAuthCommandAndArgs("linux", "/Users/Ann O'Neil/.config/antigravity/codex.key")
	wantPosixArgs := []string{
		"-c",
		`printf '%s.%s\n' "$(cat "$1")" "$(printf '%s' "$(pwd)" | base64 | tr '+/' '-_' | tr -d '=\n')"`,
		"_",
		"/Users/Ann O'Neil/.config/antigravity/codex.key",
	}
	if err != nil || posixCmd != "/bin/sh" || !slices.Equal(posixArgs, wantPosixArgs) {
		t.Fatalf("POSIX auth = (%q, %#v, %v), want (/bin/sh, %#v, nil)", posixCmd, posixArgs, err, wantPosixArgs)
	}

	winKey := `C:\Users\Ann "O'Neil"\.config\antigravity\codex.key`
	winCmd, winArgs, err := codexAuthCommandAndArgs("windows", winKey)
	wantWinScript := `$k=(Get-Content -LiteralPath 'C:\Users\Ann "O''Neil"\.config\antigravity\codex.key' -Raw).Trim(); $b=[Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes((Get-Location).Path)).TrimEnd('=').Replace('+','-').Replace('/','_'); Write-Output ($k+'.'+$b)`
	wantWinArgs := []string{
		"-NoProfile",
		"-NonInteractive",
		"-Command",
		wantWinScript,
	}
	if err != nil || winCmd != "powershell.exe" || !slices.Equal(winArgs, wantWinArgs) {
		t.Fatalf("Windows auth = (%q, %#v, %v), want (powershell.exe, %#v, nil)", winCmd, winArgs, err, wantWinArgs)
	}

	// Reject NUL, CR, LF, and PowerShell Unicode single-quote delimiters on Windows.
	for _, bad := range []rune{'\x00', '\r', '\n', '\u2018', '\u2019', '\u201A', '\u201B'} {
		if _, _, err := codexAuthCommandAndArgs("windows", `C:\Users\Ann`+string(bad)+`s\codex.key`); err == nil {
			t.Fatalf("expected error for unsafe PowerShell keyPath rune %U", bad)
		}
	}

	// SyncCodexConfig returns skipped_invalid without touching disk when keyPath has U+2019 on Windows.
	badWinMgr := &ConfigManager{
		HomeDir: filepath.Join(t.TempDir(), "Ann\u2019s"),
		GOOS:    "windows",
	}
	badRes, err := badWinMgr.SyncCodexConfig(codexTestPort, codexTestSecret, &BrokerCodexSettings{Enabled: true}, []CodexModelInput{{ID: "m1"}})
	if err != nil || badRes.Status != CodexStatusSkippedInvalid {
		t.Fatalf("SyncCodexConfig unsafe Windows path = %+v, %v, want skipped_invalid", badRes, err)
	}
	if _, statErr := os.Stat(badWinMgr.HomeDir); !os.IsNotExist(statErr) {
		t.Fatalf("unsafe Windows sync should not create directory: %v", statErr)
	}

	// Verify TOML escaping and byte-for-byte parity anchor shared with codexCli.test.mjs.
	winBlockLines, err := buildCodexProviderBlock(8787, "windows", winKey)
	if err != nil {
		t.Fatalf("buildCodexProviderBlock: %v", err)
	}
	winBlock := strings.Join(winBlockLines, "\n")
	wantArgsLine := `args = ["-NoProfile", "-NonInteractive", "-Command", ` + tomlEscapeBasicString(wantWinScript) + `]`
	if !strings.Contains(winBlock, wantArgsLine) {
		t.Fatalf("Windows args line mismatch:\ngot:\n%s\nwant substring:\n%s", winBlock, wantArgsLine)
	}
	if strings.Contains(winBlock, `$args[0]`) {
		t.Fatalf("Windows provider block must not reference $args[0]:\n%s", winBlock)
	}
	if got := tomlEscapeBasicString("a\tb\nc\rd\be\ff\x01\x7f"); got != `"a\tb\nc\rd\be\ff\u0001\u007F"` {
		t.Fatalf("tomlEscapeBasicString = %s", got)
	}

	// Verify forbidden auth fields are never emitted.
	for _, forbidden := range []string{"requires_openai_auth", "env_key", "experimental_bearer_token"} {
		if strings.Contains(winBlock, forbidden) {
			t.Fatalf("provider block must omit %q:\n%s", forbidden, winBlock)
		}
	}

	if runtime.GOOS == "windows" {
		t.Skip("sh is unavailable on windows")
	}
	m := newCodexManager(t, nil)
	m.HomeDir = filepath.Join(m.HomeDir, "Ann O'Neil $HOME `x`")
	res, err := m.SyncCodexConfig(codexTestPort, codexTestSecret, &BrokerCodexSettings{Enabled: true}, nil)
	if err != nil || res.Status != CodexStatusReady {
		t.Fatalf("SyncCodexConfig = %+v, %v", res, err)
	}
	workDir := filepath.Join(t.TempDir(), "my project + ไทย")
	if err := os.MkdirAll(workDir, 0o755); err != nil {
		t.Fatal(err)
	}
	cmdName, cmdArgs, err := codexAuthCommandAndArgs("linux", m.CodexKeyPath())
	if err != nil {
		t.Fatal(err)
	}
	cmd := exec.Command(cmdName, cmdArgs...)
	cmd.Dir = workDir
	out, err := cmd.CombinedOutput()
	want := deriveCodexKey(codexTestSecret) + "." + base64.RawURLEncoding.EncodeToString([]byte(workDir))
	if err != nil || strings.TrimSpace(string(out)) != want {
		t.Fatalf("helper printed %q, want %q, err=%v", strings.TrimSpace(string(out)), want, err)
	}
}

func TestCodexSyncTOMLAndCatalogAndClearing(t *testing.T) {
	m := newCodexManager(t, nil)
	model := "gpt-5.2-codex"
	effort := "HIGH"
	models := []CodexModelInput{
		{
			ID:              "gpt-5.2-codex",
			Name:            "GPT 5.2 Codex",
			MaxInputTokens:  200000,
			MaxOutputTokens: 50000,
			EffortLevels:    []string{"low", "medium", "high", "xhigh"},
		},
		{
			ID:            "gemini-workhorse",
			DisplayName:   "Gemini Workhorse",
			ContextWindow: 1000000,
			EffortLevels:  []string{}, // explicit empty -> omit reasoning fields
		},
		{
			ID: "fallback-model",
			// nil EffortLevels -> default low/medium/high, 128000 context window
		},
	}

	res, err := m.SyncCodexConfig(codexTestPort, codexTestSecret, &BrokerCodexSettings{
		Enabled:         true,
		DefaultModelID:  &model,
		ReasoningEffort: &effort,
	}, models)
	if err != nil || !res.Changed || res.Status != CodexStatusReady {
		t.Fatalf("SyncCodexConfig = %+v, %v", res, err)
	}

	cfgPath := defaultCodexConfigPath(m)
	cfgText := mustRead(t, cfgPath)
	wantCatalog := m.CodexCatalogPath()
	for _, want := range []string{
		codexRootBegin,
		`model_provider = "company_gateway"`,
		`model = "gpt-5.2-codex"`,
		`model_reasoning_effort = "high"`,
		`model_catalog_json = ` + tomlEscapeBasicString(wantCatalog),
		codexRootEnd,
		codexProviderBegin,
		`[model_providers.company_gateway]`,
		`name = "AI Enterprise Gateway"`,
		`base_url = "http://127.0.0.1:8787/v1"`,
		`wire_api = "responses"`,
		`supports_websockets = false`,
		`http_headers = { "X-AGY-Client-Surface" = "codex" }`,
		`[model_providers.company_gateway.auth]`,
		`command = "/bin/sh"`,
		`timeout_ms = 5000`,
		`refresh_interval_ms = 60000`,
		codexProviderEnd,
	} {
		if !strings.Contains(cfgText, want) {
			t.Errorf("config.toml missing %q:\n%s", want, cfgText)
		}
	}
	for _, forbidden := range []string{"requires_openai_auth", "env_key", "experimental_bearer_token", codexTestSecret, deriveCodexKey(codexTestSecret)} {
		if strings.Contains(cfgText, forbidden) {
			t.Errorf("config.toml must not contain %q", forbidden)
		}
	}

	// Verify codex-models.json schema.
	catalogRaw := mustRead(t, wantCatalog)
	var catalog struct {
		Models []struct {
			Slug                     string `json:"slug"`
			DisplayName              string `json:"display_name"`
			Description              string `json:"description"`
			ContextWindow            int64  `json:"context_window"`
			DefaultReasoningLevel    string `json:"default_reasoning_level"`
			SupportedReasoningLevels []struct {
				Effort      string `json:"effort"`
				Description string `json:"description"`
			} `json:"supported_reasoning_levels"`
		} `json:"models"`
	}
	if err := json.Unmarshal([]byte(catalogRaw), &catalog); err != nil {
		t.Fatalf("unmarshal catalog: %v\n%s", err, catalogRaw)
	}
	if len(catalog.Models) != 3 {
		t.Fatalf("expected 3 catalog models, got %d", len(catalog.Models))
	}
	if catalog.Models[0].ContextWindow != 250000 || catalog.Models[0].DefaultReasoningLevel != "medium" || len(catalog.Models[0].SupportedReasoningLevels) != 4 {
		t.Fatalf("unexpected model[0]: %+v", catalog.Models[0])
	}
	if catalog.Models[0].SupportedReasoningLevels[3].Description != "Maximum reasoning depth for the hardest tasks" {
		t.Fatalf("unexpected xhigh description: %q", catalog.Models[0].SupportedReasoningLevels[3].Description)
	}
	if catalog.Models[1].ContextWindow != 1000000 || catalog.Models[1].DefaultReasoningLevel != "" || len(catalog.Models[1].SupportedReasoningLevels) != 0 {
		t.Fatalf("unexpected model[1] (explicit empty efforts): %+v", catalog.Models[1])
	}
	if catalog.Models[2].ContextWindow != 128000 || catalog.Models[2].DefaultReasoningLevel != "medium" || len(catalog.Models[2].SupportedReasoningLevels) != 3 {
		t.Fatalf("unexpected model[2] (default efforts): %+v", catalog.Models[2])
	}

	// Verify key and state files and never leak localSecret.
	if got := mustRead(t, m.CodexKeyPath()); got != deriveCodexKey(codexTestSecret)+"\n" {
		t.Fatalf("unexpected codex.key content")
	}
	stateText := mustRead(t, m.CodexStatePath())
	if strings.Contains(stateText, codexTestSecret) || strings.Contains(stateText, deriveCodexKey(codexTestSecret)) {
		t.Fatal("codex.json leaked secret material")
	}
	var stateMap map[string]any
	if err := json.Unmarshal([]byte(stateText), &stateMap); err != nil {
		t.Fatalf("unmarshal state: %v", err)
	}
	for _, k := range []string{"configPath", "catalogPath", "original", "managedRootKeys", "commentedLines"} {
		if _, ok := stateMap[k]; !ok {
			t.Errorf("state missing key %q: %s", k, stateText)
		}
	}

	// Idempotent re-sync reports Changed == false.
	res2, err := m.SyncCodexConfig(codexTestPort, codexTestSecret, &BrokerCodexSettings{
		Enabled:         true,
		DefaultModelID:  &model,
		ReasoningEffort: &effort,
	}, models)
	if err != nil || res2.Changed || res2.Status != CodexStatusReady {
		t.Fatalf("idempotent re-sync = %+v, %v", res2, err)
	}

	// Clearing models deletes codex-models.json and omits model_catalog_json; invalid effort is omitted.
	badEffort := "ultra"
	res3, err := m.SyncCodexConfig(codexTestPort, "rotated-secret", &BrokerCodexSettings{
		Enabled:         true,
		ReasoningEffort: &badEffort,
	}, nil)
	if err != nil || !res3.Changed || res3.Status != CodexStatusReady {
		t.Fatalf("clear optional sync = %+v, %v", res3, err)
	}
	wantGone(t, wantCatalog)
	cfgText3 := mustRead(t, cfgPath)
	for _, omitted := range []string{"model = ", "model_reasoning_effort = ", "model_catalog_json = "} {
		if strings.Contains(cfgText3, omitted) {
			t.Errorf("expected %q omitted:\n%s", omitted, cfgText3)
		}
	}
	if got := mustRead(t, m.CodexKeyPath()); got != deriveCodexKey("rotated-secret")+"\n" {
		t.Fatalf("codex.key not rotated")
	}

	// Validate generated TOML with python3 tomllib when available.
	if py, err := exec.LookPath("python3"); err == nil {
		check := exec.Command(py, "-c", "import sys, tomllib; d = tomllib.load(open(sys.argv[1], 'rb')); assert d['model_provider'] == 'company_gateway'; assert d['model_providers']['company_gateway']['wire_api'] == 'responses'; assert d['model_providers']['company_gateway']['supports_websockets'] is False; assert d['model_providers']['company_gateway']['auth']['command'] == '/bin/sh'", cfgPath)
		if out, err := check.CombinedOutput(); err != nil {
			t.Fatalf("python3 tomllib rejected generated config.toml: %v\n%s\n%s", err, out, cfgText3)
		}
	}
}

func TestCodexConflictsAndMalformedMarkers(t *testing.T) {
	conflicts := map[string]string{
		"unmanaged provider header":    "[model_providers.company_gateway]\nname = \"Mine\"\n",
		"unmanaged auth header":        "[model_providers.company_gateway.auth]\ncommand = \"/bin/true\"\n",
		"quoted provider header":       "[model_providers.\"company_gateway\"]\nname = \"Mine\"\n",
		"spaced array header":          "[[ model_providers . company_gateway ]]\nname = \"Mine\"\n",
		"dotted assignment":            "model_providers.company_gateway.base_url = \"https://example.com\"\n",
		"inline under model_providers": "[model_providers]\ncompany_gateway = { name = \"Mine\" }\n",
		"unclosed root begin":          codexRootBegin + "\nmodel_provider = \"company_gateway\"\n",
		"stray root end":               codexRootEnd + "\n",
		"unclosed provider begin":      codexProviderBegin + "\n[model_providers.company_gateway]\n",
		"mismatched begin/end":         codexRootBegin + "\n" + codexProviderEnd + "\n",
		"nested markers":               codexRootBegin + "\n" + codexProviderBegin + "\n" + codexProviderEnd + "\n" + codexRootEnd + "\n",
		"duplicate root block":         codexRootBegin + "\n" + codexRootEnd + "\n" + codexRootBegin + "\n" + codexRootEnd + "\n",
		"foreign header in root block": codexRootBegin + "\n[model_providers.company_gateway]\n" + codexRootEnd + "\n",
		"key after provider block":     codexProviderBegin + "\n[model_providers.company_gateway]\n[model_providers.company_gateway.auth]\n" + codexProviderEnd + "\nextra = \"x\"\n",
	}
	for name, content := range conflicts {
		t.Run(name, func(t *testing.T) {
			m := newCodexManager(t, nil)
			path := defaultCodexConfigPath(m)
			writeTestFile(t, path, content)
			res, err := m.SyncCodexConfig(codexTestPort, codexTestSecret, &BrokerCodexSettings{Enabled: true}, []CodexModelInput{{ID: "m1"}})
			if err != nil || res.Changed || res.Status != CodexStatusSkippedConflict {
				t.Fatalf("SyncCodexConfig = %+v, %v, want skipped_conflict", res, err)
			}
			if got := mustRead(t, path); got != content {
				t.Fatalf("config.toml was modified on conflict:\ngot:  %q\nwant: %q", got, content)
			}
			wantGone(t, m.CodexKeyPath(), m.CodexCatalogPath(), m.CodexStatePath())
			if info := m.InspectCodexConfig(); info.Status != CodexStatusSkippedConflict {
				t.Fatalf("InspectCodexConfig = %+v, want skipped_conflict", info)
			}
		})
	}

	// Commented header and header inside multiline string are NOT conflicts.
	t.Run("comment and multiline string not conflict", func(t *testing.T) {
		m := newCodexManager(t, nil)
		path := defaultCodexConfigPath(m)
		orig := "# [model_providers.company_gateway]\nnote = \"\"\"\n[model_providers.company_gateway]\nmodel = \"inside-string\"\n\"\"\"\nmodel = \"old-model\"\n"
		writeTestFile(t, path, orig)
		model := "gpt-5"
		res, err := m.SyncCodexConfig(codexTestPort, codexTestSecret, &BrokerCodexSettings{Enabled: true, DefaultModelID: &model}, nil)
		if err != nil || res.Status != CodexStatusReady {
			t.Fatalf("SyncCodexConfig = %+v, %v", res, err)
		}
		got := mustRead(t, path)
		if !strings.Contains(got, "\nmodel = \"inside-string\"\n") {
			t.Fatalf("multiline string content was altered:\n%s", got)
		}
		if !strings.Contains(got, "# agy-managed-prev: model = \"old-model\"\n") {
			t.Fatalf("root model assignment was not commented out:\n%s", got)
		}
		if removed, err := m.RemoveCodexConfig(); err != nil || !removed {
			t.Fatalf("RemoveCodexConfig = %v, %v", removed, err)
		}
		if restored := mustRead(t, path); restored != orig {
			t.Fatalf("not restored byte-for-byte:\ngot:  %q\nwant: %q", restored, orig)
		}
	})

	// Single quoted table key containing a literal dot is NOT a conflict.
	t.Run("quoted literal dot table header not conflict", func(t *testing.T) {
		m := newCodexManager(t, nil)
		path := defaultCodexConfigPath(m)
		orig := "[\"model_providers.company_gateway\"]\nname = \"LiteralDot\"\n"
		writeTestFile(t, path, orig)
		res, err := m.SyncCodexConfig(codexTestPort, codexTestSecret, &BrokerCodexSettings{Enabled: true}, nil)
		if err != nil || res.Status != CodexStatusReady {
			t.Fatalf("SyncCodexConfig = %+v, %v, want ready", res, err)
		}
		if removed, err := m.RemoveCodexConfig(); err != nil || !removed {
			t.Fatalf("RemoveCodexConfig = %v, %v", removed, err)
		}
		if got := mustRead(t, path); got != orig {
			t.Fatalf("not restored byte-for-byte:\ngot:  %q\nwant: %q", got, orig)
		}
	})

	// Multiline root assignments (""" and ''') have every line prefixed and restored cleanly.
	t.Run("multiline root assignments commented and restored", func(t *testing.T) {
		m := newCodexManager(t, nil)
		path := defaultCodexConfigPath(m)
		orig := "model = \"\"\"\no3-mini\n\"\"\"\nmodel_provider = '''\nopenai\n'''\napproval_policy = \"on-request\"\n"
		writeTestFile(t, path, orig)
		model := "gpt-5"
		res, err := m.SyncCodexConfig(codexTestPort, codexTestSecret, &BrokerCodexSettings{Enabled: true, DefaultModelID: &model}, nil)
		if err != nil || res.Status != CodexStatusReady {
			t.Fatalf("SyncCodexConfig = %+v, %v", res, err)
		}
		synced := mustRead(t, path)
		for _, want := range []string{
			"# agy-managed-prev: model = \"\"\"\n",
			"# agy-managed-prev: o3-mini\n",
			"# agy-managed-prev: \"\"\"\n",
			"# agy-managed-prev: model_provider = '''\n",
			"# agy-managed-prev: openai\n",
			"# agy-managed-prev: '''\n",
		} {
			if !strings.Contains(synced, want) {
				t.Fatalf("missing prefixed multiline line %q:\n%s", want, synced)
			}
		}
		if res2, err := m.SyncCodexConfig(codexTestPort, codexTestSecret, &BrokerCodexSettings{Enabled: true, DefaultModelID: &model}, nil); err != nil || res2.Changed {
			t.Fatalf("multiline re-sync not idempotent: %+v, %v", res2, err)
		}
		if removed, err := m.RemoveCodexConfig(); err != nil || !removed {
			t.Fatalf("RemoveCodexConfig = %v, %v", removed, err)
		}
		if got := mustRead(t, path); got != orig {
			t.Fatalf("multiline not restored byte-for-byte:\ngot:  %q\nwant: %q", got, orig)
		}
	})

	// Manual marker removal while codex.json still exists uncomments # agy-managed-prev: lines (respecting active keys).
	t.Run("manual marker deletion with state still uncomments prev lines", func(t *testing.T) {
		m := newCodexManager(t, nil)
		path := defaultCodexConfigPath(m)
		writeTestFile(t, path, "model = \"o3\"\nmodel_provider = \"openai\"\n")
		model := "gpt-5"
		if _, err := m.SyncCodexConfig(codexTestPort, codexTestSecret, &BrokerCodexSettings{Enabled: true, DefaultModelID: &model}, nil); err != nil {
			t.Fatal(err)
		}
		// Strip both managed blocks manually, leaving # agy-managed-prev: lines, and add an active model_provider.
		writeTestFile(t, path, "# agy-managed-prev: model = \"o3\"\n# agy-managed-prev: model_provider = \"openai\"\nmodel_provider = \"custom\"\n")
		if removed, err := m.RemoveCodexConfig(); err != nil || !removed {
			t.Fatalf("RemoveCodexConfig = %v, %v", removed, err)
		}
		want := "model = \"o3\"\nmodel_provider = \"custom\"\n"
		if got := mustRead(t, path); got != want {
			t.Fatalf("got %q, want %q", got, want)
		}
		wantGone(t, m.CodexStatePath())

		// Without state or markers, stray # agy-managed-prev: line is untouched.
		stray := "# agy-managed-prev: model = \"o3\"\n"
		writeTestFile(t, path, stray)
		if removed, err := m.RemoveCodexConfig(); err != nil || removed {
			t.Fatalf("RemoveCodexConfig stray = %v, %v, want false, nil", removed, err)
		}
		if got := mustRead(t, path); got != stray {
			t.Fatalf("stray file modified: got %q, want %q", got, stray)
		}
	})

	// Invalid UTF-8 is skipped without touching the file.
	t.Run("invalid utf8", func(t *testing.T) {
		m := newCodexManager(t, nil)
		path := defaultCodexConfigPath(m)
		bad := []byte{0xff, 0xfe, 'a', '\n'}
		if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, bad, 0o600); err != nil {
			t.Fatal(err)
		}
		res, err := m.SyncCodexConfig(codexTestPort, codexTestSecret, &BrokerCodexSettings{Enabled: true}, nil)
		if err != nil || res.Status != CodexStatusSkippedInvalid {
			t.Fatalf("SyncCodexConfig = %+v, %v", res, err)
		}
		raw, _ := os.ReadFile(path)
		if !bytes.Equal(raw, bad) {
			t.Fatal("invalid UTF-8 file was modified")
		}
		if info := m.InspectCodexConfig(); info.Status != CodexStatusSkippedInvalid {
			t.Fatalf("InspectCodexConfig = %+v, want skipped_invalid", info)
		}
	})
}

func TestCodexCommentSafeRestoreAndEdgeCases(t *testing.T) {
	// Preserves comments, other root keys, [profiles.*] tables (including profile-level model),
	// comments out & restores root managed keys, and restores CRLF byte-for-byte.
	t.Run("byte-for-byte restore with CRLF and comments", func(t *testing.T) {
		m := newCodexManager(t, nil)
		path := defaultCodexConfigPath(m)
		orig := "# Top comment\r\napproval_policy = \"on-request\"\r\nmodel_provider = \"openai\" # keep inline\r\nmodel = \"o3\"\r\nmodel_reasoning_effort = \"low\"\r\n\r\n[profiles.work]\r\nmodel = \"profile-model\"\r\n"
		writeTestFile(t, path, orig)

		model := "gpt-5"
		effort := "high"
		if _, err := m.SyncCodexConfig(codexTestPort, codexTestSecret, &BrokerCodexSettings{
			Enabled:         true,
			DefaultModelID:  &model,
			ReasoningEffort: &effort,
		}, nil); err != nil {
			t.Fatal(err)
		}
		synced := mustRead(t, path)
		if !strings.HasPrefix(synced, codexRootBegin+"\n") {
			t.Fatalf("root block not at top:\n%s", synced)
		}
		if !strings.HasSuffix(strings.TrimRight(synced, "\n"), codexProviderEnd) {
			t.Fatalf("provider block not at bottom:\n%s", synced)
		}
		if !strings.Contains(synced, "[profiles.work]\nmodel = \"profile-model\"\n") {
			t.Fatalf("profile-level model was altered:\n%s", synced)
		}
		if !strings.Contains(synced, "# agy-managed-prev: model_provider = \"openai\" # keep inline\n") {
			t.Fatalf("root model_provider not commented:\n%s", synced)
		}

		// Clearing effort restores the user's prior model_reasoning_effort while keeping model managed.
		if _, err := m.SyncCodexConfig(codexTestPort, codexTestSecret, &BrokerCodexSettings{
			Enabled:        true,
			DefaultModelID: &model,
		}, nil); err != nil {
			t.Fatal(err)
		}
		mid := mustRead(t, path)
		if !strings.Contains(mid, "\nmodel_reasoning_effort = \"low\"\n") {
			t.Fatalf("prior model_reasoning_effort not restored when unset:\n%s", mid)
		}

		// Full remove restores CRLF original byte-for-byte.
		removed, err := m.RemoveCodexConfig()
		if err != nil || !removed {
			t.Fatalf("RemoveCodexConfig = %v, %v", removed, err)
		}
		if got := mustRead(t, path); got != orig {
			t.Fatalf("not restored byte-for-byte:\ngot:  %q\nwant: %q", got, orig)
		}
		wantGone(t, m.CodexKeyPath(), m.CodexCatalogPath(), m.CodexStatePath())
	})

	// Preserves user edits made while signed in.
	t.Run("preserves user edits made while signed in", func(t *testing.T) {
		m := newCodexManager(t, nil)
		path := defaultCodexConfigPath(m)
		writeTestFile(t, path, "approval_policy = \"on-request\"\nmodel = \"old\"\n")
		model := "gpt-5"
		if _, err := m.SyncCodexConfig(codexTestPort, codexTestSecret, &BrokerCodexSettings{Enabled: true, DefaultModelID: &model}, nil); err != nil {
			t.Fatal(err)
		}
		edited := strings.Replace(mustRead(t, path), "approval_policy = \"on-request\"", "approval_policy = \"never\"\nsandbox_mode = \"read-only\"", 1)
		writeTestFile(t, path, edited)
		if removed, err := m.RemoveCodexConfig(); err != nil || !removed {
			t.Fatalf("RemoveCodexConfig = %v, %v", removed, err)
		}
		got := mustRead(t, path)
		if !strings.Contains(got, "approval_policy = \"never\"") || !strings.Contains(got, "sandbox_mode = \"read-only\"") || !strings.Contains(got, "\nmodel = \"old\"\n") {
			t.Fatalf("user edit or restored model lost:\n%s", got)
		}
		if strings.Contains(got, codexRootBegin) || strings.Contains(got, codexProviderBegin) {
			t.Fatalf("managed markers remained:\n%s", got)
		}
	})

	// Deletes empty config.toml and default ~/.codex dir when original was nil, and keeps custom CODEX_HOME dir.
	t.Run("delete empty default dir vs keep custom dir", func(t *testing.T) {
		m := newCodexManager(t, nil)
		if _, err := m.SyncCodexConfig(codexTestPort, codexTestSecret, &BrokerCodexSettings{Enabled: true}, []CodexModelInput{{ID: "m1"}}); err != nil {
			t.Fatal(err)
		}
		res, err := m.SyncCodexConfig(codexTestPort, codexTestSecret, &BrokerCodexSettings{Enabled: false}, nil)
		if err != nil || !res.Changed || res.Status != CodexStatusNotConfigured {
			t.Fatalf("disable sync = %+v, %v", res, err)
		}
		wantGone(t, filepath.Join(m.HomeDir, ".codex"), m.CodexKeyPath(), m.CodexCatalogPath(), m.CodexStatePath())

		customDir := filepath.Join(t.TempDir(), "custom-codex")
		mc := newCodexManager(t, map[string]string{"CODEX_HOME": customDir})
		if _, err := mc.SyncCodexConfig(codexTestPort, codexTestSecret, &BrokerCodexSettings{Enabled: true}, nil); err != nil {
			t.Fatal(err)
		}
		// Inspect and remove still honor state.ConfigPath even after CODEX_HOME is cleared.
		mc.EnvLookup = func(string) string { return "" }
		if info := mc.InspectCodexConfig(); info.Status != CodexStatusReady || info.ConfigPath != filepath.Join(customDir, "config.toml") {
			t.Fatalf("InspectCodexConfig after env clear = %+v", info)
		}
		if removed, err := mc.RemoveCodexConfig(); err != nil || !removed {
			t.Fatalf("RemoveCodexConfig custom = %v, %v", removed, err)
		}
		wantGone(t, filepath.Join(customDir, "config.toml"))
		if _, err := os.Stat(customDir); err != nil {
			t.Fatalf("custom CODEX_HOME dir should remain: %v", err)
		}
	})

	// Missing-state recovery strips markers and restores commented lines cleanly.
	t.Run("missing state recovery", func(t *testing.T) {
		m := newCodexManager(t, nil)
		path := defaultCodexConfigPath(m)
		orig := "model = \"prior\"\n[profiles.a]\nx = 1\n"
		writeTestFile(t, path, orig)
		model := "gpt-5"
		if _, err := m.SyncCodexConfig(codexTestPort, codexTestSecret, &BrokerCodexSettings{Enabled: true, DefaultModelID: &model}, nil); err != nil {
			t.Fatal(err)
		}
		if err := os.Remove(m.CodexStatePath()); err != nil {
			t.Fatal(err)
		}
		if removed, err := m.RemoveCodexConfig(); err != nil || !removed {
			t.Fatalf("RemoveCodexConfig without state = %v, %v", removed, err)
		}
		if got := mustRead(t, path); got != orig {
			t.Fatalf("missing-state restore:\ngot:  %q\nwant: %q", got, orig)
		}

		// Missing state with no prior file deletes config.toml and ~/.codex.
		mEmpty := newCodexManager(t, nil)
		if _, err := mEmpty.SyncCodexConfig(codexTestPort, codexTestSecret, &BrokerCodexSettings{Enabled: true}, nil); err != nil {
			t.Fatal(err)
		}
		_ = os.Remove(mEmpty.CodexStatePath())
		if removed, err := mEmpty.RemoveCodexConfig(); err != nil || !removed {
			t.Fatalf("RemoveCodexConfig empty without state = %v, %v", removed, err)
		}
		wantGone(t, filepath.Join(mEmpty.HomeDir, ".codex"))
	})

	// Invalid port or empty secret triggers removal.
	t.Run("invalid port or empty secret removes", func(t *testing.T) {
		for _, tc := range []struct {
			port   int
			secret string
		}{
			{0, codexTestSecret},
			{-1, codexTestSecret},
			{70000, codexTestSecret},
			{codexTestPort, ""},
		} {
			m := newCodexManager(t, nil)
			if _, err := m.SyncCodexConfig(codexTestPort, codexTestSecret, &BrokerCodexSettings{Enabled: true}, nil); err != nil {
				t.Fatal(err)
			}
			res, err := m.SyncCodexConfig(tc.port, tc.secret, &BrokerCodexSettings{Enabled: true}, nil)
			if err != nil || res.Status != CodexStatusNotConfigured || !res.Changed {
				t.Fatalf("SyncCodexConfig(%d, %q) = %+v, %v", tc.port, tc.secret, res, err)
			}
			wantGone(t, defaultCodexConfigPath(m), m.CodexKeyPath(), m.CodexStatePath())
		}
	})
}

func TestCodexPermissionsAndSymlinks(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX permissions and symlink creation require elevated privileges on Windows")
	}
	m := newCodexManager(t, nil)
	if _, err := m.SyncCodexConfig(codexTestPort, codexTestSecret, &BrokerCodexSettings{Enabled: true}, []CodexModelInput{{ID: "m1"}}); err != nil {
		t.Fatal(err)
	}
	for _, p := range []string{defaultCodexConfigPath(m), m.CodexKeyPath(), m.CodexCatalogPath(), m.CodexStatePath()} {
		info, err := os.Stat(p)
		if err != nil {
			t.Fatalf("stat %s: %v", p, err)
		}
		if info.Mode().Perm() != 0o600 {
			t.Errorf("%s mode = %o, want 0600", p, info.Mode().Perm())
		}
	}

	// Symlink-preserving write and mode preservation.
	ms := newCodexManager(t, nil)
	realDir := t.TempDir()
	realFile := filepath.Join(realDir, "dotfiles-codex.toml")
	writeTestFile(t, realFile, "approval_policy = \"on-request\"\n")
	if err := os.Chmod(realFile, 0o644); err != nil {
		t.Fatal(err)
	}
	linkPath := defaultCodexConfigPath(ms)
	if err := os.MkdirAll(filepath.Dir(linkPath), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(realFile, linkPath); err != nil {
		t.Fatal(err)
	}
	if _, err := ms.SyncCodexConfig(codexTestPort, codexTestSecret, &BrokerCodexSettings{Enabled: true}, nil); err != nil {
		t.Fatal(err)
	}
	if fi, err := os.Lstat(linkPath); err != nil || fi.Mode()&os.ModeSymlink == 0 {
		t.Fatalf("symlink was replaced: %v", err)
	}
	if fi, err := os.Stat(realFile); err != nil || fi.Mode().Perm() != 0o644 {
		t.Fatalf("target mode = %o, want 0644 (err=%v)", fi.Mode().Perm(), err)
	}
	if removed, err := ms.RemoveCodexConfig(); err != nil || !removed {
		t.Fatalf("RemoveCodexConfig = %v, %v", removed, err)
	}
	if got := mustRead(t, realFile); got != "approval_policy = \"on-request\"\n" {
		t.Fatalf("symlink target not restored: %q", got)
	}
}

func TestCodexRevertRefreshAndSessionLeaseTakeover(t *testing.T) {
	m := newCodexManager(t, nil)
	if err := m.ApplyConfig(ApplyConfigOptions{Port: codexTestPort, LocalSecret: codexTestSecret}); err != nil {
		t.Fatal(err)
	}
	if _, err := m.SyncCodexConfig(codexTestPort, codexTestSecret, &BrokerCodexSettings{Enabled: true}, []CodexModelInput{{ID: "m1"}}); err != nil {
		t.Fatal(err)
	}
	res, err := m.Revert()
	if err != nil || !res.RemovedCodex {
		t.Fatalf("Revert = %+v, %v", res, err)
	}
	wantGone(t, defaultCodexConfigPath(m), m.CodexKeyPath(), m.CodexCatalogPath(), m.CodexStatePath())

	modelToken := "gpt-5-token"
	modelUsage := "gpt-5-usage"
	var modelsStatus atomic.Int32
	modelsStatus.Store(http.StatusOK)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/agy-broker/token":
			_ = json.NewEncoder(w).Encode(TokenRefreshResponse{
				DeviceID:     "dev-cx-1",
				AccessToken:  makeFakeBrokerJWT(time.Now().Add(time.Hour), 1),
				RefreshToken: "rt-next",
				ExpiresIn:    3600,
				CodexSettings: &BrokerCodexSettings{
					Enabled:        true,
					DefaultModelID: &modelToken,
				},
			})
		case "/agy-broker/me/usage":
			resp := sampleBrokerPersonalUsage()
			resp.SyncedAt = time.Now().UTC().Format(time.RFC3339)
			resp.CodexSettings = &BrokerCodexSettings{
				Enabled:        true,
				DefaultModelID: &modelUsage,
			}
			_ = json.NewEncoder(w).Encode(resp)
		case "/v1/models":
			if st := int(modelsStatus.Load()); st != http.StatusOK {
				w.WriteHeader(st)
				_, _ = io.WriteString(w, `{"error":{"code":"CODEX_DISABLED","message":"CODEX_DISABLED: off"}}`)
				return
			}
			_, _ = io.WriteString(w, `{"data":[{"id":"gpt-5-usage","display_name":"GPT 5 Usage","context_window":250000,"effort_levels":["low","high"]}]}`)
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	creds := makeTestStoredCreds(t, srv.URL, srv.URL+"/agy-broker")
	creds.DeviceID = "dev-cx-1"
	creds.LocalSecret = codexTestSecret
	store := NewMemorySecretStore(creds)
	tm, err := NewTokenManager(store, creds, srv.Client())
	if err != nil {
		t.Fatal(err)
	}
	mc := newCodexManager(t, nil)
	if err := mc.ApplyConfig(ApplyConfigOptions{Port: codexTestPort, LocalSecret: codexTestSecret}); err != nil {
		t.Fatal(err)
	}
	var logBuf bytes.Buffer
	cxSync := newCodexSync(mc, tm, srv.Client(), codexTestPort, &logBuf)
	tm.SetCodexSettingsHandler(cxSync.sync)

	if _, err := tm.GetToken(context.Background()); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(mustRead(t, defaultCodexConfigPath(mc)), `model = "gpt-5-token"`) {
		t.Fatalf("expected /token model synced:\n%s", mustRead(t, defaultCodexConfigPath(mc)))
	}
	saved, _ := store.Load()
	if saved.CodexSettings == nil || !saved.CodexSettings.Enabled {
		t.Fatalf("expected CodexSettings persisted on credentials: %+v", saved.CodexSettings)
	}

	proxy := NewLoopbackProxy(tm, srv.Client())
	if err := proxy.Usage().RefreshNow(context.Background()); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(mustRead(t, defaultCodexConfigPath(mc)), `model = "gpt-5-usage"`) {
		t.Fatalf("expected /me/usage model synced:\n%s", mustRead(t, defaultCodexConfigPath(mc)))
	}

	// refreshModels fetches /v1/models and writes codex-models.json.
	cxSync.refreshModels(context.Background())
	if !strings.Contains(mustRead(t, mc.CodexCatalogPath()), `"slug": "gpt-5-usage"`) {
		t.Fatalf("expected codex-models.json populated:\n%s", mustRead(t, mc.CodexCatalogPath()))
	}

	// Session-lease takeover via vscode-routing.json prevents daemon from overwriting or deleting config.
	writeTestFile(t, filepath.Join(mc.AntigravityConfigDir(), "vscode-routing.json"), `{"changedAt":1}`)
	if !isCodexOwnedByAnotherSession(mc, creds) {
		t.Fatal("expected takeover detected via vscode-routing.json")
	}
	tm.SetCodexSettings(&BrokerCodexSettings{Enabled: false})
	if !strings.Contains(mustRead(t, defaultCodexConfigPath(mc)), `model = "gpt-5-usage"`) {
		t.Fatal("daemon overwrote Codex config after extension takeover")
	}

	// Takeover via rotated localSecret in config.json.
	_ = os.Remove(filepath.Join(mc.AntigravityConfigDir(), "vscode-routing.json"))
	if err := mc.ApplyConfig(ApplyConfigOptions{Port: 8788, LocalSecret: "other-session-secret"}); err != nil {
		t.Fatal(err)
	}
	if !isCodexOwnedByAnotherSession(mc, creds) {
		t.Fatal("expected takeover detected via localSecret mismatch")
	}
	cxSync.sync(&BrokerCodexSettings{Enabled: false})
	if _, err := os.Stat(defaultCodexConfigPath(mc)); err != nil {
		t.Fatal("daemon removed Codex config owned by another session")
	}
}

func TestProxyCodexAuthRoutesWebSocketAndAttribution(t *testing.T) {
	var seen []*http.Request
	proxySrv, localSecret := setupClaudeProxyFixture(t, func(w http.ResponseWriter, r *http.Request) {
		seen = append(seen, r)
		_, _ = w.Write([]byte(`{"ok":true}`))
	})
	codexKey := deriveCodexKey(localSecret)
	claudeKey := deriveClaudeCodeKey(localSecret)
	copilotKey := deriveCopilotCLIKey(localSecret)

	// Allowed routes and surface resolution (codex-cli vs codex-vscode).
	uaCases := []struct {
		ua          string
		wantSurface string
	}{
		{"codex_cli_rs/0.30.0", "codex-cli"},
		{"openai-codex/1.0", "codex-cli"},
		{"", "codex-cli"},
		{"codex_vscode/0.4.0", "codex-vscode"},
		{"Mozilla/5.0 Codex-VSCode/1.2", "codex-vscode"},
	}
	for _, tc := range uaCases {
		for _, route := range []string{"POST /v1/responses", "GET /v1/models"} {
			method, path, _ := strings.Cut(route, " ")
			seen = nil
			resp, body := callProxy(t, method, proxySrv.URL+path, `{}`, map[string]string{
				"Authorization":        "Bearer " + codexKey,
				"X-AGY-Client-Surface": "spoofed-surface",
				"Accept-Encoding":      "gzip, br",
				"Api-Key":              "leak-azure",
				"X-Api-Key":            "leak-anthropic",
				"X-LiteLLM-API-Key":    "leak-litellm",
				"X-Client-Session-Id":  "cx-sess-42",
				"User-Agent":           tc.ua,
			})
			if resp.StatusCode != http.StatusOK || len(seen) != 1 {
				t.Fatalf("ua=%q %s: HTTP %d %s (seen=%d)", tc.ua, route, resp.StatusCode, body, len(seen))
			}
			sent := seen[0].Header
			if got := sent.Values("X-AGY-Client-Surface"); !slices.Equal(got, []string{tc.wantSurface}) {
				t.Errorf("ua=%q %s: surface = %v, want %q", tc.ua, route, got, tc.wantSurface)
			}
			if got := sent.Get("X-AGY-Conversation-Id"); got != "cx-sess-42" {
				t.Errorf("X-AGY-Conversation-Id = %q, want cx-sess-42", got)
			}
			for _, stripped := range []string{"Api-Key", "X-Api-Key", "X-LiteLLM-API-Key", "Accept-Encoding"} {
				if sent.Get(stripped) != "" {
					t.Errorf("%s leaked upstream: %q", stripped, sent.Get(stripped))
				}
			}
			if got := sent.Get("Authorization"); !strings.HasPrefix(got, "Bearer "+BrokerTokenPrefix) || strings.Contains(got, codexKey) {
				t.Errorf("unexpected upstream Authorization %q", got)
			}
			if sent.Get("DPoP") == "" {
				t.Error("missing upstream DPoP proof")
			}
		}
	}

	// WebSocket upgrade rejected with HTTP 426 JSON on both GET and POST /v1/responses.
	seen = nil
	for _, method := range []string{"GET", "POST"} {
		resp, body := callProxy(t, method, proxySrv.URL+"/v1/responses", ``, map[string]string{
			"Authorization": "Bearer " + codexKey,
			"Upgrade":       "WebSocket",
		})
		if resp.StatusCode != http.StatusUpgradeRequired || resp.Header.Get("Cache-Control") != "no-store" || !strings.Contains(body, `"websocket_not_supported"`) {
			t.Errorf("WS %s /v1/responses: HTTP %d cc=%q %s, want 426 no-store JSON", method, resp.StatusCode, resp.Header.Get("Cache-Control"), body)
		}
	}
	// Codex derived-key WS upgrade to /responses (outside allowlist) returns 403.
	if resp, body := callProxy(t, "GET", proxySrv.URL+"/responses", ``, map[string]string{
		"Authorization": "Bearer " + codexKey,
		"Upgrade":       "websocket",
	}); resp.StatusCode != http.StatusForbidden {
		t.Errorf("WS GET /responses with codex key: HTTP %d %s, want 403", resp.StatusCode, body)
	}
	// Valid X-AGY-Local-Secret WS upgrade on /v1/responses and /responses returns 426 + no-store.
	for _, p := range []string{"/v1/responses", "/responses"} {
		resp, body := callProxy(t, "GET", proxySrv.URL+p, ``, map[string]string{
			LocalSecretHeaderName: localSecret,
			"Upgrade":             "websocket",
		})
		if resp.StatusCode != http.StatusUpgradeRequired || resp.Header.Get("Cache-Control") != "no-store" || !strings.Contains(body, `"websocket_not_supported"`) {
			t.Errorf("WS GET %s with local secret: HTTP %d cc=%q %s, want 426 no-store JSON", p, resp.StatusCode, resp.Header.Get("Cache-Control"), body)
		}
	}
	// Invalid X-AGY-Local-Secret WS upgrade returns 401.
	if resp, body := callProxy(t, "GET", proxySrv.URL+"/v1/responses", ``, map[string]string{
		LocalSecretHeaderName: "wrong",
		"Upgrade":             "websocket",
	}); resp.StatusCode != http.StatusUnauthorized {
		t.Errorf("WS GET /v1/responses with wrong secret: HTTP %d %s, want 401", resp.StatusCode, body)
	}
	if len(seen) != 0 {
		t.Fatalf("WebSocket requests reached upstream: %d", len(seen))
	}

	// Disallowed routes return HTTP 403 and never reach upstream.
	disallowed := []string{
		"GET /healthz",
		"GET /_agy_connect/health",
		"GET /_agy_connect/usage",
		"POST /_agy_connect/topup",
		"GET /v1/responses",
		"DELETE /v1/responses",
		"PUT /v1/responses",
		"GET /v1/responses/resp_123",
		"POST /v1/responses/resp_123",
		"POST /responses",
		"POST /v1/chat/completions",
		"POST /v1/messages",
		"GET /v1/models/gpt-5",
	}
	seen = nil
	for _, route := range disallowed {
		method, path, _ := strings.Cut(route, " ")
		resp, body := callProxy(t, method, proxySrv.URL+path, `{}`, map[string]string{
			"Authorization": "Bearer " + codexKey,
		})
		if resp.StatusCode != http.StatusForbidden {
			t.Errorf("disallowed %s: HTTP %d %s, want 403", route, resp.StatusCode, body)
		}
	}
	if len(seen) != 0 {
		t.Fatalf("%d disallowed calls reached upstream", len(seen))
	}

	// Invalid auth: X-Api-Key not accepted for Codex; wrong keys; X-AGY-Local-Secret presence.
	unauthorized := map[string]map[string]string{
		"codex key in x-api-key":   {"X-Api-Key": codexKey},
		"wrong bearer":             {"Authorization": "Bearer " + strings.Repeat("b", 64)},
		"local secret as bearer":   {"Authorization": "Bearer " + localSecret},
		"copilot key on responses": {"Authorization": "Bearer " + copilotKey},
		"with wrong local secret":  {"Authorization": "Bearer " + codexKey, LocalSecretHeaderName: "wrong"},
		"with empty local secret":  {"Authorization": "Bearer " + codexKey, LocalSecretHeaderName: ""},
	}
	for name, hdrs := range unauthorized {
		resp, body := callProxy(t, "POST", proxySrv.URL+"/v1/responses", `{}`, hdrs)
		if resp.StatusCode != http.StatusUnauthorized {
			t.Errorf("%s: HTTP %d %s, want 401", name, resp.StatusCode, body)
		}
	}
	// Claude key on /v1/responses gets 403 from Claude Code's route allowlist.
	if resp, body := callProxy(t, "POST", proxySrv.URL+"/v1/responses", `{}`, map[string]string{"Authorization": "Bearer " + claudeKey}); resp.StatusCode != http.StatusForbidden {
		t.Errorf("claude key on responses: HTTP %d %s, want 403", resp.StatusCode, body)
	}

	// parseDerivedToolRequest rejects whenever X-AGY-Local-Secret is present (even if valid) or secret is empty.
	reqWithSecret := httptest.NewRequest(http.MethodPost, "http://127.0.0.1:8787/v1/responses", nil)
	reqWithSecret.Header.Set("Authorization", "Bearer "+codexKey)
	reqWithSecret.Header.Set(LocalSecretHeaderName, localSecret)
	if auth := parseDerivedToolRequest(reqWithSecret, localSecret); auth.surface != "" {
		t.Fatalf("expected empty derived auth when X-AGY-Local-Secret is present, got %+v", auth)
	}
	reqEmpty := httptest.NewRequest(http.MethodPost, "http://127.0.0.1:8787/v1/responses", nil)
	reqEmpty.Header.Set("Authorization", "Bearer "+deriveCodexKey(""))
	if auth := parseDerivedToolRequest(reqEmpty, ""); auth.surface != "" {
		t.Fatalf("expected empty derived auth for empty localSecret, got %+v", auth)
	}

	// Isolated CWD attribution via .<base64url(cwd)> suffix.
	repoDir := t.TempDir()
	writeTestFile(t, filepath.Join(repoDir, ".agy-project"), "project=codex-proj\nteam=platform-team\n")
	encodedCWD := base64.RawURLEncoding.EncodeToString([]byte(repoDir))
	seen = nil
	resp, body := callProxy(t, "POST", proxySrv.URL+"/v1/responses", `{}`, map[string]string{
		"Authorization": "Bearer " + codexKey + "." + encodedCWD,
	})
	if resp.StatusCode != http.StatusOK || len(seen) != 1 {
		t.Fatalf("cwd request: HTTP %d %s", resp.StatusCode, body)
	}
	if got := seen[0].Header.Get("X-AGY-Project"); got != "codex-proj" {
		t.Fatalf("X-AGY-Project = %q, want codex-proj", got)
	}
	if got := seen[0].Header.Get("X-AGY-Team-Id"); got != "platform-team" {
		t.Fatalf("X-AGY-Team-Id = %q, want platform-team", got)
	}
}

func TestProxyCodexRefusalsAndStreaming(t *testing.T) {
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
		wantCode   string
		wantMsg    string // empty means pass-through unchanged
	}{
		"budget": {
			429,
			map[string]string{"X-AGY-Block-Category": "budget", "X-AGY-Error-Code": "BUDGET_EXCEEDED"},
			`{"error":{"message":"You have used your daily budget."}}`,
			402, "rate_limit_error", "BUDGET_EXCEEDED", "You have used your daily budget. " + problemAskForMore,
		},
		"codex disabled": {
			403,
			map[string]string{"X-AGY-Error-Code": "CODEX_DISABLED"},
			`{"error":{"message":"CODEX_DISABLED: Your admin has turned off Codex for company models."}}`,
			400, "invalid_request_error", "CODEX_DISABLED", problemCodexOff,
		},
		"codex disabled prefix only": {
			403,
			nil,
			`{"error":{"message":"CODEX_DISABLED: Your admin has turned off Codex for company models."}}`,
			400, "invalid_request_error", "CODEX_DISABLED", problemCodexOff,
		},
		"lowercase header code normalized": {
			403,
			map[string]string{"X-AGY-Error-Code": "codex_disabled"},
			`{"error":{"message":"denied"}}`,
			400, "invalid_request_error", "CODEX_DISABLED", problemCodexOff,
		},
		"budget without error code": {
			429,
			map[string]string{"X-AGY-Block-Category": "budget"},
			`{"error":{"message":"You have used your daily budget."}}`,
			402, "rate_limit_error", "budget_exceeded", "You have used your daily budget. " + problemAskForMore,
		},
		"category fallback": {
			403,
			map[string]string{"X-AGY-Block-Category": "model_policy"},
			`{"error":{"message":"Model not allowed"}}`,
			400, "invalid_request_error", "model_policy", problemWrongModel,
		},
		"policy fallback": {
			403,
			nil,
			`{"error":{"message":"Forbidden"}}`,
			400, "invalid_request_error", "policy", problemNoAccess,
		},
		"not approved tool": {
			403,
			nil,
			`{"error":{"message":"NON_ANTIGRAVITY_CLIENT_BLOCKED: no"}}`,
			400, "invalid_request_error", "NON_ANTIGRAVITY_CLIENT_BLOCKED", "Your company only allows approved tools for its models. Ask your admin about Codex.",
		},
		"too many tools": {
			400,
			nil,
			`{"error":{"code":"TOOL_SCHEMA_LIMIT_EXCEEDED"}}`,
			400, "invalid_request_error", "TOOL_SCHEMA_LIMIT_EXCEEDED", "Codex has more tools switched on than your company allows. Turn some of them off in the chat.",
		},
		"blocked tool": {
			403,
			map[string]string{"X-AGY-Block-Category": "tool_policy"},
			`{"error":{"message":"TOOL_BLOCKED: shell"}}`,
			400, "invalid_request_error", "TOOL_BLOCKED", "Your company has blocked a tool that Codex wants to use. Ask your admin about it.",
		},
		"SSE error pass-through": {
			400,
			map[string]string{"Content-Type": "text/event-stream; charset=utf-8"},
			"data: {\"error\":{\"message\":\"CODEX_DISABLED: off\"}}\n\n",
			400, "", "", "",
		},
		"401 pass-through": {
			401, nil, `{"error":"stale token"}`, 401, "", "", "",
		},
		"retryable 429 pass-through": {
			429,
			map[string]string{"X-AGY-Block-Category": "rate_limit", "Retry-After": "4"},
			`{"error":{"message":"RATE_LIMIT_RPM: slow down"}}`,
			429, "", "", "",
		},
		"503 pass-through": {
			503, nil, `{"detail":"temporarily unavailable"}`, 503, "", "", "",
		},
		"oversized >64KiB pass-through": {
			400, nil, oversized, 400, "", "", "",
		},
		"compressed pass-through": {
			400, map[string]string{"Content-Encoding": "gzip"}, gzBuf.String(), 400, "", "", "",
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
			req, _ := http.NewRequest(http.MethodPost, proxySrv.URL+"/v1/responses", strings.NewReader(`{}`))
			req.Header.Set("Authorization", "Bearer "+deriveCodexKey(localSecret))
			client := &http.Client{Transport: &http.Transport{DisableCompression: true}}
			resp, err := client.Do(req)
			if err != nil {
				t.Fatal(err)
			}
			rawBody, _ := io.ReadAll(resp.Body)
			_ = resp.Body.Close()
			body := string(rawBody)

			if resp.StatusCode != tc.wantStatus {
				t.Fatalf("HTTP %d %.200s, want %d", resp.StatusCode, body, tc.wantStatus)
			}
			if tc.wantMsg == "" {
				if body != tc.body {
					t.Fatalf("body modified (len %d vs %d)", len(body), len(tc.body))
				}
			} else {
				var env struct {
					Error struct {
						Message string `json:"message"`
						Type    string `json:"type"`
						Code    string `json:"code"`
					} `json:"error"`
				}
				if err := json.Unmarshal(rawBody, &env); err != nil {
					t.Fatalf("unmarshal %s: %v", body, err)
				}
				if env.Error.Message != tc.wantMsg || env.Error.Type != tc.wantType || env.Error.Code != tc.wantCode {
					t.Fatalf("got %+v, want msg=%q type=%q code=%q", env.Error, tc.wantMsg, tc.wantType, tc.wantCode)
				}
			}
			if tc.status == http.StatusUnauthorized {
				req2, _ := http.NewRequest(http.MethodPost, proxySrv.URL+"/v1/responses", strings.NewReader(`{}`))
				req2.Header.Set("Authorization", "Bearer "+deriveCodexKey(localSecret))
				resp2, err := client.Do(req2)
				if err != nil {
					t.Fatal(err)
				}
				_, _ = io.ReadAll(resp2.Body)
				_ = resp2.Body.Close()
				if len(tokens) != 2 {
					t.Fatalf("expected token refresh after 401, saw %d tokens", len(tokens))
				}
			}
		})
	}
}

func TestProxyCodexDowngradeNoticeSSE(t *testing.T) {
	const wantNotice = "Your budget is nearly used up, so gpt-5-mini answers.\n\n"
	var mode atomic.Value
	mode.Store("tool-only")

	proxySrv, localSecret := setupClaudeProxyFixture(t, func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/event-stream; charset=utf-8")
		w.Header().Set("X-AGY-Budget-Action", "DOWNGRADED")
		w.Header().Set("X-AGY-Served-Model", "gpt-5-mini")
		w.WriteHeader(http.StatusOK)
		switch mode.Load().(string) {
		case "tool-only":
			_, _ = io.WriteString(w, "event: response.function_call_arguments.delta\ndata: {\"type\":\"response.function_call_arguments.delta\",\"delta\":\"{\\\"x\\\":1}\"}\n\n")
			_, _ = io.WriteString(w, "event: response.completed\ndata: {\"type\":\"response.completed\",\"response\":{\"status\":\"completed\"}}\n\n")
		case "text":
			_, _ = io.WriteString(w, "event: response.output_text.delta\ndata: {\"type\":\"response.output_text.delta\",\"item_id\":\"msg_1\",\"output_index\":0,\"content_index\":0,\"delta\":\"\"}\n\n")
			_, _ = io.WriteString(w, "event: response.output_text.delta\ndata: {\"type\":\"response.output_text.delta\",\"item_id\":\"msg_1\",\"output_index\":0,\"content_index\":0,\"delta\":\"Hello \"}\n\n")
			_, _ = io.WriteString(w, "event: response.output_text.delta\ndata: {\"type\":\"response.output_text.delta\",\"item_id\":\"msg_1\",\"output_index\":0,\"content_index\":0,\"delta\":\"world\"}\n\n")
		case "blocked":
			_, _ = io.WriteString(w, "event: response.failed\ndata: {\"type\":\"response.failed\",\"response\":{\"error\":{\"code\":\"MODEL_ARMOR_RESPONSE_BLOCKED\",\"message\":\"blocked\"}}}\n\n")
			_, _ = io.WriteString(w, "event: response.output_text.delta\ndata: {\"type\":\"response.output_text.delta\",\"delta\":\"trailing\"}\n\n")
		case "blocked-lowercase":
			_, _ = io.WriteString(w, "event: response.failed\ndata: {\"type\":\"response.failed\",\"response\":{\"error\":{\"code\":\"model_armor_response_blocked\",\"message\":\"blocked\"}}}\n\n")
			_, _ = io.WriteString(w, "event: response.output_text.delta\ndata: {\"type\":\"response.output_text.delta\",\"delta\":\"trailing\"}\n\n")
		case "interleaved-meta":
			_, _ = io.WriteString(w, "event: response.output_text.delta\nid: 7\n: keepalive\nretry: 1000\ndata: {\"type\":\"response.output_text.delta\",\"item_id\":\"msg_2\",\"delta\":\"AfterMeta\"}\n\n")
		case "literal-blocked":
			_, _ = io.WriteString(w, "event: response.output_text.delta\ndata: {\"type\":\"response.output_text.delta\",\"delta\":\"Error MODEL_ARMOR_RESPONSE_BLOCKED explained.\"}\n\n")
		}
	})

	auth := "Bearer " + deriveCodexKey(localSecret)
	reqBody := `{"model":"gpt-5","input":"hi"}`
	collectDeltas := func(body string) []string {
		var deltas []string
		sc := bufio.NewScanner(strings.NewReader(body))
		for sc.Scan() {
			line := sc.Text()
			if !strings.HasPrefix(line, "data: ") {
				continue
			}
			var ev struct {
				Type  string `json:"type"`
				Delta string `json:"delta"`
			}
			if json.Unmarshal([]byte(strings.TrimPrefix(line, "data: ")), &ev) == nil && ev.Type == "response.output_text.delta" {
				deltas = append(deltas, ev.Delta)
			}
		}
		return deltas
	}

	// 1. Tool-call-only stream must NOT emit the notice or consume the once-per-conversation slot.
	resp, body := callProxy(t, "POST", proxySrv.URL+"/v1/responses", reqBody, map[string]string{
		"Authorization":       auth,
		"X-Client-Session-Id": "conv-1",
	})
	if resp.StatusCode != http.StatusOK || strings.Contains(body, "Your budget is nearly used up") {
		t.Fatalf("tool-only stream got notice unexpectedly: HTTP %d\n%s", resp.StatusCode, body)
	}

	// 2. First text stream in conv-1 emits notice strictly before first non-empty delta (skipping empty delta).
	mode.Store("text")
	resp, body = callProxy(t, "POST", proxySrv.URL+"/v1/responses", reqBody, map[string]string{
		"Authorization":       auth,
		"X-Client-Session-Id": "conv-1",
	})
	deltas := collectDeltas(body)
	if !slices.Equal(deltas, []string{"", wantNotice, "Hello ", "world"}) {
		t.Fatalf("first text deltas = %#v\nbody:\n%s", deltas, body)
	}

	// 3. Second text stream in conv-1 must NOT emit the notice again.
	_, body = callProxy(t, "POST", proxySrv.URL+"/v1/responses", reqBody, map[string]string{
		"Authorization":       auth,
		"X-Client-Session-Id": "conv-1",
	})
	if deltas2 := collectDeltas(body); !slices.Equal(deltas2, []string{"", "Hello ", "world"}) {
		t.Fatalf("second text deltas in same conversation = %#v", deltas2)
	}

	// 4. Without conversation ID, no notice is emitted.
	_, body = callProxy(t, "POST", proxySrv.URL+"/v1/responses", reqBody, map[string]string{
		"Authorization": auth,
	})
	if strings.Contains(body, "Your budget is nearly used up") {
		t.Fatalf("notice emitted without conversation ID:\n%s", body)
	}

	// 5. Blocked stream must NOT emit notice.
	mode.Store("blocked")
	_, body = callProxy(t, "POST", proxySrv.URL+"/v1/responses", reqBody, map[string]string{
		"Authorization":       auth,
		"X-Client-Session-Id": "conv-blocked",
	})
	if strings.Contains(body, "Your budget is nearly used up") {
		t.Fatalf("notice emitted on blocked stream:\n%s", body)
	}

	// 6. Lowercase model_armor_response_blocked code must also suppress notice.
	mode.Store("blocked-lowercase")
	_, body = callProxy(t, "POST", proxySrv.URL+"/v1/responses", reqBody, map[string]string{
		"Authorization":       auth,
		"X-Client-Session-Id": "conv-blocked-lower",
	})
	if strings.Contains(body, "Your budget is nearly used up") {
		t.Fatalf("notice emitted on lowercase-blocked stream:\n%s", body)
	}

	// 7. id:, comment, and retry: lines between event: and data: stay attached to their event (not split by notice).
	mode.Store("interleaved-meta")
	_, body = callProxy(t, "POST", proxySrv.URL+"/v1/responses", reqBody, map[string]string{
		"Authorization":       auth,
		"X-Client-Session-Id": "conv-meta",
	})
	wantOriginalFrame := "event: response.output_text.delta\nid: 7\n: keepalive\nretry: 1000\ndata: {\"type\":\"response.output_text.delta\",\"item_id\":\"msg_2\",\"delta\":\"AfterMeta\"}\n\n"
	if !strings.HasSuffix(body, wantOriginalFrame) {
		t.Fatalf("interleaved SSE frame was split by downgrade notice:\n%s", body)
	}
	if !strings.HasPrefix(body, "event: response.output_text.delta\ndata: ") || !strings.Contains(body, "Your budget is nearly used up") {
		t.Fatalf("expected complete notice event before interleaved frame:\n%s", body)
	}

	// 8. Literal mention of MODEL_ARMOR_RESPONSE_BLOCKED in delta text IS emitted normally with notice.
	mode.Store("literal-blocked")
	_, body = callProxy(t, "POST", proxySrv.URL+"/v1/responses", reqBody, map[string]string{
		"Authorization":       auth,
		"X-Client-Session-Id": "conv-literal",
	})
	if deltasLit := collectDeltas(body); !slices.Equal(deltasLit, []string{wantNotice, "Error MODEL_ARMOR_RESPONSE_BLOCKED explained."}) {
		t.Fatalf("literal-blocked deltas = %#v", deltasLit)
	}
}

func TestCodexServiceEnvDoctorAndGatewayProblem(t *testing.T) {
	if !slices.Contains(serviceProxyEnvKeys, "CODEX_HOME") {
		t.Fatalf("serviceProxyEnvKeys missing CODEX_HOME: %v", serviceProxyEnvKeys)
	}
	prevGetenv := serviceGetenv
	defer func() { serviceGetenv = prevGetenv }()
	serviceGetenv = func(k string) string {
		if k == "CODEX_HOME" {
			return "/work/codex-cfg"
		}
		return ""
	}
	if got := collectServiceProxyEnvVars(); got["CODEX_HOME"] != "/work/codex-cfg" {
		t.Fatalf("collectServiceProxyEnvVars = %v", got)
	}

	m := newCodexManager(t, nil)
	derivedKey := deriveCodexKey(codexTestSecret)
	check := func(wantStatus, wantSub string) {
		t.Helper()
		got := doctorCheckCodex(m)
		if got.ID != "codex" || got.Name != "Codex" {
			t.Fatalf("unexpected metadata: %+v", got)
		}
		if got.Status != wantStatus || !strings.Contains(got.Message, wantSub) {
			t.Fatalf("doctorCheckCodex = %+v, want status=%s containing %q", got, wantStatus, wantSub)
		}
		if strings.Contains(got.Message, codexTestSecret) || strings.Contains(got.Message, derivedKey) {
			t.Fatalf("doctorCheckCodex leaked secret material: %+v", got)
		}
	}

	check(DoctorStatusPass, "Not configured")

	if _, err := m.SyncCodexConfig(codexTestPort, codexTestSecret, &BrokerCodexSettings{Enabled: true}, nil); err != nil {
		t.Fatal(err)
	}
	check(DoctorStatusPass, "Ready")

	writeTestFile(t, defaultCodexConfigPath(m), "[model_providers.company_gateway]\nname = \"Other\"\n")
	check(DoctorStatusWarn, "Config skipped")

	if err := os.WriteFile(defaultCodexConfigPath(m), []byte{0xff, 0xfe}, 0o600); err != nil {
		t.Fatal(err)
	}
	check(DoctorStatusWarn, "Config skipped")

	refusal := readGatewayRefusal(http.StatusForbidden, http.Header{}, []byte(`{"error":{"message":"CODEX_DISABLED: off"}}`))
	if got := refusal.finalReason(); got != problemCodexOff {
		t.Fatalf("finalReason = %q, want %q", got, problemCodexOff)
	}
}

func TestCodexVersionAndCrossProcessParity(t *testing.T) {
	if Version != "1.9.0" {
		t.Fatalf("Version = %q, want 1.9.0", Version)
	}
	// Verify permanent broker refresh failure maps to OpenAI 400 error envelope for Codex.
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
	resp, body := callProxy(t, "POST", proxySrv.URL+"/v1/responses", `{}`, map[string]string{
		"Authorization": "Bearer " + deriveCodexKey(creds.LocalSecret),
	})
	if resp.StatusCode != http.StatusBadRequest || !strings.Contains(body, `"invalid_request_error"`) || !strings.Contains(body, `"DEVICE_REVOKED"`) || !strings.Contains(body, problemSignedOut) {
		t.Fatalf("permanent broker refusal = HTTP %d %s", resp.StatusCode, body)
	}
}
