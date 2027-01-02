package main

import (
	"bytes"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"testing"
)

func TestAdminExportStdoutAndBearerPAT(t *testing.T) {
	const pat = "pat_agy_live_export_secret_001"
	var gotMethod, gotPath, gotAuth, gotAccept, gotClientVer string

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotMethod = r.Method
		gotPath = r.URL.Path
		gotAuth = r.Header.Get("Authorization")
		gotAccept = r.Header.Get("Accept")
		gotClientVer = r.Header.Get("X-AGY-Client-Version")
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"schemaVersion":"1.0","organizations":[{"orgId":"org-1","name":"Acme"}],"models":[{"modelId":"gemini-2.5-pro"}]}`))
	}))
	defer srv.Close()

	tokFile := filepath.Join(t.TempDir(), "admin.pat")
	if err := os.WriteFile(tokFile, []byte(pat+"\n"), 0o600); err != nil {
		t.Fatalf("write token file: %v", err)
	}
	var stdout, stderr bytes.Buffer
	err := runAdminCommand(
		[]string{"export", "--url", srv.URL + "/", "--token-file", tokFile},
		adminCommandDeps{
			HTTPClient: srv.Client(),
			Stdout:     &stdout,
			Stderr:     &stderr,
			EnvLookup:  func(string) string { return "" },
		},
	)
	if err != nil {
		t.Fatalf("admin export failed: %v", err)
	}

	if gotMethod != http.MethodGet {
		t.Fatalf("expected GET, got %q", gotMethod)
	}
	if gotPath != "/api/v1/ops/export-config" {
		t.Fatalf("expected /api/v1/ops/export-config, got %q", gotPath)
	}
	if gotAuth != "Bearer "+pat {
		t.Fatalf("expected Authorization Bearer %q, got %q", pat, gotAuth)
	}
	if gotAccept != "application/json" {
		t.Fatalf("expected Accept application/json, got %q", gotAccept)
	}
	if gotClientVer != Version {
		t.Fatalf("expected X-AGY-Client-Version %q, got %q", Version, gotClientVer)
	}

	outStr := stdout.String()
	if !strings.Contains(outStr, "\n  \"schemaVersion\": \"1.0\"") {
		t.Fatalf("expected pretty-printed JSON on stdout, got:\n%s", outStr)
	}
	var decoded map[string]any
	if err := json.Unmarshal(stdout.Bytes(), &decoded); err != nil {
		t.Fatalf("stdout is not valid JSON: %v", err)
	}
	if decoded["schemaVersion"] != "1.0" {
		t.Fatalf("unexpected schemaVersion: %v", decoded["schemaVersion"])
	}
}

func TestAdminExportToFileWithEnvTokenAndPrecedence(t *testing.T) {
	const envPAT = "pat_agy_env_secret_999"
	const flagPAT = "pat_agy_flag_override_888"

	var mu sync.Mutex
	var receivedAuth []string

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		receivedAuth = append(receivedAuth, r.Header.Get("Authorization"))
		mu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"schemaVersion":"1.0","teams":[{"teamId":"team-core"}]}`))
	}))
	defer srv.Close()

	outPath := filepath.Join(t.TempDir(), "gitops", "tenant-config.json")
	var stdout, stderr bytes.Buffer

	// 1. Export to file using AGY_ADMIN_TOKEN env var (no --token flag).
	err := runAdminCommand(
		[]string{"export", "--url", srv.URL, "--out", outPath},
		adminCommandDeps{
			HTTPClient: srv.Client(),
			Stdout:     &stdout,
			Stderr:     &stderr,
			EnvLookup: func(key string) string {
				if key == AdminTokenEnvVar {
					return envPAT
				}
				return ""
			},
		},
	)
	if err != nil {
		t.Fatalf("admin export --out failed: %v", err)
	}

	if !strings.Contains(stdout.String(), outPath) {
		t.Fatalf("expected stdout confirmation referencing %s, got: %s", outPath, stdout.String())
	}

	written, err := os.ReadFile(outPath)
	if err != nil {
		t.Fatalf("read exported file: %v", err)
	}
	if !strings.Contains(string(written), `"teamId": "team-core"`) {
		t.Fatalf("unexpected exported file contents:\n%s", string(written))
	}
	if runtime.GOOS != "windows" {
		info, statErr := os.Stat(outPath)
		if statErr != nil {
			t.Fatalf("stat exported file: %v", statErr)
		}
		if perm := info.Mode().Perm(); perm != 0o600 {
			t.Fatalf("expected 0600 permissions on exported file, got %04o", perm)
		}
	}

	// 2. Explicit --token without --allow-insecure-cli-token is rejected; with the opt-in flag it warns and overrides AGY_ADMIN_TOKEN.
	if err = runAdminCommand(
		[]string{"export", "--url", srv.URL, "--token", flagPAT},
		adminCommandDeps{HTTPClient: srv.Client(), Stdout: &bytes.Buffer{}, Stderr: &bytes.Buffer{}, EnvLookup: func(string) string { return "" }},
	); err == nil {
		t.Fatal("expected --token without --allow-insecure-cli-token to fail")
	}
	stdout.Reset()
	stderr.Reset()
	err = runAdminCommand(
		[]string{"export", "--url", srv.URL, "--token", flagPAT, "--allow-insecure-cli-token"},
		adminCommandDeps{
			HTTPClient: srv.Client(),
			Stdout:     &stdout,
			Stderr:     &stderr,
			EnvLookup: func(key string) string {
				if key == AdminTokenEnvVar {
					return envPAT
				}
				return ""
			},
		},
	)
	if err != nil {
		t.Fatalf("admin export with --token override failed: %v", err)
	}

	mu.Lock()
	defer mu.Unlock()
	if len(receivedAuth) != 2 {
		t.Fatalf("expected 2 requests, got %d", len(receivedAuth))
	}
	if receivedAuth[0] != "Bearer "+envPAT {
		t.Fatalf("first call expected env PAT, got %q", receivedAuth[0])
	}
	if receivedAuth[1] != "Bearer "+flagPAT {
		t.Fatalf("second call expected flag PAT override, got %q", receivedAuth[1])
	}
}

