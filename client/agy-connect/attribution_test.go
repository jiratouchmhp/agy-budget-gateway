package main

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func clearAttributionCIEnv(t *testing.T) {
	t.Helper()
	for _, k := range []string{
		"AGY_REPO_SLUG",
		"AGY_PROJECT_TAG",
		"AGY_WORKFLOW_TYPE",
		"AGY_CLIENT_SURFACE",
		"CI",
		"GITHUB_ACTIONS",
		"GITLAB_CI",
		"CLOUD_BUILD",
		"BUILDKITE",
	} {
		t.Setenv(k, "")
	}
}

func TestParseGitRemoteSlug(t *testing.T) {
	cases := []struct {
		name string
		raw  string
		want string
	}{
		{"https standard", "https://github.com/acme-org/payments-api.git", "acme-org/payments-api"},
		{"https without .git", "https://github.com/acme-org/payments-api", "acme-org/payments-api"},
		{"https trailing slash", "https://github.com/acme-org/payments-api/", "acme-org/payments-api"},
		{"https strips user:token", "https://bot-user:ghp_SuperSecretToken123@github.com/acme-org/payments-api.git", "acme-org/payments-api"},
		{"https strips single token", "https://oauth2@gitlab.example.com/group/sub-group/repo.git", "group/sub-group/repo"},
		{"ssh url with port", "ssh://git@gitlab.example.com:2222/team/service-a.git", "team/service-a"},
		{"ssh url with creds", "ssh://deploy:secret@git.example.com/org/app.git", "org/app"},
		{"scp git@host:", "git@github.com:acme-org/platform-core.git", "acme-org/platform-core"},
		{"scp custom user", "ci-bot@git.corp.example:dept/sub/repo.git", "dept/sub/repo"},
		{"git protocol", "git://github.com/acme-org/sdk.git", "acme-org/sdk"},
		{"rejects traversal in https", "https://github.com/acme/../etc/passwd.git", ""},
		{"rejects traversal in scp", "git@github.com:../secret-repo.git", ""},
		{"rejects dotdot only", "..", ""},
		{"rejects backslash", `https://github.com/acme\repo.git`, ""},
		{"rejects file scheme", "file:///tmp/local-repo.git", ""},
		{"rejects whitespace/CRLF", "https://github.com/acme/repo\r\nX-Injected: 1", ""},
		{"rejects invalid chars", "https://github.com/acme/repo$bad!.git", ""},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got := ParseGitRemoteSlug(tc.raw)
			if got != tc.want {
				t.Fatalf("ParseGitRemoteSlug(%q) = %q, want %q", tc.raw, got, tc.want)
			}
			if strings.Contains(got, "SuperSecretToken") || strings.Contains(got, "secret") {
				t.Fatalf("credential leaked into parsed slug: %q", got)
			}
		})
	}

	// Verify 128-character bound on repo slugs.
	longRepo := "https://github.com/acme/" + strings.Repeat("a", 150) + ".git"
	gotLong := ParseGitRemoteSlug(longRepo)
	if len(gotLong) != 128 {
		t.Fatalf("expected slug truncated to 128 chars, got len=%d (%q)", len(gotLong), gotLong)
	}
}

