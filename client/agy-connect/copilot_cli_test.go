package main

import (
	"bufio"
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"
)

const (
	copilotTestSecret = "0123456789abcdef"
	copilotTestPort   = 8787
	copilotTestList   = `{"object": "list", "data": [
		{"id": "gemini-4-neon", "display_name": "Gemini 4 Neon", "context_window": 1048576, "max_output_tokens": 65536,
		 "supports_images": true, "supports_tools": true, "effort_levels": ["low", "medium", "high", "xhigh"]},
		{"id": "claude-sonnet", "display_name": "Claude & Co", "context_window": 200000, "max_output_tokens": 64000,
		 "supports_images": false, "supports_tools": true, "effort_levels": ["high"]}
	]}`
)

var copilotTestIDs = []string{"company-gateway/gemini-4-neon", "company-gateway/claude-sonnet"}

func newCopilotManager(t *testing.T, env map[string]string) *ConfigManager {
	t.Helper()
	return &ConfigManager{
		HomeDir:       t.TempDir(),
		ShellProfiles: []string{filepath.Join(t.TempDir(), ".bashrc")},
		GOOS:          "linux",
		EnvLookup:     func(name string) string { return env[name] },
	}
}

func copilotTestModels(t *testing.T) []copilotModel {
	t.Helper()
	models, err := parseCopilotModels([]byte(copilotTestList))
	if err != nil {
		t.Fatal(err)
	}
	return models
}

func addTestModels(t *testing.T, m *ConfigManager) {
	t.Helper()
	changed, err := m.AddCopilotCLI(copilotTestPort, copilotTestSecret, copilotTestModels(t))
	if err != nil || !changed {
		t.Fatalf("AddCopilotCLI = %v, %v, want a change", changed, err)
	}
}

func writeTestFile(t *testing.T, path, content string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(content), 0o644); err != nil {
		t.Fatal(err)
	}
}

func mustRead(t *testing.T, path string) string {
	t.Helper()
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	return string(raw)
}

func wantGone(t *testing.T, paths ...string) {
	t.Helper()
	for _, path := range paths {
		if _, err := os.Lstat(path); !errors.Is(err, os.ErrNotExist) {
			t.Errorf("%s is still there", path)
		}
	}
}

func defaultProvidersPath(m *ConfigManager) string {
	return filepath.Join(m.HomeDir, ".copilot", "providers.json")
}

func entryNames(t *testing.T, text string) (providers, models []string) {
	t.Helper()
	var content struct {
		Providers []struct{ Name string }
		Models    []struct{ ID, Provider string }
	}
	if err := json.Unmarshal([]byte(text), &content); err != nil {
		t.Fatal(err)
	}
	for _, provider := range content.Providers {
		providers = append(providers, provider.Name)
	}
	for _, model := range content.Models {
		models = append(models, model.Provider+"/"+model.ID)
	}
	return providers, models
}

func TestCopilotCLIKeyIsTheSameInBothClients(t *testing.T) {
	// printf 'copilot-cli' | openssl dgst -sha256 -hmac 0123456789abcdef
	const want = "a260ae63e65e56845a5ed9777ae0883792651c91cc0013b4d13333c158f3c260"
	if got := deriveCopilotCLIKey(copilotTestSecret); got != want {
		t.Fatalf("deriveCopilotCLIKey = %s, want %s", got, want)
	}
}

func TestCopilotKeyCommand(t *testing.T) {
	cases := []struct{ goos, path, want string }{
		{
			"linux",
			"/home/me/k",
			`sh -c 'printf "%s.%s\n" "$(cat "$1")" "$(printf "%s" "$(pwd)" | base64 | tr "+/" "-_" | tr -d "=\n")"' _ '/home/me/k'`,
		},
		{
			"darwin",
			"/Users/Ann O'Neil/k",
			`sh -c 'printf "%s.%s\n" "$(cat "$1")" "$(printf "%s" "$(pwd)" | base64 | tr "+/" "-_" | tr -d "=\n")"' _ '/Users/Ann O'\''Neil/k'`,
		},
		{
			"windows",
			`C:\Users\Ann O'Neil\k`,
			`powershell -NoProfile -NonInteractive -Command "$k=(Get-Content -LiteralPath 'C:\Users\Ann O''Neil\k' -Raw).Trim(); $b=[Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes((Get-Location).Path)).TrimEnd('=').Replace('+','-').Replace('/','_'); Write-Output ($k+'.'+$b)"`,
		},
	}
	for _, tc := range cases {
		if got := copilotKeyCommand(tc.goos, tc.path); got != tc.want {
			t.Errorf("copilotKeyCommand(%s, %s) = %s, want %s", tc.goos, tc.path, got, tc.want)
		}
	}

	if runtime.GOOS == "windows" {
		t.Skip("there is no sh")
	}
	m := newCopilotManager(t, nil)
	m.HomeDir = filepath.Join(m.HomeDir, "Ann O'Neil $HOME `x`")
	addTestModels(t, m)
	workDir := filepath.Join(t.TempDir(), "my project + ไทย")
	if err := os.MkdirAll(workDir, 0o755); err != nil {
		t.Fatal(err)
	}
	command := copilotKeyCommand(m.GOOS, m.CopilotCLIKeyPath())
	cmd := exec.Command("sh", "-c", command)
	cmd.Dir = workDir
	out, err := cmd.CombinedOutput()
	want := deriveCopilotCLIKey(copilotTestSecret) + "." + base64.RawURLEncoding.EncodeToString([]byte(workDir))
	if err != nil || strings.TrimSpace(string(out)) != want {
		t.Fatalf("%s printed %q, want %q, err=%v", command, strings.TrimSpace(string(out)), want, err)
	}
}

func TestCopilotProvidersPath(t *testing.T) {
	root := t.TempDir()
	home := newCopilotManager(t, nil)
	cases := map[string]struct {
		env  map[string]string
		want string
	}{
		"nothing set":     {nil, defaultProvidersPath(home)},
		"another folder":  {map[string]string{"COPILOT_HOME": root}, filepath.Join(root, "providers.json")},
		"relative folder": {map[string]string{"COPILOT_HOME": "copilot"}, defaultProvidersPath(home)},
		"another file": {
			map[string]string{"COPILOT_HOME": root, "COPILOT_PROVIDERS_CONFIG": filepath.Join(root, "x", "mine.json")},
			filepath.Join(root, "x", "mine.json"),
		},
		"relative file": {
			map[string]string{"COPILOT_HOME": root, "COPILOT_PROVIDERS_CONFIG": "./mine.json"},
			filepath.Join(root, "providers.json"),
		},
	}
	for name, tc := range cases {
		t.Run(name, func(t *testing.T) {
			m := &ConfigManager{HomeDir: home.HomeDir, EnvLookup: func(key string) string { return tc.env[key] }}
			if got := m.copilotProvidersPath(); got != tc.want {
				t.Fatalf("copilotProvidersPath = %s, want %s", got, tc.want)
			}
		})
	}
}

func TestParseCopilotModels(t *testing.T) {
	cases := map[string]struct{ sent, want string }{
		"an older Gateway sends only the ID": {
			`{"id": " m "}`,
			`{"id":"m","name":"m","provider":"company-gateway","maxPromptTokens":119808,"maxContextWindowTokens":128000,` +
				`"capabilities":{"supports":{"vision":false,"toolCalls":true}}}`,
		},
		"the answer gets half of the context at most": {
			`{"id": "m", "display_name": "M", "context_window": 1000, "max_output_tokens": 900, "supports_images": true}`,
			`{"id":"m","name":"M","provider":"company-gateway","maxPromptTokens":500,"maxContextWindowTokens":1000,` +
				`"capabilities":{"supports":{"vision":true,"toolCalls":true}}}`,
		},
		"levels keep the order of the Gateway": {
			`{"id": "m", "effort_levels": ["max", "low", "turbo", 3]}`,
			`{"id":"m","name":"m","provider":"company-gateway","maxPromptTokens":119808,"maxContextWindowTokens":128000,` +
				`"capabilities":{"supports":{"vision":false,"toolCalls":true,"reasoning_effort":["max","low"]}}}`,
		},
		"one level is no choice": {
			`{"id": "m", "effort_levels": ["high"]}`,
			`{"id":"m","name":"m","provider":"company-gateway","maxPromptTokens":119808,"maxContextWindowTokens":128000,` +
				`"capabilities":{"supports":{"vision":false,"toolCalls":true}}}`,
		},
		"strange values count as missing": {
			`{"id": "m", "display_name": 7, "context_window": "9", "max_output_tokens": -1, "supports_images": "yes", "effort_levels": "low"}`,
			`{"id":"m","name":"m","provider":"company-gateway","maxPromptTokens":119808,"maxContextWindowTokens":128000,` +
				`"capabilities":{"supports":{"vision":false,"toolCalls":true}}}`,
		},
		"half a token does not exist": {
			`{"id": "m", "context_window": 9000.5, "max_output_tokens": 100.5}`,
			`{"id":"m","name":"m","provider":"company-gateway","maxPromptTokens":119808,"maxContextWindowTokens":128000,` +
				`"capabilities":{"supports":{"vision":false,"toolCalls":true}}}`,
		},
		"no tools": {`{"id": "m", "supports_tools": false}`, ""},
		"no ID":    {`{"display_name": "M"}`, ""},
	}
	for name, tc := range cases {
		t.Run(name, func(t *testing.T) {
			models, err := parseCopilotModels([]byte(`{"data": ["odd", ` + tc.sent + `]}`))
			if err != nil {
				t.Fatal(err)
			}
			got := ""
			for _, model := range models {
				got += string(plainJSON(model))
			}
			if got != tc.want {
				t.Fatalf("got  %s\nwant %s", got, tc.want)
			}
		})
	}
	for _, body := range []string{"", "<html>Sign in to the guest network</html>", "[]", "{}", `{"data": null}`, `{"data": {}}`} {
		if models, err := parseCopilotModels([]byte(body)); err == nil {
			t.Errorf("%q is not a list, got %v", body, models)
		}
	}
	if models, err := parseCopilotModels([]byte(`{"data": []}`)); err != nil || len(models) != 0 {
		t.Errorf("an empty list: %v, %v", models, err)
	}
}