func TestAdminApplyDryRunAndPruneFlags(t *testing.T) {
	const pat = "pat_agy_apply_secret_456"
	cfgPath := filepath.Join(t.TempDir(), "tenant.json")
	cfgPayload := `{"schemaVersion":"1.0","organizations":[{"orgId":"org-1","name":"Acme"}],"teams":[{"teamId":"team-a"}]}`
	if err := os.WriteFile(cfgPath, []byte(cfgPayload), 0o600); err != nil {
		t.Fatalf("write config file: %v", err)
	}

	type capturedReq struct {
		Method      string
		Path        string
		DryRunQuery string
		PruneQuery  string
		Auth        string
		ContentType string
		Body        string
	}

	cases := []struct {
		name           string
		extraFlags     []string
		wantDryRun     string
		wantPrune      string
		serverRespJSON string
		wantOutParts   []string
	}{
		{
			name:       "dry_run_only",
			extraFlags: []string{"--dry-run"},
			wantDryRun: "true",
			wantPrune:  "false",
			serverRespJSON: `{
				"dryRun": true,
				"appliedAt": "2026-12-22T05:00:00Z",
				"summary": {
					"organizationsUpserted": 1,
					"businessUnitsUpserted": 1,
					"teamsUpserted": 2,
					"policiesUpserted": 2,
					"modelsUpserted": 3
				},
				"warnings": ["Webhook URLs are omitted from exports"],
				"diff": {
					"creates": ["org:org-1", "team:team-a"],
					"updates": ["model:gemini-2.5-pro"],
					"prunes": []
				}
			}`,
			wantOutParts: []string{
				"[DRY-RUN]",
				"dry-run (prune=false)",
				"Created:  2",
				"Updated:  1",
				"Pruned:   0",
				"+ org:org-1",
				"~ model:gemini-2.5-pro",
				"Webhook URLs are omitted from exports",
			},
		},
		{
			name:       "apply_with_prune",
			extraFlags: []string{"--prune"},
			wantDryRun: "false",
			wantPrune:  "true",
			serverRespJSON: `{
				"dryRun": false,
				"prune": true,
				"appliedAt": "2026-12-22T05:01:00Z",
				"summary": {
					"organizationsUpserted": 1,
					"teamsUpserted": 1,
					"modelsUpserted": 1
				},
				"diff": {
					"creates": ["team:team-a"],
					"updates": ["org:org-1", "ops_settings:default"],
					"prunes": ["team:team-legacy", "model:deprecated-v1"]
				}
			}`,
			wantOutParts: []string{
				"[OK] Applied declarative configuration",
				"apply (prune=true)",
				"Created:  1",
				"Updated:  2",
				"Pruned:   2",
				"- team:team-legacy",
				"- model:deprecated-v1",
			},
		},
		{
			name:       "dry_run_and_prune_with_deletes_alias",
			extraFlags: []string{"--dry-run", "--prune"},
			wantDryRun: "true",
			wantPrune:  "true",
			serverRespJSON: `{
				"dryRun": true,
				"diff": {
					"creates": [],
					"updates": ["policy:org:org-1"],
					"deletes": ["team:team-old"]
				}
			}`,
			wantOutParts: []string{
				"[DRY-RUN]",
				"dry-run (prune=true)",
				"Created:  0",
				"Updated:  1",
				"Pruned:   1",
				"- team:team-old",
			},
		},
		{
			name:       "default_apply_summary_pruned_count_fallback",
			extraFlags: nil,
			wantDryRun: "false",
			wantPrune:  "false",
			serverRespJSON: `{
				"dryRun": false,
				"summary": {
					"created": 3,
					"updated": 4,
					"pruned": 0
				}
			}`,
			wantOutParts: []string{
				"[OK] Applied declarative configuration",
				"apply (prune=false)",
				"Created:  3",
				"Updated:  4",
				"Pruned:   0",
			},
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			var got capturedReq
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				bodyBytes, _ := io.ReadAll(r.Body)
				got = capturedReq{
					Method:      r.Method,
					Path:        r.URL.Path,
					DryRunQuery: r.URL.Query().Get("dryRun"),
					PruneQuery:  r.URL.Query().Get("prune"),
					Auth:        r.Header.Get("Authorization"),
					ContentType: r.Header.Get("Content-Type"),
					Body:        string(bodyBytes),
				}
				w.Header().Set("Content-Type", "application/json")
				_, _ = w.Write([]byte(tc.serverRespJSON))
			}))
			defer srv.Close()

			args := []string{"apply", "--file", cfgPath, "--url", srv.URL}
			args = append(args, tc.extraFlags...)

			var stdout, stderr bytes.Buffer
			err := runAdminCommand(args, adminCommandDeps{
				HTTPClient: srv.Client(),
				Stdout:     &stdout,
				Stderr:     &stderr,
				EnvLookup: func(key string) string {
					if key == AdminTokenEnvVar {
						return pat
					}
					return ""
				},
			})
			if err != nil {
				t.Fatalf("admin apply failed: %v", err)
			}

			if got.Method != http.MethodPost {
				t.Fatalf("expected POST, got %q", got.Method)
			}
			if got.Path != "/api/v1/ops/import-config" {
				t.Fatalf("expected /api/v1/ops/import-config, got %q", got.Path)
			}
			if got.DryRunQuery != tc.wantDryRun {
				t.Fatalf("expected dryRun=%q, got %q", tc.wantDryRun, got.DryRunQuery)
			}
			if got.PruneQuery != tc.wantPrune {
				t.Fatalf("expected prune=%q, got %q", tc.wantPrune, got.PruneQuery)
			}
			if got.Auth != "Bearer "+pat {
				t.Fatalf("expected Authorization Bearer %q, got %q", pat, got.Auth)
			}
			if got.ContentType != "application/json" {
				t.Fatalf("expected Content-Type application/json, got %q", got.ContentType)
			}
			if got.Body != cfgPayload {
				t.Fatalf("unexpected request body: got %s, want %s", got.Body, cfgPayload)
			}

			out := stdout.String()
			for _, want := range tc.wantOutParts {
				if !strings.Contains(out, want) {
					t.Errorf("expected output to contain %q, got:\n%s", want, out)
				}
			}
		})
	}
}