func TestAttributionUpwardSearchTTLCacheAndWorktree(t *testing.T) {
	clearAttributionCIEnv(t)
	clearAttributionCache()
	origNow := attributionNowFn
	t.Cleanup(func() {
		attributionNowFn = origNow
		clearAttributionCache()
	})

	clock := &testClock{now: time.Date(2026, 12, 25, 0, 0, 0, 0, time.UTC)}
	attributionNowFn = clock.Now

	root := t.TempDir()
	nested := filepath.Join(root, "services", "billing", "internal")
	if err := os.MkdirAll(nested, 0o755); err != nil {
		t.Fatalf("mkdir nested: %v", err)
	}
	gitDir := filepath.Join(root, ".git")
	if err := os.MkdirAll(gitDir, 0o755); err != nil {
		t.Fatalf("mkdir .git: %v", err)
	}
	gitConfig := `[core]
	repositoryformatversion = 0
[remote "upstream"]
	url = https://github.com/other/upstream.git
[remote "origin"]
	url = https://user:secret_pat_token@github.com/acme-corp/billing-service.git
	fetch = +refs/heads/*:refs/remotes/origin/*
`
	if err := os.WriteFile(filepath.Join(gitDir, "config"), []byte(gitConfig), 0o644); err != nil {
		t.Fatalf("write .git/config: %v", err)
	}
	if err := os.WriteFile(filepath.Join(root, ".agy-project"), []byte("# comment line\nfinops:billing-v2\n"), 0o644); err != nil {
		t.Fatalf("write .agy-project: %v", err)
	}

	// 1. Resolve from deeply nested subdirectory -> discovers repo + .agy-project.
	hdrs := ResolveAttributionHeaders(nested, true)
	if hdrs[AttributionRepoHeader] != "acme-corp/billing-service" {
		t.Fatalf("X-AGY-Repo = %q, want acme-corp/billing-service", hdrs[AttributionRepoHeader])
	}
	if hdrs[AttributionProjectHeader] != "finops:billing-v2" {
		t.Fatalf("X-AGY-Project = %q, want finops:billing-v2", hdrs[AttributionProjectHeader])
	}
	if hdrs[AttributionWorkflowHeader] != "interactive_ide" {
		t.Fatalf("X-AGY-Workflow = %q, want interactive_ide", hdrs[AttributionWorkflowHeader])
	}
	if hdrs[AttributionClientSurfaceHeader] != "agy-cli" {
		t.Fatalf("X-AGY-Client-Surface = %q, want agy-cli", hdrs[AttributionClientSurfaceHeader])
	}

	// 2. Modify .git/config and .agy-project -> within 30s TTL cache MUST return cached values.
	updatedConfig := `[remote "origin"]
	url = git@github.com:acme-corp/renamed-service.git
`
	if err := os.WriteFile(filepath.Join(gitDir, "config"), []byte(updatedConfig), 0o644); err != nil {
		t.Fatalf("update .git/config: %v", err)
	}
	if err := os.WriteFile(filepath.Join(root, ".agy-project"), []byte("finops:billing-v3\n"), 0o644); err != nil {
		t.Fatalf("update .agy-project: %v", err)
	}

	clock.Advance(20 * time.Second)
	cachedHdrs := ResolveAttributionHeaders(nested, true)
	if cachedHdrs[AttributionRepoHeader] != "acme-corp/billing-service" || cachedHdrs[AttributionProjectHeader] != "finops:billing-v2" {
		t.Fatalf("expected 30s TTL cache hit, got %+v", cachedHdrs)
	}

	// 3. Advance past 30s TTL -> picks up updated .git/config and .agy-project.
	clock.Advance(15 * time.Second)
	refreshedHdrs := ResolveAttributionHeaders(nested, true)
	if refreshedHdrs[AttributionRepoHeader] != "acme-corp/renamed-service" {
		t.Fatalf("expected refreshed X-AGY-Repo acme-corp/renamed-service, got %q", refreshedHdrs[AttributionRepoHeader])
	}
	if refreshedHdrs[AttributionProjectHeader] != "finops:billing-v3" {
		t.Fatalf("expected refreshed X-AGY-Project finops:billing-v3, got %q", refreshedHdrs[AttributionProjectHeader])
	}

	// 4. Disabled returns empty map.
	disabled := ResolveAttributionHeaders(nested, false)
	if len(disabled) != 0 {
		t.Fatalf("expected empty map when disabled, got %+v", disabled)
	}

	// 5. Git worktree `.git` file with `gitdir:` + `commondir` resolves origin cleanly.
	wtRoot := t.TempDir()
	wtGitDir := filepath.Join(root, ".git", "worktrees", "wt1")
	if err := os.MkdirAll(wtGitDir, 0o755); err != nil {
		t.Fatalf("mkdir worktree gitdir: %v", err)
	}
	if err := os.WriteFile(filepath.Join(wtGitDir, "commondir"), []byte("../..\n"), 0o644); err != nil {
		t.Fatalf("write commondir: %v", err)
	}
	if err := os.WriteFile(filepath.Join(wtRoot, ".git"), []byte("gitdir: "+wtGitDir+"\n"), 0o644); err != nil {
		t.Fatalf("write .git file: %v", err)
	}
	wtHdrs := ResolveAttributionHeaders(wtRoot, true)
	if wtHdrs[AttributionRepoHeader] != "acme-corp/renamed-service" {
		t.Fatalf("worktree X-AGY-Repo = %q, want acme-corp/renamed-service", wtHdrs[AttributionRepoHeader])
	}
}