func TestAddCopilotCLIWritesTheWholeEntry(t *testing.T) {
	m := newCopilotManager(t, nil)
	addTestModels(t, m)

	want := `{
  "providers": [
    {
      "name": "company-gateway",
      "type": "openai",
      "baseUrl": "http://127.0.0.1:8787/v1",
      "apiKeyCommand": ` + string(plainJSON(copilotKeyCommand(m.GOOS, m.CopilotCLIKeyPath()))) + `,
      "headers": {
        "X-AGY-Client-Surface": "copilot-cli"
      }
    }
  ],
  "models": [
    {
      "id": "gemini-4-neon",
      "name": "Gemini 4 Neon",
      "provider": "company-gateway",
      "maxPromptTokens": 983040,
      "maxContextWindowTokens": 1048576,
      "capabilities": {
        "supports": {
          "vision": true,
          "toolCalls": true,
          "reasoning_effort": [
            "low",
            "medium",
            "high",
            "xhigh"
          ]
        }
      }
    },
    {
      "id": "claude-sonnet",
      "name": "Claude & Co",
      "provider": "company-gateway",
      "maxPromptTokens": 136000,
      "maxContextWindowTokens": 200000,
      "capabilities": {
        "supports": {
          "vision": false,
          "toolCalls": true
        }
      }
    }
  ]
}
`
	path := defaultProvidersPath(m)
	if runtime.GOOS != "windows" {
		if got := mustRead(t, path); got != want {
			t.Fatalf("providers.json:\n%s\nwant:\n%s", got, want)
		}
	}
	if got := mustRead(t, m.CopilotCLIKeyPath()); got != deriveCopilotCLIKey(copilotTestSecret)+"\n" {
		t.Fatalf("key file: %q", got)
	}
	var state map[string]any
	if err := json.Unmarshal([]byte(mustRead(t, m.CopilotCLIStatePath())), &state); err != nil {
		t.Fatal(err)
	}
	if original, ok := state["original"]; len(state) != 2 || state["providersPath"] != path || !ok || original != nil {
		t.Fatalf("state file: %v", state)
	}
	if strings.Contains(mustRead(t, path)+mustRead(t, m.CopilotCLIStatePath()), copilotTestSecret) {
		t.Fatal("the local secret is in a file")
	}
}

func TestAddCopilotCLIKeepsWhatIsNotOurs(t *testing.T) {
	originals := map[string]*string{
		"no file": nil, "empty file": ptr(""), "blank file": ptr(" \n"), "null arrays": ptr(`{"providers":null,"models":null}`),
	}
	for name, original := range originals {
		t.Run(name, func(t *testing.T) {
			m := newCopilotManager(t, nil)
			path := defaultProvidersPath(m)
			if original != nil {
				writeTestFile(t, path, *original)
			}
			addTestModels(t, m)
			providers, models := entryNames(t, mustRead(t, path))
			if !slices.Equal(providers, []string{"company-gateway"}) || !slices.Equal(models, copilotTestIDs) {
				t.Fatalf("providers %v, models %v", providers, models)
			}
			var state copilotCLIState
			if err := json.Unmarshal([]byte(mustRead(t, m.CopilotCLIStatePath())), &state); err != nil {
				t.Fatal(err)
			}
			if (state.Original == nil) != (original == nil) || (original != nil && *state.Original != *original) {
				t.Fatalf("saved original %v, want %v", state.Original, original)
			}
		})
	}
	t.Run("other entries", func(t *testing.T) {
		m := newCopilotManager(t, nil)
		path := defaultProvidersPath(m)
		writeTestFile(t, path, `{"$schema": "x", "models": [{"id": "m1", "provider": "mine", "cost": 1.50}, "odd"], "note": "a < b \u0026 c",
			"providers": [{"name": "mine", "type": "azure"}, {"name": "second"}], "big": 12345678901234567890}`)
		addTestModels(t, m)
		content := mustRead(t, path)
		at := -1
		for _, part := range []string{
			`"$schema": "x"`, `"models": [`, `"cost": 1.50`, `"odd"`, `"id": "gemini-4-neon"`, `"id": "claude-sonnet"`,
			`"note": "a < b \u0026 c"`, `"providers": [`, `"name": "mine"`, `"name": "second"`, `"name": "company-gateway"`,
			`"big": 12345678901234567890`,
		} {
			next := strings.Index(content, part)
			if next <= at {
				t.Fatalf("%s is missing or in another place:\n%s", part, content)
			}
			at = next
		}
	})
}

func ptr(text string) *string { return &text }

func TestAddCopilotCLIWritesOnlyChanges(t *testing.T) {
	m := newCopilotManager(t, nil)
	path := defaultProvidersPath(m)
	writeTestFile(t, path, `{"providers": [{"name": "mine"}]}`)
	addTestModels(t, m)
	files := []string{path, m.CopilotCLIKeyPath(), m.CopilotCLIStatePath()}
	old := time.Now().Add(-time.Hour).Truncate(time.Second)
	touched := func() (names []string) {
		for _, file := range files {
			info, err := os.Stat(file)
			if err != nil {
				t.Fatal(err)
			}
			if !info.ModTime().Equal(old) {
				names = append(names, filepath.Base(file))
			}
			if err := os.Chtimes(file, old, old); err != nil {
				t.Fatal(err)
			}
		}
		return names
	}
	touched()

	models := copilotTestModels(t)
	steps := []struct {
		name   string
		port   int
		secret string
		models []copilotModel
		want   []string
	}{
		{"nothing new", copilotTestPort, copilotTestSecret, models, nil},
		{"another port", 9999, copilotTestSecret, models, []string{"providers.json"}},
		{"another secret", 9999, "new-secret", models, []string{"copilot-cli.key"}},
		{"an admin took a model away", 9999, "new-secret", models[1:], []string{"providers.json"}},
		{"nothing new again", 9999, "new-secret", models[1:], nil},
	}
	for _, step := range steps {
		changed, err := m.AddCopilotCLI(step.port, step.secret, step.models)
		if err != nil || changed != slices.Contains(step.want, "providers.json") {
			t.Fatalf("%s: AddCopilotCLI = %v, %v", step.name, changed, err)
		}
		if got := touched(); !slices.Equal(got, step.want) {
			t.Fatalf("%s: wrote %v, want %v", step.name, got, step.want)
		}
	}

	if !strings.Contains(mustRead(t, path), `"http://127.0.0.1:9999/v1"`) {
		t.Fatal("the new port is missing")
	}
	if got := mustRead(t, m.CopilotCLIKeyPath()); got != deriveCopilotCLIKey("new-secret")+"\n" {
		t.Fatalf("key file: %q", got)
	}
	if _, left := entryNames(t, mustRead(t, path)); !slices.Equal(left, []string{"company-gateway/claude-sonnet"}) {
		t.Fatalf("models %v", left)
	}

	// Layout and the order of keys do not matter
	var compact bytes.Buffer
	if err := json.Compact(&compact, []byte(mustRead(t, path))); err != nil {
		t.Fatal(err)
	}
	reordered := strings.Replace(compact.String(), `"name":"company-gateway","type":"openai"`, `"type":"openai","name":"company-gateway"`, 1)
	writeTestFile(t, path, reordered)
	if changed, err := m.AddCopilotCLI(9999, "new-secret", models[1:]); changed || err != nil || mustRead(t, path) != reordered {
		t.Fatalf("a file with the same meaning was written again: %v, %v", changed, err)
	}

	if changed, err := m.AddCopilotCLI(9999, "new-secret", nil); !changed || err != nil {
		t.Fatalf("without models: %v, %v", changed, err)
	}
	if got := mustRead(t, path); got != `{"providers": [{"name": "mine"}]}` {
		t.Fatalf("without models the original should be back: %s", got)
	}
}