func TestAdminApplyJSONModeAndStdin(t *testing.T) {
	const pat = "pat_agy_stdin_test"
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"dryRun":true,"diff":{"creates":["org:o1"],"updates":[],"prunes":[]}}`))
	}))
	defer srv.Close()

	var stdout, stderr bytes.Buffer
	err := runAdminCommand(
		[]string{"apply", "--file", "-", "--url", srv.URL, "--dry-run", "--json"},
		adminCommandDeps{
			HTTPClient: srv.Client(),
			Stdout:     &stdout,
			Stderr:     &stderr,
			Stdin:      strings.NewReader(`{"schemaVersion":"1.0","organizations":[]}`),
			EnvLookup: func(key string) string {
				if key == AdminTokenEnvVar {
					return pat
				}
				return ""
			},
		},
	)
	if err != nil {
		t.Fatalf("admin apply --file - --json failed: %v", err)
	}
	var parsed map[string]any
	if err := json.Unmarshal(stdout.Bytes(), &parsed); err != nil {
		t.Fatalf("expected valid JSON stdout, got error: %v\n%s", err, stdout.String())
	}
	if parsed["dryRun"] != true {
		t.Fatalf("expected dryRun=true in JSON output, got %v", parsed["dryRun"])
	}
}

func TestAdminNon2xxErrorHandlingAndValidation(t *testing.T) {
	const secretPAT = "pat_agy_super_sensitive_token_xyz"
	cfgPath := filepath.Join(t.TempDir(), "valid.json")
	if err := os.WriteFile(cfgPath, []byte(`{"schemaVersion":"1.0"}`), 0o600); err != nil {
		t.Fatalf("write valid config: %v", err)
	}
	invalidJSONPath := filepath.Join(t.TempDir(), "bad.json")
	if err := os.WriteFile(invalidJSONPath, []byte(`{not valid json`), 0o600); err != nil {
		t.Fatalf("write invalid config: %v", err)
	}

	t.Run("export_401_json_error_does_not_leak_token", func(t *testing.T) {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusUnauthorized)
			_, _ = w.Write([]byte(`{"error":"Unauthorized","message":"Invalid or expired PAT"}`))
		}))
		defer srv.Close()

		var stdout, stderr bytes.Buffer
		err := runAdminCommand(
			[]string{"export", "--url", srv.URL},
			adminCommandDeps{HTTPClient: srv.Client(), Stdout: &stdout, Stderr: &stderr, EnvLookup: func(k string) string {
				if k == AdminTokenEnvVar {
					return secretPAT
				}
				return ""
			}},
		)
		if err == nil {
			t.Fatal("expected error on HTTP 401")
		}
		if !strings.Contains(err.Error(), "401") || !strings.Contains(err.Error(), "Invalid or expired PAT") {
			t.Fatalf("unexpected error message: %v", err)
		}
		if strings.Contains(err.Error(), secretPAT) || strings.Contains(stdout.String(), secretPAT) || strings.Contains(stderr.String(), secretPAT) {
			t.Fatal("raw PAT token leaked into error or output")
		}
	})

	t.Run("apply_403_plain_text_error", func(t *testing.T) {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.WriteHeader(http.StatusForbidden)
			_, _ = w.Write([]byte("org_admin role required"))
		}))
		defer srv.Close()

		var stdout, stderr bytes.Buffer
		err := runAdminCommand(
			[]string{"apply", "--file", cfgPath, "--url", srv.URL},
			adminCommandDeps{HTTPClient: srv.Client(), Stdout: &stdout, Stderr: &stderr, EnvLookup: func(k string) string {
				if k == AdminTokenEnvVar {
					return secretPAT
				}
				return ""
			}},
		)
		if err == nil {
			t.Fatal("expected error on HTTP 403")
		}
		if !strings.Contains(err.Error(), "403") || !strings.Contains(err.Error(), "org_admin role required") {
			t.Fatalf("unexpected error message: %v", err)
		}
	})

	t.Run("apply_500_server_error", func(t *testing.T) {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusInternalServerError)
			_, _ = w.Write([]byte(`{"error":"Internal Server Error","message":"database unavailable"}`))
		}))
		defer srv.Close()

		var stdout, stderr bytes.Buffer
		err := runAdminCommand(
			[]string{"apply", "--file", cfgPath, "--url", srv.URL},
			adminCommandDeps{HTTPClient: srv.Client(), Stdout: &stdout, Stderr: &stderr, EnvLookup: func(k string) string {
				if k == AdminTokenEnvVar {
					return secretPAT
				}
				return ""
			}},
		)
		if err == nil {
			t.Fatal("expected error on HTTP 500")
		}
		if !strings.Contains(err.Error(), "500") || !strings.Contains(err.Error(), "database unavailable") {
			t.Fatalf("unexpected error message: %v", err)
		}
	})

	t.Run("client_side_validation_before_http", func(t *testing.T) {
		called := false
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			called = true
			w.WriteHeader(http.StatusOK)
		}))
		defer srv.Close()

		deps := adminCommandDeps{
			HTTPClient: srv.Client(),
			Stdout:     &bytes.Buffer{},
			Stderr:     &bytes.Buffer{},
			EnvLookup:  func(string) string { return "" },
		}

		depsWithTok := adminCommandDeps{
			HTTPClient: srv.Client(),
			Stdout:     &bytes.Buffer{},
			Stderr:     &bytes.Buffer{},
			EnvLookup: func(k string) string {
				if k == AdminTokenEnvVar {
					return secretPAT
				}
				return ""
			},
		}

		// Missing token
		if err := runAdminCommand([]string{"export", "--url", srv.URL}, deps); err == nil || !strings.Contains(err.Error(), AdminTokenEnvVar) {
			t.Fatalf("expected missing token error, got: %v", err)
		}
		// Missing URL
		if err := runAdminCommand([]string{"export"}, depsWithTok); err == nil || !strings.Contains(err.Error(), "--url") {
			t.Fatalf("expected missing --url error, got: %v", err)
		}
		// Invalid URL scheme
		if err := runAdminCommand([]string{"export", "--url", "ftp://example.com"}, depsWithTok); err == nil {
			t.Fatal("expected error for non-http(s) URL scheme")
		}
		// Plaintext non-loopback http:// rejected (CLI-09)
		if err := runAdminCommand([]string{"export", "--url", "http://portal.example.com"}, depsWithTok); err == nil {
			t.Fatal("expected error for non-loopback http:// URL")
		}
		// Missing --file for apply
		if err := runAdminCommand([]string{"apply", "--url", srv.URL}, depsWithTok); err == nil || !strings.Contains(err.Error(), "--file") {
			t.Fatalf("expected missing --file error, got: %v", err)
		}
		// Invalid JSON file for apply
		if err := runAdminCommand([]string{"apply", "--file", invalidJSONPath, "--url", srv.URL}, depsWithTok); err == nil || !strings.Contains(err.Error(), "valid JSON") {
			t.Fatalf("expected invalid JSON error, got: %v", err)
		}
		// Unknown subcommand
		if err := runAdminCommand([]string{"bogus"}, deps); err == nil || !strings.Contains(err.Error(), "unknown admin subcommand") {
			t.Fatalf("expected unknown admin subcommand error, got: %v", err)
		}

		if called {
			t.Fatal("expected validation failures to return before issuing any HTTP requests")
		}
	})
}

func TestAdminCLIDispatchViaRunCLI(t *testing.T) {
	const pat = "pat_agy_cli_dispatch"
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer "+pat {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/api/v1/ops/export-config":
			_, _ = w.Write([]byte(`{"schemaVersion":"1.0"}`))
		case "/api/v1/ops/import-config":
			_, _ = w.Write([]byte(`{"dryRun":true,"diff":{"creates":["org:o1"],"updates":[],"prunes":[]}}`))
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer srv.Close()

	t.Setenv(AdminTokenEnvVar, pat)
	outFile := filepath.Join(t.TempDir(), "exported.json")

	if err := runCLI([]string{"admin", "export", "--url", srv.URL, "--out", outFile}); err != nil {
		t.Fatalf("runCLI admin export failed: %v", err)
	}
	if err := runCLI([]string{"admin", "apply", "--file", outFile, "--url", srv.URL, "--dry-run"}); err != nil {
		t.Fatalf("runCLI admin apply failed: %v", err)
	}
}