func TestAttributionEnvDetectionAndOverrides(t *testing.T) {
	clearAttributionCIEnv(t)
	clearAttributionCache()
	emptyDir := t.TempDir()

	// Default non-CI environment outside a git repo falls back to the folder basename (#41).
	h := ResolveAttributionHeaders(emptyDir, true)
	if h[AttributionWorkflowHeader] != "interactive_ide" || h[AttributionClientSurfaceHeader] != "agy-cli" {
		t.Fatalf("unexpected defaults: %+v", h)
	}
	wantFallback := filepath.Base(emptyDir)
	if h[AttributionRepoHeader] != wantFallback {
		t.Fatalf("X-AGY-Repo = %q, want folder fallback %q", h[AttributionRepoHeader], wantFallback)
	}

	// Each CI variable triggers ci_agent
	for _, ciVar := range []string{"CI", "GITHUB_ACTIONS", "GITLAB_CI", "CLOUD_BUILD", "BUILDKITE"} {
		t.Run("ci_"+ciVar, func(t *testing.T) {
			clearAttributionCIEnv(t)
			t.Setenv(ciVar, "true")
			got := ResolveAttributionHeaders(emptyDir, true)
			if got[AttributionWorkflowHeader] != "ci_agent" {
				t.Fatalf("%s=true: X-AGY-Workflow = %q, want ci_agent", ciVar, got[AttributionWorkflowHeader])
			}
		})
	}

	// CI=false does NOT trigger ci_agent
	clearAttributionCIEnv(t)
	t.Setenv("CI", "false")
	if got := DetectWorkflowType(); got != "interactive_ide" {
		t.Fatalf("CI=false should yield interactive_ide, got %q", got)
	}

	// Explicit env overrides take precedence and enforce sanitization
	clearAttributionCIEnv(t)
	t.Setenv("CI", "true")
	t.Setenv("AGY_WORKFLOW_TYPE", "background_subagent")
	t.Setenv("AGY_CLIENT_SURFACE", "antigravity-ide")
	t.Setenv("AGY_PROJECT_TAG", "proj:alpha_01")
	t.Setenv("AGY_REPO_SLUG", "org/custom-repo")

	overridden := ResolveAttributionHeaders(emptyDir, true)
	if overridden[AttributionWorkflowHeader] != "background_subagent" ||
		overridden[AttributionClientSurfaceHeader] != "antigravity-ide" ||
		overridden[AttributionProjectHeader] != "proj:alpha_01" ||
		overridden[AttributionRepoHeader] != "org/custom-repo" {
		t.Fatalf("unexpected env overrides: %+v", overridden)
	}

	// Invalid AGY_PROJECT_TAG / AGY_REPO_SLUG / AGY_WORKFLOW_TYPE are rejected cleanly.
	// Outside a git repo, an invalid AGY_REPO_SLUG is discarded and falls back to the folder basename
	// (or is omitted when the directory is skipped such as /tmp).
	clearAttributionCIEnv(t)
	t.Setenv("AGY_PROJECT_TAG", "bad project tag with spaces!")
	t.Setenv("AGY_REPO_SLUG", "../traversal")
	t.Setenv("AGY_WORKFLOW_TYPE", "not_allowed_workflow")
	t.Setenv("AGY_CLIENT_SURFACE", "bad surface\r\n")
	sanitized := ResolveAttributionHeaders(emptyDir, true)
	if _, ok := sanitized[AttributionProjectHeader]; ok {
		t.Fatalf("invalid project tag should be omitted: %+v", sanitized)
	}
	if sanitized[AttributionRepoHeader] != wantFallback || strings.Contains(sanitized[AttributionRepoHeader], "..") {
		t.Fatalf("traversal repo slug should be rejected and fall back to %q, got %+v", wantFallback, sanitized)
	}
	if sanitized[AttributionWorkflowHeader] != "interactive_ide" || sanitized[AttributionClientSurfaceHeader] != "agy-cli" {
		t.Fatalf("invalid overrides should fall back to defaults: %+v", sanitized)
	}
	if tmpHdrs := ResolveAttributionHeaders("/tmp", true); tmpHdrs[AttributionRepoHeader] != "" {
		t.Fatalf("traversal repo slug in skipped dir should omit X-AGY-Repo, got %+v", tmpHdrs)
	}
}