func TestCopilotCLINeverTouchesWhatItDoesNotKnow(t *testing.T) {
	cases := map[string]struct{ content, problem string }{
		"broken JSON":           {`{"providers": [`, "not valid JSON"},
		"a comment":             {"{} // mine", "not valid JSON"},
		"broken UTF-8":          {"{\"note\": \"\xff\"}", "not valid JSON"},
		"a list":                {`[]`, "not a JSON object"},
		"null":                  {`null`, "not a JSON object"},
		"providers is a map":    {`{"providers": {}}`, "providers is not a list"},
		"models is a text":      {`{"models": "all"}`, "models is not a list"},
		"our name is taken":     {`{"providers": [{"name": "company-gateway", "type": "azure"}]}`, "another provider called company-gateway"},
		"our name, other tool":  {`{"providers": [{"name": "company-gateway", "headers": {"X-AGY-Client-Surface": "x"}}]}`, "another provider"},
		"our name, no headers":  {`{"providers": [{"name": "company-gateway", "headers": "none"}]}`, "another provider"},
		"two with the same key": {`{"providers": [], "providers": 5}`, "providers is not a list"},
	}
	for name, tc := range cases {
		t.Run(name, func(t *testing.T) {
			m := newCopilotManager(t, nil)
			path := defaultProvidersPath(m)
			writeTestFile(t, path, tc.content)
			changed, err := m.AddCopilotCLI(copilotTestPort, copilotTestSecret, copilotTestModels(t))
			if changed || err == nil || !strings.Contains(err.Error(), tc.problem) || !strings.Contains(err.Error(), path) {
				t.Fatalf("AddCopilotCLI = %v, %v", changed, err)
			}
			if _, err := m.CopilotCLICommand(); err == nil || !strings.Contains(err.Error(), tc.problem) {
				t.Fatalf("CopilotCLICommand: %v", err)
			}
			if removed, err := m.RemoveCopilotCLI(); removed || err != nil {
				t.Fatalf("RemoveCopilotCLI = %v, %v", removed, err)
			}
			if got := mustRead(t, path); got != tc.content {
				t.Fatalf("the file changed: %q", got)
			}
			wantGone(t, m.CopilotCLIKeyPath(), m.CopilotCLIStatePath())
		})
	}
}

func TestRemoveCopilotCLIGivesTheOriginalBack(t *testing.T) {
	originals := map[string]string{
		"empty":         "",
		"empty object":  "{}",
		"null arrays":   `{"providers":null}`,
		"other entries": "{\r\n\t\"models\" : [ {\"id\":\"m1\", \"provider\":\"mine\", \"n\": 1.0} ],\r\n\t\"b\":1, \"a\" : \"\\u00e9 <&>\"\r\n}",
	}
	for name, original := range originals {
		t.Run(name, func(t *testing.T) {
			m := newCopilotManager(t, nil)
			path := defaultProvidersPath(m)
			writeTestFile(t, path, original)
			addTestModels(t, m)
			if removed, err := m.RemoveCopilotCLI(); !removed || err != nil {
				t.Fatalf("RemoveCopilotCLI = %v, %v", removed, err)
			}
			if got := mustRead(t, path); got != original {
				t.Fatalf("got %q, want %q", got, original)
			}
			wantGone(t, m.CopilotCLIKeyPath(), m.CopilotCLIStatePath())
			if removed, err := m.RemoveCopilotCLI(); removed || err != nil || mustRead(t, path) != original {
				t.Fatalf("second time: %v, %v", removed, err)
			}
		})
	}
}

func TestRemoveCopilotCLIDeletesOnlyWhatWeMade(t *testing.T) {
	t.Run("the file and the empty folder", func(t *testing.T) {
		m := newCopilotManager(t, nil)
		addTestModels(t, m)
		if removed, err := m.RemoveCopilotCLI(); !removed || err != nil {
			t.Fatalf("RemoveCopilotCLI = %v, %v", removed, err)
		}
		wantGone(t, filepath.Join(m.HomeDir, ".copilot"), m.CopilotCLIKeyPath(), m.CopilotCLIStatePath())
		if removed, err := m.RemoveCopilotCLI(); removed || err != nil {
			t.Fatalf("second time: %v, %v", removed, err)
		}
	})
	t.Run("a folder with other files stays", func(t *testing.T) {
		m := newCopilotManager(t, nil)
		addTestModels(t, m)
		settings := filepath.Join(m.HomeDir, ".copilot", "settings.json")
		writeTestFile(t, settings, "{}")
		if _, err := m.RemoveCopilotCLI(); err != nil {
			t.Fatal(err)
		}
		wantGone(t, defaultProvidersPath(m))
		if mustRead(t, settings) != "{}" {
			t.Fatal("settings.json changed")
		}
	})
	t.Run("another folder stays", func(t *testing.T) {
		dir := filepath.Join(t.TempDir(), "copilot")
		m := newCopilotManager(t, map[string]string{"COPILOT_HOME": dir})
		own := filepath.Join(m.HomeDir, ".copilot")
		if err := os.Mkdir(own, 0o755); err != nil {
			t.Fatal(err)
		}
		addTestModels(t, m)
		// The service that removes it may not know the variable
		m.EnvLookup = func(string) string { return "" }
		if removed, err := m.RemoveCopilotCLI(); !removed || err != nil {
			t.Fatalf("RemoveCopilotCLI = %v, %v", removed, err)
		}
		wantGone(t, filepath.Join(dir, "providers.json"))
		for _, folder := range []string{dir, own} {
			if _, err := os.Stat(folder); err != nil {
				t.Fatalf("%s should stay: %v", folder, err)
			}
		}
	})
}

func TestRemoveCopilotCLIKeepsLaterEdits(t *testing.T) {
	edits := map[string]struct {
		edit func(t *testing.T, content string) string
		want string
	}{
		"a new provider and a new key": {
			func(t *testing.T, content string) string {
				content = strings.Replace(content, `"providers": [`, `"providers": [ {"name": "new"},`, 1)
				return strings.Replace(content, `{`, `{"theme": "dark",`, 1)
			},
			"{\n  \"theme\": \"dark\",\n  \"providers\": [\n    {\n      \"name\": \"new\"\n    }\n  ],\n  \"models\": []\n}\n",
		},
		"our entry removed by hand": {
			func(*testing.T, string) string { return `{"providers":[{"name":"new"}]}` },
			`{"providers":[{"name":"new"}]}`,
		},
		"our entry turned into their own": {
			func(t *testing.T, content string) string {
				return strings.Replace(content, `"copilot-cli"`, `"my-tool"`, 1)
			},
			"",
		},
		"broken for the moment": {
			func(t *testing.T, content string) string { return content + "}" },
			"",
		},
	}
	for name, tc := range edits {
		t.Run(name, func(t *testing.T) {
			m := newCopilotManager(t, nil)
			path := defaultProvidersPath(m)
			addTestModels(t, m)
			edited := tc.edit(t, mustRead(t, path))
			writeTestFile(t, path, edited)
			if _, err := m.RemoveCopilotCLI(); err != nil {
				t.Fatal(err)
			}
			want := tc.want
			if want == "" {
				want = edited
			}
			if got := mustRead(t, path); got != want {
				t.Fatalf("got:\n%s\nwant:\n%s", got, want)
			}
			wantGone(t, m.CopilotCLIKeyPath(), m.CopilotCLIStatePath())
		})
	}

	t.Run("the original put back by hand", func(t *testing.T) {
		m := newCopilotManager(t, nil)
		path := defaultProvidersPath(m)
		writeTestFile(t, path, "{}")
		addTestModels(t, m)
		writeTestFile(t, path, "{}")
		old := time.Now().Add(-time.Hour).Truncate(time.Second)
		if err := os.Chtimes(path, old, old); err != nil {
			t.Fatal(err)
		}
		if removed, err := m.RemoveCopilotCLI(); removed || err != nil {
			t.Fatalf("RemoveCopilotCLI = %v, %v", removed, err)
		}
		if info, err := os.Stat(path); err != nil || !info.ModTime().Equal(old) {
			t.Fatalf("there was nothing to write: %v, %v", info, err)
		}
	})
	t.Run("our entry removed by hand leaving an empty object", func(t *testing.T) {
		m := newCopilotManager(t, nil)
		path := defaultProvidersPath(m)
		addTestModels(t, m)
		writeTestFile(t, path, "{}\n")
		if removed, err := m.RemoveCopilotCLI(); removed || err != nil {
			t.Fatalf("RemoveCopilotCLI = %v, %v", removed, err)
		}
		if got := mustRead(t, path); got != "{}\n" {
			t.Fatalf("got %q, want {}\n preserved", got)
		}
	})
	t.Run("the original reformatted by hand after removing ours", func(t *testing.T) {
		m := newCopilotManager(t, nil)
		path := defaultProvidersPath(m)
		writeTestFile(t, path, `{"providers":[{"name":"mine"}]}`)
		addTestModels(t, m)
		reformatted := "{\n  \"providers\": [\n    { \"name\": \"mine\" }\n  ]\n}\n"
		writeTestFile(t, path, reformatted)
		if removed, err := m.RemoveCopilotCLI(); removed || err != nil {
			t.Fatalf("RemoveCopilotCLI = %v, %v", removed, err)
		}
		if got := mustRead(t, path); got != reformatted {
			t.Fatalf("got %q, want reformatted file preserved", got)
		}
	})
	t.Run("the file deleted by hand", func(t *testing.T) {
		m := newCopilotManager(t, nil)
		addTestModels(t, m)
		if err := os.Remove(defaultProvidersPath(m)); err != nil {
			t.Fatal(err)
		}
		if removed, err := m.RemoveCopilotCLI(); removed || err != nil {
			t.Fatalf("RemoveCopilotCLI = %v, %v", removed, err)
		}
		wantGone(t, defaultProvidersPath(m), m.CopilotCLIStatePath())
	})
}

func TestCopilotCLIStateFile(t *testing.T) {
	t.Run("its path wins over the environment", func(t *testing.T) {
		first, second := t.TempDir(), t.TempDir()
		env := map[string]string{"COPILOT_HOME": first}
		m := newCopilotManager(t, env)
		addTestModels(t, m)
		env["COPILOT_HOME"] = second
		if changed, err := m.AddCopilotCLI(9999, copilotTestSecret, copilotTestModels(t)); !changed || err != nil {
			t.Fatalf("AddCopilotCLI = %v, %v", changed, err)
		}
		if !strings.Contains(mustRead(t, filepath.Join(first, "providers.json")), ":9999/") {
			t.Fatal("the first file should be up to date")
		}
		if _, err := m.CopilotCLICommand(); err == nil || !strings.Contains(err.Error(), first) || !strings.Contains(err.Error(), second) {
			t.Fatalf("status should name both places, got %v", err)
		}
		if removed, err := m.RemoveCopilotCLI(); !removed || err != nil {
			t.Fatalf("RemoveCopilotCLI = %v, %v", removed, err)
		}
		wantGone(t, filepath.Join(first, "providers.json"), filepath.Join(second, "providers.json"))
	})
	for name, original := range map[string]*string{"without a file": nil, "with other entries": ptr("{\n  \"providers\": [\n    {\n      \"name\": \"mine\"\n    }\n  ],\n  \"models\": []\n}\n")} {
		t.Run("a lost one comes back "+name, func(t *testing.T) {
			m := newCopilotManager(t, nil)
			path := defaultProvidersPath(m)
			if original != nil {
				writeTestFile(t, path, *original)
			}
			addTestModels(t, m)
			writeTestFile(t, m.CopilotCLIStatePath(), "{")
			if changed, err := m.AddCopilotCLI(copilotTestPort, copilotTestSecret, copilotTestModels(t)); changed || err != nil {
				t.Fatalf("AddCopilotCLI = %v, %v", changed, err)
			}
			if removed, err := m.RemoveCopilotCLI(); !removed || err != nil {
				t.Fatalf("RemoveCopilotCLI = %v, %v", removed, err)
			}
			if original == nil {
				wantGone(t, path)
			} else if got := mustRead(t, path); got != *original {
				t.Fatalf("got:\n%s", got)
			}
		})
	}
	t.Run("stays for the next try after an error", func(t *testing.T) {
		if runtime.GOOS == "windows" || os.Geteuid() == 0 {
			t.Skip("needs a folder that is read-only")
		}
		m := newCopilotManager(t, nil)
		addTestModels(t, m)
		dir := filepath.Dir(defaultProvidersPath(m))
		if err := os.Chmod(dir, 0o500); err != nil {
			t.Fatal(err)
		}
		defer os.Chmod(dir, 0o700)
		if removed, err := m.RemoveCopilotCLI(); removed || err == nil {
			t.Fatalf("RemoveCopilotCLI = %v, %v, want an error", removed, err)
		}
		_ = os.Chmod(dir, 0o700)
		if removed, err := m.RemoveCopilotCLI(); !removed || err != nil {
			t.Fatalf("next try: %v, %v", removed, err)
		}
		wantGone(t, dir, m.CopilotCLIStatePath())
	})
}

func TestCopilotCLIKeepsLinksAndModes(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("links and modes work in another way on Windows")
	}
	modeOf := func(path string) os.FileMode {
		info, err := os.Stat(path)
		if err != nil {
			t.Fatal(err)
		}
		return info.Mode().Perm()
	}
	t.Run("new files are private", func(t *testing.T) {
		m := newCopilotManager(t, nil)
		addTestModels(t, m)
		want := map[string]os.FileMode{
			defaultProvidersPath(m):               0o600,
			filepath.Dir(defaultProvidersPath(m)): 0o700,
			m.CopilotCLIKeyPath():                 0o600,
			m.CopilotCLIStatePath():               0o600,
			m.AntigravityConfigDir():              0o700,
		}
		for path, mode := range want {
			if got := modeOf(path); got != mode {
				t.Errorf("%s has mode %04o, want %04o", path, got, mode)
			}
		}
	})
	t.Run("an existing file and folder keep their modes", func(t *testing.T) {
		m := newCopilotManager(t, nil)
		path := defaultProvidersPath(m)
		writeTestFile(t, path, "{}")
		for file, mode := range map[string]os.FileMode{path: 0o640, filepath.Dir(path): 0o750} {
			if err := os.Chmod(file, mode); err != nil {
				t.Fatal(err)
			}
		}
		check := func() {
			if file, dir := modeOf(path), modeOf(filepath.Dir(path)); file != 0o640 || dir != 0o750 {
				t.Fatalf("modes %04o and %04o", file, dir)
			}
		}
		addTestModels(t, m)
		check()
		if _, err := m.RemoveCopilotCLI(); err != nil {
			t.Fatal(err)
		}
		check()
	})
	for name, original := range map[string]*string{"to a file": ptr(`{"providers": [ ]}`), "to nothing": nil} {
		t.Run("a link "+name, func(t *testing.T) {
			m := newCopilotManager(t, nil)
			path := defaultProvidersPath(m)
			target := filepath.Join(m.HomeDir, "dotfiles", "providers.json")
			if err := os.MkdirAll(filepath.Dir(target), 0o755); err != nil {
				t.Fatal(err)
			}
			if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
				t.Fatal(err)
			}
			if original != nil {
				writeTestFile(t, target, *original)
			}
			if err := os.Symlink(filepath.Join("..", "dotfiles", "providers.json"), path); err != nil {
				t.Fatal(err)
			}
			addTestModels(t, m)
			if info, err := os.Lstat(path); err != nil || info.Mode()&os.ModeSymlink == 0 {
				t.Fatalf("the link is gone: %v, %v", info, err)
			}
			if !strings.Contains(mustRead(t, target), "gemini-4-neon") {
				t.Fatal("the target has no models")
			}
			if removed, err := m.RemoveCopilotCLI(); !removed || err != nil {
				t.Fatalf("RemoveCopilotCLI = %v, %v", removed, err)
			}
			if info, err := os.Lstat(path); err != nil || info.Mode()&os.ModeSymlink == 0 {
				t.Fatalf("the link is gone after the removal: %v, %v", info, err)
			}
			if original == nil {
				wantGone(t, target)
			} else if got := mustRead(t, target); got != *original {
				t.Fatalf("target: %q", got)
			}
		})
	}
	t.Run("the folder is a link", func(t *testing.T) {
		m := newCopilotManager(t, nil)
		link := filepath.Join(m.HomeDir, ".copilot")
		if err := os.Symlink(t.TempDir(), link); err != nil {
			t.Fatal(err)
		}
		addTestModels(t, m)
		if _, err := m.RemoveCopilotCLI(); err != nil {
			t.Fatal(err)
		}
		if _, err := os.Lstat(link); err != nil {
			t.Fatal("the link to the folder is gone")
		}
	})
}