func TestAttributionRepoNameFallback(t *testing.T) {
	clearAttributionCIEnv(t)
	clearAttributionCache()
	origNow := attributionNowFn
	t.Cleanup(func() {
		attributionNowFn = origNow
		clearAttributionCache()
	})

	clock := &testClock{now: time.Date(2026, 12, 30, 0, 0, 0, 0, time.UTC)}
	attributionNowFn = clock.Now

	sandbox := t.TempDir()

	// 1. Plain non-git folder uses sanitized basename.
	plainDir := filepath.Join(sandbox, "local-service")
	if err := os.MkdirAll(plainDir, 0o755); err != nil {
		t.Fatalf("mkdir plainDir: %v", err)
	}
	if got := ResolveAttributionHeaders(plainDir, true)[AttributionRepoHeader]; got != "local-service" {
		t.Fatalf("plain folder X-AGY-Repo = %q, want local-service", got)
	}

	// 2. Spaces become hyphens and disallowed characters are stripped; punctuation-only is omitted.
	messyDir := filepath.Join(sandbox, "My   Cool App (v2)!")
	if err := os.MkdirAll(messyDir, 0o755); err != nil {
		t.Fatalf("mkdir messyDir: %v", err)
	}
	if got := ResolveAttributionHeaders(messyDir, true)[AttributionRepoHeader]; got != "My-Cool-App-v2" {
		t.Fatalf("messy folder X-AGY-Repo = %q, want My-Cool-App-v2", got)
	}

	invalidDir := filepath.Join(sandbox, "!!! @@@")
	if err := os.MkdirAll(invalidDir, 0o755); err != nil {
		t.Fatalf("mkdir invalidDir: %v", err)
	}
	if got, ok := ResolveAttributionHeaders(invalidDir, true)[AttributionRepoHeader]; ok {
		t.Fatalf("expected X-AGY-Repo omitted for disallowed-only folder, got %q", got)
	}

	// 3. .agy-project takes priority over folder name and maps ':' to '-'.
	taggedDir := filepath.Join(sandbox, "tagged-folder")
	if err := os.MkdirAll(taggedDir, 0o755); err != nil {
		t.Fatalf("mkdir taggedDir: %v", err)
	}
	if err := os.WriteFile(filepath.Join(taggedDir, ".agy-project"), []byte("finops:billing-v2\n"), 0o644); err != nil {
		t.Fatalf("write .agy-project: %v", err)
	}
	taggedHdrs := ResolveAttributionHeaders(taggedDir, true)
	if taggedHdrs[AttributionRepoHeader] != "finops-billing-v2" {
		t.Fatalf(".agy-project fallback X-AGY-Repo = %q, want finops-billing-v2", taggedHdrs[AttributionRepoHeader])
	}
	if taggedHdrs[AttributionProjectHeader] != "finops:billing-v2" {
		t.Fatalf("X-AGY-Project = %q, want finops:billing-v2", taggedHdrs[AttributionProjectHeader])
	}

	// 4. AGY_PROJECT_TAG overrides .agy-project and folder name immediately; AGY_REPO_SLUG wins over both.
	t.Setenv("AGY_PROJECT_TAG", "team:payments")
	if got := ResolveAttributionHeaders(taggedDir, true)[AttributionRepoHeader]; got != "team-payments" {
		t.Fatalf("AGY_PROJECT_TAG fallback X-AGY-Repo = %q, want team-payments", got)
	}
	t.Setenv("AGY_REPO_SLUG", "acme/explicit-override")
	if got := ResolveAttributionHeaders(taggedDir, true)[AttributionRepoHeader]; got != "acme/explicit-override" {
		t.Fatalf("AGY_REPO_SLUG override X-AGY-Repo = %q, want acme/explicit-override", got)
	}
	t.Setenv("AGY_REPO_SLUG", "")
	t.Setenv("AGY_PROJECT_TAG", "")

	// 5. Git repo without origin remote uses gitRoot basename even from a nested subfolder.
	localRepo := filepath.Join(sandbox, "local-only-repo")
	nested := filepath.Join(localRepo, "src", "internal")
	if err := os.MkdirAll(nested, 0o755); err != nil {
		t.Fatalf("mkdir nested: %v", err)
	}
	if err := os.MkdirAll(filepath.Join(localRepo, ".git"), 0o755); err != nil {
		t.Fatalf("mkdir .git: %v", err)
	}
	gitCfgPath := filepath.Join(localRepo, ".git", "config")
	if err := os.WriteFile(gitCfgPath, []byte("[core]\n\trepositoryformatversion = 0\n[remote \"upstream\"]\n\turl = git@github.com:other/upstream.git\n"), 0o644); err != nil {
		t.Fatalf("write .git/config: %v", err)
	}
	if got := ResolveAttributionHeaders(nested, true)[AttributionRepoHeader]; got != "local-only-repo" {
		t.Fatalf("local git repo subfolder X-AGY-Repo = %q, want local-only-repo", got)
	}

	// 6. Adding an origin remote is picked up after the 30s cache TTL expires.
	if err := os.WriteFile(gitCfgPath, []byte("[remote \"origin\"]\n\turl = https://github.com/acme/local-only-repo.git\n"), 0o644); err != nil {
		t.Fatalf("update .git/config: %v", err)
	}
	clock.Advance(15 * time.Second)
	if got := ResolveAttributionHeaders(nested, true)[AttributionRepoHeader]; got != "local-only-repo" {
		t.Fatalf("expected cached fallback within TTL, got %q", got)
	}
	clock.Advance(16 * time.Second)
	if got := ResolveAttributionHeaders(nested, true)[AttributionRepoHeader]; got != "acme/local-only-repo" {
		t.Fatalf("expected origin remote after TTL, got %q", got)
	}

	// 7. Git repo without origin remote and with .agy-project prefers project tag over gitRoot basename.
	localTaggedRepo := filepath.Join(sandbox, "local-tagged-repo")
	localTaggedSub := filepath.Join(localTaggedRepo, "cmd")
	if err := os.MkdirAll(localTaggedSub, 0o755); err != nil {
		t.Fatalf("mkdir localTaggedSub: %v", err)
	}
	if err := os.MkdirAll(filepath.Join(localTaggedRepo, ".git"), 0o755); err != nil {
		t.Fatalf("mkdir .git: %v", err)
	}
	if err := os.WriteFile(filepath.Join(localTaggedRepo, ".agy-project"), []byte("team:checkout\n"), 0o644); err != nil {
		t.Fatalf("write .agy-project: %v", err)
	}
	if got := ResolveAttributionHeaders(localTaggedSub, true)[AttributionRepoHeader]; got != "team-checkout" {
		t.Fatalf("local tagged git repo X-AGY-Repo = %q, want team-checkout", got)
	}

	// 8. Skipped directories omit X-AGY-Repo, while subdirectories of home keep their basename.
	fakeHome := filepath.Join(sandbox, "sample-home-dir")
	homeChild := filepath.Join(fakeHome, "my-project")
	if err := os.MkdirAll(homeChild, 0o755); err != nil {
		t.Fatalf("mkdir homeChild: %v", err)
	}
	t.Setenv("HOME", fakeHome)

	for _, skipped := range []string{
		"/",
		".",
		"..",
		"./",
		"../",
		"C:",
		`C:\`,
		"C:/",
		"/tmp",
		"/tmp/",
		os.TempDir(),
		fakeHome,
	} {
		if got, ok := ResolveAttributionHeaders(skipped, true)[AttributionRepoHeader]; ok {
			t.Fatalf("expected X-AGY-Repo omitted for %q, got %q", skipped, got)
		}
	}
	if got := ResolveAttributionHeaders(homeChild, true)[AttributionRepoHeader]; got != "my-project" {
		t.Fatalf("home child X-AGY-Repo = %q, want my-project", got)
	}

	// 9. Disabled returns empty map even when fallback applies.
	if disabled := ResolveAttributionHeaders(homeChild, false); len(disabled) != 0 {
		t.Fatalf("expected empty map when disabled, got %+v", disabled)
	}
}