func TestRevertTakesTheModelsOutOfTheCopilotCLI(t *testing.T) {
	m := newCopilotManager(t, nil)
	apply := func() {
		t.Helper()
		if err := m.ApplyConfig(ApplyConfigOptions{Port: copilotTestPort, LocalSecret: copilotTestSecret}); err != nil {
			t.Fatal(err)
		}
	}
	apply()
	addTestModels(t, m)
	result, err := m.Revert()
	if err != nil || !result.RemovedCopilotCLI || len(result.Warnings) != 0 {
		t.Fatalf("Revert = %+v, %v", result, err)
	}
	wantGone(t, defaultProvidersPath(m), m.CopilotCLIKeyPath(), m.CopilotCLIStatePath())
	if result, err = m.Revert(); err != nil || result.RemovedCopilotCLI {
		t.Fatalf("second Revert = %+v, %v", result, err)
	}

	if runtime.GOOS == "windows" || os.Geteuid() == 0 {
		return
	}
	apply()
	addTestModels(t, m)
	dir := filepath.Dir(defaultProvidersPath(m))
	if err := os.Chmod(dir, 0o500); err != nil {
		t.Fatal(err)
	}
	defer os.Chmod(dir, 0o700)
	result, err = m.Revert()
	if err != nil || result.RemovedCopilotCLI || len(result.Warnings) != 1 {
		t.Fatalf("Revert with a read-only folder = %+v, %v, want a warning", result, err)
	}
	wantGone(t, m.GatewayEnvPath(), m.BackupMetadataPath())
}

func TestCopilotCLIInStatusAndDoctor(t *testing.T) {
	m := newCopilotManager(t, nil)
	check := func(status, message string) {
		t.Helper()
		got := doctorCheckCopilotCLI(m)
		if got.Status != status || !strings.Contains(got.Message, message) {
			t.Fatalf("doctor says %+v, want %s and %q", got, status, message)
		}
	}
	check(DoctorStatusPass, "no company models")
	models, err := parseCopilotModels([]byte(`{"data": [{"id": "x; rm -rf ~"}, {"id": "gemini-4-neon"}]}`))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := m.AddCopilotCLI(copilotTestPort, copilotTestSecret, models); err != nil {
		t.Fatal(err)
	}
	check(DoctorStatusPass, "start it with: copilot --model company-gateway/gemini-4-neon")
	writeTestFile(t, defaultProvidersPath(m), "{")
	check(DoctorStatusWarn, "this is not valid JSON")
}

// -----------------------------------------------------------------------------
// The local proxy
// -----------------------------------------------------------------------------

func callProxy(t *testing.T, method, url, body string, headers map[string]string) (*http.Response, string) {
	t.Helper()
	req, err := http.NewRequest(method, url, strings.NewReader(body))
	if err != nil {
		t.Fatal(err)
	}
	for name, value := range headers {
		if name == "Host" {
			req.Host = value
			continue
		}
		req.Header[http.CanonicalHeaderKey(name)] = []string{value}
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	raw, err := io.ReadAll(resp.Body)
	if err != nil {
		t.Fatal(err)
	}
	return resp, string(raw)
}

func TestProxyOpensOnlyTheChatForTheCopilotCLI(t *testing.T) {
	var seen []*http.Request
	proxySrv, _, _, _, _, localSecret := setupTestProxyFixture(t, func(w http.ResponseWriter, r *http.Request) {
		seen = append(seen, r)
		_, _ = w.Write([]byte("answer"))
	})
	bearer := "Bearer " + deriveCopilotCLIKey(localSecret)
	const chat = "/v1/chat/completions"

	for _, route := range []string{"POST " + chat, "GET /v1/models"} {
		method, path, _ := strings.Cut(route, " ")
		seen = nil
		resp, body := callProxy(t, method, proxySrv.URL+path, "", map[string]string{
			"Authorization": bearer, "X-AGY-Client-Surface": "somebody-else", "User-Agent": "copilot-agent-runtime/1.0.129",
		})
		if resp.StatusCode != http.StatusOK || body != "answer" || len(seen) != 1 {
			t.Fatalf("%s: HTTP %d %s", route, resp.StatusCode, body)
		}
		sent := seen[0].Header
		if got := sent.Values("X-AGY-Client-Surface"); !slices.Equal(got, []string{"copilot-cli"}) {
			t.Errorf("%s: surface %v", route, got)
		}
		if got := sent.Values("Authorization"); len(got) != 1 || !strings.HasPrefix(got[0], "Bearer "+BrokerTokenPrefix) || sent.Get("DPoP") == "" {
			t.Errorf("%s: the Gateway got Authorization %v", route, got)
		}
		if sent.Get("User-Agent") != "copilot-agent-runtime/1.0.129" {
			t.Errorf("%s: user agent %q", route, sent.Get("User-Agent"))
		}
	}

	wrongKey, wrongBody := callProxy(t, "POST", proxySrv.URL+chat, "{}", map[string]string{"Authorization": "Bearer " + strings.Repeat("0", 64)})
	refused := map[string]struct {
		method, path string
		headers      map[string]string
	}{
		"no key":                 {"POST", chat, nil},
		"the key of no secret":   {"POST", chat, map[string]string{"Authorization": "Bearer " + deriveCopilotCLIKey("")}},
		"the secret as the key":  {"POST", chat, map[string]string{"Authorization": "Bearer " + localSecret}},
		"part of the key":        {"POST", chat, map[string]string{"Authorization": bearer[:len(bearer)-1]}},
		"another scheme":         {"POST", chat, map[string]string{"Authorization": strings.Replace(bearer, "Bearer", "Basic", 1)}},
		"the key as the secret":  {"POST", chat, map[string]string{LocalSecretHeaderName: deriveCopilotCLIKey(localSecret)}},
		"both, wrong secret":     {"POST", chat, map[string]string{"Authorization": bearer, LocalSecretHeaderName: "wrong"}},
		"both, empty secret":     {"POST", chat, map[string]string{"Authorization": bearer, LocalSecretHeaderName: ""}},
		"GET chat":               {"GET", chat, map[string]string{"Authorization": bearer}},
		"POST models":            {"POST", "/v1/models", map[string]string{"Authorization": bearer}},
		"DELETE models":          {"DELETE", "/v1/models", map[string]string{"Authorization": bearer}},
		"one model":              {"GET", "/v1/models/x", map[string]string{"Authorization": bearer}},
		"the short path":         {"POST", "/chat/completions", map[string]string{"Authorization": bearer}},
		"the path with a slash":  {"POST", chat + "/", map[string]string{"Authorization": bearer}},
		"embeddings":             {"POST", "/v1/embeddings", map[string]string{"Authorization": bearer}},
		"Gemini":                 {"POST", "/v1beta/models/g:generateContent", map[string]string{"Authorization": bearer}},
		"telemetry":              {"POST", "/agy-otel/v1/logs", map[string]string{"Authorization": bearer}},
		"the client's own calls": {"POST", "/v1internal:loadCodeAssist", map[string]string{"Authorization": bearer}},
		"usage":                  {"GET", "/_agy_connect/usage", map[string]string{"Authorization": bearer}},
		"more money":             {"POST", "/_agy_connect/topup", map[string]string{"Authorization": bearer}},
	}
	seen = nil
	for name, tc := range refused {
		resp, body := callProxy(t, tc.method, proxySrv.URL+tc.path, "{}", tc.headers)
		if resp.StatusCode != http.StatusUnauthorized || resp.StatusCode != wrongKey.StatusCode || body != wrongBody {
			t.Errorf("%s: HTTP %d %s, want the same as for a wrong key", name, resp.StatusCode, body)
		}
	}
	earlier := map[string]struct {
		headers map[string]string
		status  int
	}{
		"another host":   {map[string]string{"Authorization": bearer, "Host": "evil.example:8787"}, http.StatusForbidden},
		"another origin": {map[string]string{"Authorization": bearer, "Origin": "https://evil.example"}, http.StatusForbidden},
		"a website":      {map[string]string{"Authorization": bearer, "Sec-Fetch-Site": "cross-site"}, http.StatusForbidden},
	}
	for name, tc := range earlier {
		if resp, body := callProxy(t, "POST", proxySrv.URL+chat, "{}", tc.headers); resp.StatusCode != tc.status {
			t.Errorf("%s: HTTP %d %s", name, resp.StatusCode, body)
		}
	}
	if len(seen) != 0 {
		t.Errorf("%d refused calls reached the Gateway", len(seen))
	}

	// With the local secret it is a call like any other
	resp, _ := callProxy(t, "POST", proxySrv.URL+chat, "{}", map[string]string{"Authorization": bearer, LocalSecretHeaderName: localSecret})
	if resp.StatusCode != http.StatusOK || len(seen) != 1 || seen[0].Header.Get("X-AGY-Client-Surface") == "copilot-cli" {
		t.Errorf("with the local secret: HTTP %d, %d calls", resp.StatusCode, len(seen))
	}
}

func TestCopilotCLIKeyNeedsALocalSecret(t *testing.T) {
	req := httptest.NewRequest(http.MethodPost, "http://127.0.0.1:8787/v1/chat/completions", nil)
	req.Header.Set("Authorization", "Bearer "+deriveCopilotCLIKey(""))
	if isCopilotCLIRequest(req, "") {
		t.Fatal("everybody can work out the key of an empty secret")
	}
}

func TestProxyTellsTheCopilotCLIWhyACallWasRefused(t *testing.T) {
	cases := map[string]struct {
		status     int
		headers    map[string]string
		body       string
		wantStatus int
		wantType   string
		wantText   string // empty: status and body stay as they are
	}{
		"budget": {
			429, map[string]string{"X-AGY-Block-Category": "budget", "X-AGY-Error-Code": "BUDGET_EXCEEDED", "Retry-After": "3600"},
			`{"error": {"message": "You have used $5.00 of your $5.00 for today.", "code": "429"}}`,
			402, "budget_exceeded", "You have used $5.00 of your $5.00 for today. " + problemAskForMore,
		},
		"Copilot is switched off": {
			403, nil, `{"error": {"message": "COPILOT_DISABLED: Your admin has turned off GitHub Copilot for company models.", "code": "403"}}`,
			400, "gateway_refused", "Your admin has turned off GitHub Copilot for company models.",
		},
		"a long refusal": {
			400, nil, `{"error": {"message": "Bad field."}}` + strings.Repeat(" ", 2*maxRefusalBodySize),
			400, "gateway_refused", "The gateway could not use this request: Bad field.",
		},
		"the token is too old": {401, nil, `{"error": "stale token"}`, 401, "", ""},
		"rate limit":           {429, map[string]string{"X-AGY-Block-Category": "rate_limit", "Retry-After": "2"}, `{"error": {"message": "RATE_LIMIT_RPM: slow down"}}`, 429, "", ""},
		"the Gateway is down":  {503, nil, `{"detail": "Down (fail-closed)."}`, 503, "", ""},
		"a long outage page":   {502, nil, strings.Repeat("0123456789", maxRefusalBodySize/5), 502, "", ""},
	}
	for name, tc := range cases {
		t.Run(name, func(t *testing.T) {
			tokens := map[string]bool{}
			proxySrv, _, _, _, _, localSecret := setupTestProxyFixture(t, func(w http.ResponseWriter, r *http.Request) {
				tokens[r.Header.Get("Authorization")] = true
				for name, value := range tc.headers {
					w.Header().Set(name, value)
				}
				w.WriteHeader(tc.status)
				_, _ = io.WriteString(w, tc.body)
			})
			key := map[string]string{"Authorization": "Bearer " + deriveCopilotCLIKey(localSecret)}
			resp, body := callProxy(t, "POST", proxySrv.URL+"/v1/chat/completions", "{}", key)
			if resp.StatusCode != tc.wantStatus {
				t.Fatalf("HTTP %d %.200s, want %d", resp.StatusCode, body, tc.wantStatus)
			}
			if tc.wantText == "" {
				if body != tc.body || resp.Header.Get("Retry-After") != tc.headers["Retry-After"] {
					t.Fatalf("the answer changed: %.200s", body)
				}
			} else {
				var answer struct {
					Error struct{ Message, Type string }
				}
				if err := json.Unmarshal([]byte(body), &answer); err != nil || answer.Error.Message != tc.wantText || answer.Error.Type != tc.wantType {
					t.Fatalf("body %s, %v", body, err)
				}
			}

			// Other callers get what the Gateway sent
			secret := map[string]string{LocalSecretHeaderName: localSecret}
			if resp, body := callProxy(t, "POST", proxySrv.URL+"/v1/chat/completions", "{}", secret); resp.StatusCode != tc.status || body != tc.body {
				t.Fatalf("another caller got HTTP %d %.200s", resp.StatusCode, body)
			}
			if tc.status == 401 && len(tokens) != 2 {
				t.Fatal("after a 401 the next call should use a new token")
			}

			// The usage panel counts what really happened
			_, usage := callProxy(t, "GET", proxySrv.URL+"/_agy_connect/usage", "", secret)
			var snapshot LocalUsageResponse
			if err := json.Unmarshal([]byte(usage), &snapshot); err != nil || len(snapshot.LocalSession.RecentCalls) != 2 {
				t.Fatalf("usage %.300s, %v", usage, err)
			}
			for _, call := range snapshot.LocalSession.RecentCalls {
				if call.HTTPStatus != tc.status {
					t.Fatalf("usage has HTTP %d, want %d", call.HTTPStatus, tc.status)
				}
			}
		})
	}
}

func TestGatewayRefusalInPlainWords(t *testing.T) {
	const category = "X-AGY-Block-Category"
	cases := map[string]struct {
		status  int
		headers map[string]string
		body    string
		want    string
	}{
		"not an approved tool": {403, nil, `{"error": "NON_ANTIGRAVITY_CLIENT_BLOCKED: Only approved tools"}`, problemNotApproved},
		"no access":            {403, nil, `{"detail": "Nope"}`, problemNoAccess},
		"old client":           {426, nil, ``, problemUpdate},
		"old client by code":   {400, nil, `{"code": "client_version_unsupported"}`, problemUpdate},
		"company sign-in":      {403, nil, `{"code": "LOCAL_AUTH_DISABLED"}`, problemSignedOut},
		"signed out":           {401, nil, ``, problemSignedOut},
		"budget without words": {429, map[string]string{category: "Budget"}, `{"error": {"message": "BUDGET_EXCEEDED: user_daily"}}`, problemBudget + " " + problemAskForMore},
		"one expensive call":   {429, map[string]string{category: "budget", "X-AGY-Error-Code": "REQUEST_COST_LIMIT_EXCEEDED"}, ``, problemTooExpensive},
		"long chat by code":    {429, map[string]string{category: "rate_limit", "X-AGY-Error-Code": "REQUEST_TOKEN_LIMIT_EXCEEDED"}, ``, problemChatTooLong},
		"long chat by status":  {413, nil, ``, problemChatTooLong},
		"long chat by text":    {400, nil, `{"error": {"message": "ContextWindowExceeded: prompt is too long"}}`, problemChatTooLong},
		"long chat by max len": {400, nil, `{"error": {"message": "Input token count 999 exceeds the limit"}}`, problemChatTooLong},
		"stopped message":      {400, map[string]string{category: "guardrail"}, ``, problemPromptStopped},
		"stopped answer":       {200, nil, "event: x\ndata: {\"error\": {\"code\": \"MODEL_ARMOR_RESPONSE_BLOCKED\"}}\r\n\r\n", problemAnswerStopped},
		"safety check is down": {503, map[string]string{category: "guardrail"}, ``, ""},
		"safety check is busy": {500, nil, `{"error": {"message": "MODEL_ARMOR_UNAVAILABLE: later"}}`, ""},
		"safety check limit":   {429, nil, `{"error": {"code": "MODEL_ARMOR_RATE_LIMITED"}}`, ""},
		"safety check temp":    {400, nil, `{"error": {"message": "Model Armor guardrail temporarily unavailable"}}`, ""},
		"too many tools":       {400, nil, `{"error": {"code": "TOOL_SCHEMA_LIMIT_EXCEEDED"}}`, problemTooManyTools},
		"blocked tool":         {403, map[string]string{category: "tool_policy"}, ``, problemToolBlocked},
		"blocked model":        {403, map[string]string{category: "model_policy"}, ``, problemWrongModel},
		"unknown model":        {404, nil, `not JSON`, problemWrongModel},
		"bad request":          {422, nil, `[1]`, problemBadRequest + "."},
		"technical litellm":    {400, nil, `{"message": "litellm failed"}`, problemBadRequest + "."},
		"technical exception":  {400, nil, `{"message": "ValueError on field"}`, problemBadRequest + "."},
		"technical json":       {400, nil, `{"message": "bad {field}"}`, problemBadRequest + "."},
		"long message":         {400, nil, `{"message": "` + strings.Repeat("é", 301) + `"}`, problemBadRequest + ": " + strings.Repeat("é", 300) + "…"},
		"timeout":              {408, nil, ``, ""},
		"conflict":             {409, nil, ``, ""},
		"busy":                 {429, nil, ``, ""},
		"down":                 {500, nil, ``, ""},
	}
	for name, tc := range cases {
		headers := http.Header{}
		for key, value := range tc.headers {
			headers.Set(key, value)
		}
		if got := readGatewayRefusal(tc.status, headers, []byte(tc.body)).finalReason(); got != tc.want {
			t.Errorf("%s: got %q, want %q", name, got, tc.want)
		}
	}
}

func TestProxyTellsTheCopilotCLIThatTheSignInIsOver(t *testing.T) {
	cases := map[string]struct {
		status     int
		code       string
		wantStatus int
		wantText   string
	}{
		"revoked":         {401, "DEVICE_REVOKED", 400, problemSignedOut},
		"company sign-in": {403, "LOCAL_AUTH_DISABLED", 400, problemSignedOut},
		"account closed":  {403, "USER_INACTIVE", 400, problemNoAccess},
		"old client":      {426, "CLIENT_UPGRADE_REQUIRED", 400, problemUpdate},
		"broker is down":  {503, "", 502, ""},
	}
	for name, tc := range cases {
		t.Run(name, func(t *testing.T) {
			broker := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				w.WriteHeader(tc.status)
				_ = json.NewEncoder(w).Encode(map[string]string{"error": "refused", "code": tc.code})
			}))
			defer broker.Close()
			creds := makeTestStoredCreds(t, "http://127.0.0.1:1", broker.URL)
			tokens, err := NewTokenManager(NewMemorySecretStore(creds), creds, broker.Client())
			if err != nil {
				t.Fatal(err)
			}
			proxySrv := httptest.NewServer(NewLoopbackProxy(tokens, broker.Client()))
			defer proxySrv.Close()

			message := "{}"
			if name == "revoked" {
				// A long chat must not hide the reason
				message = `{"messages": "` + strings.Repeat("a", 2<<20) + `"}`
			}
			key := map[string]string{"Authorization": "Bearer " + deriveCopilotCLIKey(creds.LocalSecret)}
			resp, body := callProxy(t, "POST", proxySrv.URL+"/v1/chat/completions", message, key)
			if resp.StatusCode != tc.wantStatus || !strings.Contains(body, tc.wantText) {
				t.Fatalf("HTTP %d %s, want %d %s", resp.StatusCode, body, tc.wantStatus, tc.wantText)
			}
		})
	}
}

func TestProxyStreamsToTheCopilotCLIPieceByPiece(t *testing.T) {
	received := make(chan struct{})
	proxySrv, _, _, _, _, localSecret := setupTestProxyFixture(t, func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/event-stream")
		_, _ = io.WriteString(w, "data: one\n")
		w.(http.Flusher).Flush()
		select {
		case <-received:
			_, _ = io.WriteString(w, "data: two\n")
		case <-time.After(5 * time.Second):
		}
	})
	req, _ := http.NewRequest(http.MethodPost, proxySrv.URL+"/v1/chat/completions", strings.NewReader("{}"))
	req.Header.Set("Authorization", "Bearer "+deriveCopilotCLIKey(localSecret))
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	reader := bufio.NewReader(resp.Body)
	if line, err := reader.ReadString('\n'); line != "data: one\n" {
		t.Fatalf("first piece %q, %v", line, err)
	}
	close(received)
	if line, err := reader.ReadString('\n'); line != "data: two\n" {
		t.Fatalf("second piece %q, %v", line, err)
	}
}

// -----------------------------------------------------------------------------
// The running service
// -----------------------------------------------------------------------------

// copilotTestGateway also plays the broker.
type copilotTestGateway struct {
	mu       sync.Mutex
	status   int
	body     string
	calls    int
	encoding string
	whileRun func() // runs before the answer
	problem  string
}

func (g *copilotTestGateway) set(status int, body string) {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.status, g.body, g.calls = status, body, 0
}

func (g *copilotTestGateway) countCalls() int {
	g.mu.Lock()
	defer g.mu.Unlock()
	return g.calls
}

func newCopilotTestService(t *testing.T) (*copilotCLISync, *copilotTestGateway, *bytes.Buffer) {
	t.Helper()
	gateway := &copilotTestGateway{status: http.StatusOK, body: copilotTestList}
	var deviceKey string
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasPrefix(r.URL.Path, "/agy-broker/") {
			_ = json.NewEncoder(w).Encode(TokenRefreshResponse{
				DeviceID: "dev-doc-001", AccessToken: makeFakeBrokerJWT(time.Now().Add(15*time.Minute), 1), RefreshToken: "next", ExpiresIn: 900,
			})
			return
		}
		token := strings.TrimPrefix(r.Header.Get("Authorization"), "Bearer ")
		_, err := VerifyDPoPProof(r.Header.Get("DPoP"), http.MethodGet, "http://"+r.Host+"/v1/models", deviceKey, token, time.Now())
		gateway.mu.Lock()
		if err != nil || r.URL.Path != "/v1/models" || r.Header.Get("X-AGY-Client-Surface") != "copilot-cli" {
			gateway.problem = fmt.Sprintf("%s %s %v: %v", r.Method, r.URL.Path, r.Header, err)
		}
		gateway.calls++
		gateway.encoding = r.Header.Get("Accept-Encoding")
		status, body, whileRun := gateway.status, gateway.body, gateway.whileRun
		gateway.mu.Unlock()
		if whileRun != nil {
			whileRun()
		}
		w.WriteHeader(status)
		_, _ = io.WriteString(w, body)
	}))
	t.Cleanup(server.Close)

	creds := makeTestStoredCreds(t, server.URL, server.URL+"/agy-broker")
	priv, err := creds.PrivateKey()
	if err != nil {
		t.Fatal(err)
	}
	jwk, _ := PublicJWKFromKey(&priv.PublicKey)
	deviceKey, _ = ComputeJWKThumbprint(jwk)
	tokens, err := NewTokenManager(NewMemorySecretStore(creds), creds, server.Client())
	if err != nil {
		t.Fatal(err)
	}
	m := newCopilotManager(t, nil)
	if err := m.ApplyConfig(ApplyConfigOptions{Port: creds.Port, LocalSecret: creds.LocalSecret}); err != nil {
		t.Fatal(err)
	}
	log := &bytes.Buffer{}
	t.Cleanup(func() {
		if gateway.problem != "" {
			t.Errorf("the Gateway got a wrong request: %s", gateway.problem)
		}
	})
	return &copilotCLISync{
		cfgMgr: m, tokens: tokens, httpClient: server.Client(), port: creds.Port, interval: 5 * time.Millisecond, log: log,
	}, gateway, log
}

func waitFor(t *testing.T, what string, done func() bool) {
	t.Helper()
	for deadline := time.Now().Add(10 * time.Second); !done(); time.Sleep(2 * time.Millisecond) {
		if time.Now().After(deadline) {
			t.Fatalf("waited too long for %s", what)
		}
	}
}

func TestServiceKeepsTheCopilotCLIUpToDate(t *testing.T) {
	service, gateway, log := newCopilotTestService(t)
	hasModels := func(want ...string) func() bool {
		return func() bool {
			text, _ := readTextFile(defaultProvidersPath(service.cfgMgr))
			if text == nil {
				return len(want) == 0
			}
			_, models := entryNames(t, *text)
			return slices.Equal(models, want)
		}
	}
	neon := copilotTestIDs[0]
	stop := service.start(context.Background())
	defer stop()
	waitFor(t, "the models", hasModels(copilotTestIDs...))
	waitFor(t, "the key", func() bool {
		text, _ := readTextFile(service.cfgMgr.CopilotCLIKeyPath())
		return text != nil
	})
	if got := mustRead(t, service.cfgMgr.CopilotCLIKeyPath()); got != deriveCopilotCLIKey("local-secret-doctor-xyz")+"\n" {
		t.Fatalf("key file: %q", got)
	}
	gateway.set(http.StatusOK, `{"data": [{"id": "gemini-4-neon"}]}`)
	waitFor(t, "the shorter list", hasModels(neon))

	problems := map[string]int{
		`{"detail": "down"}`: http.StatusServiceUnavailable,
		`{"data": []}`:       http.StatusInternalServerError,
		"<html>Sign in to the guest network</html>":                                               http.StatusOK,
		`{"detail": "NON_ANTIGRAVITY_CLIENT_BLOCKED: Only approved tools can use this gateway."}`: http.StatusForbidden,
	}
	for body, status := range problems {
		gateway.set(status, body)
		waitFor(t, "some more tries", func() bool { return gateway.countCalls() >= 3 })
		if !hasModels(neon)() {
			t.Fatalf("HTTP %d %s should change nothing", status, body)
		}
	}

	gateway.set(http.StatusForbidden, `{"detail": "COPILOT_DISABLED: Your admin has turned off GitHub Copilot for company models."}`)
	waitFor(t, "the removal", hasModels())
	waitFor(t, "the removal of the key", func() bool {
		text, _ := readTextFile(service.cfgMgr.CopilotCLIKeyPath())
		return text == nil
	})
	gateway.set(http.StatusOK, copilotTestList)
	waitFor(t, "the models again", hasModels(copilotTestIDs...))
	gateway.set(http.StatusOK, `{"data": []}`)
	waitFor(t, "the removal without models", hasModels())

	stop()
	calls := gateway.countCalls()
	time.Sleep(10 * service.interval)
	if got := gateway.countCalls(); got != calls {
		t.Fatalf("%d calls after the stop", got-calls)
	}
	if got := strings.Count(log.String(), "\n"); got != 1 || !strings.Contains(log.String(), "could not read the model list") {
		t.Fatalf("a problem that comes back belongs in the log once, got:\n%s", log)
	}
}

func TestServiceStopsWhileTheGatewayHangs(t *testing.T) {
	service, gateway, log := newCopilotTestService(t)
	asked, release := make(chan struct{}), make(chan struct{})
	var once sync.Once
	gateway.whileRun = func() {
		once.Do(func() { close(asked) })
		<-release
	}
	defer close(release)
	stop := service.start(context.Background())
	<-asked
	stopped := make(chan struct{})
	go func() {
		stop()
		close(stopped)
	}()
	select {
	case <-stopped:
	case <-time.After(5 * time.Second):
		t.Fatal("the service does not stop")
	}
	if log.Len() != 0 {
		t.Fatalf("a stop is not a problem: %s", log)
	}
	wantGone(t, defaultProvidersPath(service.cfgMgr), service.cfgMgr.CopilotCLIKeyPath())
}

type slowSecretStore struct {
	SecretStore
	asked, release chan struct{}
}

func (s *slowSecretStore) Load() (*StoredCredentials, error) {
	s.asked <- struct{}{}
	<-s.release
	return s.SecretStore.Load()
}

func TestServiceStopWaitsForTheLastUpdate(t *testing.T) {
	service, _, _ := newCopilotTestService(t)
	store := &slowSecretStore{service.tokens.store, make(chan struct{}, 10), make(chan struct{})}
	service.tokens.store = store
	stop := service.start(context.Background())
	<-store.asked
	stopped := make(chan struct{})
	go func() {
		stop()
		close(stopped)
	}()
	select {
	case <-stopped:
		t.Fatal("stop returned while an update was still running")
	case <-time.After(50 * time.Millisecond):
	}
	close(store.release)
	<-stopped
}

func TestServiceWritesNothingAfterASignOut(t *testing.T) {
	signOuts := map[string]func(t *testing.T, s *copilotCLISync){
		"revert": func(t *testing.T, s *copilotCLISync) {
			if _, err := s.cfgMgr.Revert(); err != nil {
				t.Error(err)
			}
		},
		"logout": func(t *testing.T, s *copilotCLISync) {
			if err := s.tokens.store.Delete(); err != nil {
				t.Error(err)
			}
			if _, err := s.cfgMgr.RemoveCopilotCLI(); err != nil {
				t.Error(err)
			}
		},
		"another device": func(t *testing.T, s *copilotCLISync) {
			if err := s.tokens.store.Save(&StoredCredentials{DeviceID: "dev-2", LocalSecret: "local-secret-doctor-xyz"}); err != nil {
				t.Error(err)
			}
			if _, err := s.cfgMgr.RemoveCopilotCLI(); err != nil {
				t.Error(err)
			}
		},
		"switch to the extension": func(t *testing.T, s *copilotCLISync) {
			if err := s.cfgMgr.ApplyConfig(ApplyConfigOptions{Port: 8788, LocalSecret: "of-the-extension"}); err != nil {
				t.Error(err)
			}
			if _, err := s.cfgMgr.RemoveCopilotCLI(); err != nil {
				t.Error(err)
			}
		},
	}
	for name, signOut := range signOuts {
		for _, during := range []bool{false, true} {
			t.Run(fmt.Sprintf("%s, during a request: %v", name, during), func(t *testing.T) {
				service, gateway, log := newCopilotTestService(t)
				service.update(context.Background())
				if _, err := os.Stat(defaultProvidersPath(service.cfgMgr)); err != nil {
					t.Fatal(err)
				}
				gateway.set(http.StatusOK, copilotTestList)
				if during {
					gateway.whileRun = func() { signOut(t, service) }
				} else {
					signOut(t, service)
				}
				service.update(context.Background())
				wantGone(t, defaultProvidersPath(service.cfgMgr), service.cfgMgr.CopilotCLIKeyPath(), service.cfgMgr.CopilotCLIStatePath())
				if asked := gateway.countCalls() > 0; asked != during || log.Len() != 0 {
					t.Fatalf("asked the Gateway: %v, log: %s", asked, log)
				}
			})
		}
	}
}

func TestServiceReportsAFileProblemOnce(t *testing.T) {
	service, _, log := newCopilotTestService(t)
	path := defaultProvidersPath(service.cfgMgr)
	writeTestFile(t, path, "{")
	service.update(context.Background())
	service.update(context.Background())
	want := "[WARN] GitHub Copilot CLI: could not update the models: " + path + ": this is not valid JSON\n"
	if log.String() != want {
		t.Fatalf("log:\n%swant:\n%s", log, want)
	}
	writeTestFile(t, path, "")
	service.update(context.Background())
	writeTestFile(t, path, "[]")
	service.update(context.Background())
	if got := strings.Count(log.String(), "\n"); got != 2 {
		t.Fatalf("a new problem should be reported, got:\n%s", log)
	}
}

// setTestHome lets a whole command run without the real home folder or key store.
func setTestHome(t *testing.T) *ConfigManager {
	t.Helper()
	if runtime.GOOS != "linux" {
		t.Skip("would use the real key store")
	}
	for _, name := range []string{"DBUS_SESSION_BUS_ADDRESS", copilotHomeEnv, copilotProvidersEnv, claudeCodeConfigDirEnv, codexHomeEnv, ProfileEnvVar} {
		t.Setenv(name, "")
	}
	home := t.TempDir()
	t.Setenv("HOME", home)
	return NewConfigManager(home)
}

func TestServeAndLogoutCommands(t *testing.T) {
	m := setTestHome(t)
	service, gateway, _ := newCopilotTestService(t)
	creds, err := service.tokens.store.Load()
	if err != nil {
		t.Fatal(err)
	}
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	creds.Port = listener.Addr().(*net.TCPAddr).Port
	_ = listener.Close()
	store, err := DefaultSecretStore()
	if err != nil {
		t.Fatal(err)
	}
	if err := store.Save(creds); err != nil {
		t.Fatal(err)
	}
	if err := m.ApplyConfig(ApplyConfigOptions{Port: creds.Port, LocalSecret: creds.LocalSecret}); err != nil {
		t.Fatal(err)
	}

	// The signal must not end the tests when it comes too early
	signals := make(chan os.Signal, 1)
	signal.Notify(signals, syscall.SIGTERM)
	defer signal.Stop(signals)
	done := make(chan error, 1)
	go func() { done <- cmdServe(nil) }()
	waitFor(t, "the models", func() bool {
		command, _ := m.CopilotCLICommand()
		keyText, _ := readTextFile(m.CopilotCLIKeyPath())
		return command == "copilot --model company-gateway/gemini-4-neon" && keyText != nil
	})
	base := fmt.Sprintf("http://127.0.0.1:%d/v1", creds.Port)
	if !strings.Contains(mustRead(t, defaultProvidersPath(m)), `"baseUrl": "`+base+`"`) {
		t.Fatalf("providers.json does not have %s", base)
	}
	headers := map[string]string{"Authorization": "Bearer " + strings.TrimSpace(mustRead(t, m.CopilotCLIKeyPath())), "Accept-Encoding": "zstd,gzip"}
	if resp, body := callProxy(t, "GET", base+"/models", "", headers); body != copilotTestList {
		t.Fatalf("GET %s/models: HTTP %d %s", base, resp.StatusCode, body)
	}
	gateway.mu.Lock()
	if gateway.encoding != "" {
		t.Errorf("a refusal could come back packed with %s", gateway.encoding)
	}
	gateway.mu.Unlock()
	self, _ := os.FindProcess(os.Getpid())
	waitFor(t, "the end of the service", func() bool {
		_ = self.Signal(syscall.SIGTERM)
		select {
		case err := <-done:
			if err != nil {
				t.Errorf("serve: %v", err)
			}
			return true
		case <-time.After(20 * time.Millisecond):
			return false
		}
	})
	if gateway.countCalls() == 0 {
		t.Fatal("nobody asked the Gateway")
	}
	if _, err := os.Stat(defaultProvidersPath(m)); err != nil {
		t.Fatalf("the models should stay for the next start: %v", err)
	}

	for _, attempt := range []string{"first", "second"} {
		if err := cmdLogout(nil); err != nil {
			t.Fatalf("%s logout: %v", attempt, err)
		}
		wantGone(t, filepath.Join(m.HomeDir, ".copilot"), m.CopilotCLIKeyPath(), m.CopilotCLIStatePath())
		addTestModels(t, m)
	}
	if _, err := os.Stat(m.GatewayEnvPath()); err != nil {
		t.Fatalf("logout keeps the settings of Antigravity: %v", err)
	}
}

func TestLoginTellsTheServiceWhereCopilotIs(t *testing.T) {
	saveAndRestoreServiceSeams(t)
	env := map[string]string{"COPILOT_HOME": "/work/copilot", "COPILOT_PROVIDERS_CONFIG": "/work/p.json"}
	serviceGetenv = func(name string) string { return env[name] }
	if got := collectServiceProxyEnvVars(); got["COPILOT_HOME"] != "/work/copilot" || got["COPILOT_PROVIDERS_CONFIG"] != "/work/p.json" {
		t.Fatalf("service environment %v", got)
	}
}
